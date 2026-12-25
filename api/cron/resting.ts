import { verifyCronSecret } from '../_lib/cron-auth.js';
import { perBroker } from '../_lib/brokers.js';
import { getDb } from '../_lib/db.js';
import { refreshManualOrders } from '../_lib/manual-orders.js';
import { regularQuote } from '../_lib/regular-quote.js';
import {
    cancelStray,
    rest,
    restsAtBroker,
    restsFrom,
    WAITS_REGULAR,
    whereIs,
} from '../_lib/resting.js';
import { todaysQuote } from '../_lib/session.js';
import { listedSplits, mayBeSplit, settleSplits, withPriorClose } from '../_lib/stock-splits.js';
import {
    endConditionalOrder,
    expireConditionalOrders,
    getActiveConditionalOrders,
    noteCondition,
    type ConditionalOrder,
} from '../../lib/db/conditional-orders.js';
import { getReservationOrders } from '../../lib/db/manual-orders.js';
import type { LivePriceDetail } from '../../lib/data/live-price.js';
import { openSession } from '../../lib/market-session.js';

/**
 * 예약을 증권사에 걸어 두는 일 — 장이 열려 있는 동안(데이장부터 애프터장까지) 1분마다(`_lib/resting.ts`).
 *
 * 1. 걸어 둔 주문이 어떻게 됐는지 증권사에 묻는다. 체결, 증권사 앱에서의 취소, 하루가 지난 것이 여기서 예약에 반영된다. 화면에서 직접 낸
 *    지정가도 같이 본다: 다 팔렸으면 남은 손절을 치워야 한다.
 * 2. 예약과 어긋난 주문을 취소한다.
 * 3. 아직 걸리지 않은 것을 건다. 정규장이면 오늘 체결을 보고 분할부터 반영하고, 정규장이 열리기 전이면 분할일 수 있는 종목을 미룬다.
 *
 * 손절 감시(`cron/conditions.ts`)와 나눈 까닭: 이 일은 증권사를 여러 번 부른다. 한 증권사가 멈춰도 손절이 늦어지면 안 된다
 * (루트 원칙 7). 같은 종목의 주문은 `inOrderQueue`가 한 줄로 세우므로 두 크론이 겹쳐도 두 번 나가지 않는다.
 */
/** 한 틱에서 묻는 데 쓰는 시간과, 새로 거는 일을 시작할 수 있는 시간. 남은 것은 다음 분에 한다. */
const ASK_BUDGET_MS = 15_000;
const REST_BUDGET_MS = 40_000;
const NOT_TAKEN = '증권사가 지정가를 받지 않았습니다.';

async function handler(req: Request): Promise<Response> {
    if (!verifyCronSecret(req)) return new Response('Unauthorized', { status: 401 });
    const db = getDb();
    const now = new Date();
    const session = openSession(now);
    if (!session) return Response.json({ skipped: true, reason: 'market_closed' });
    const deadline = Date.now() + REST_BUDGET_MS;
    await refreshManualOrders(db, { budgetMs: ASK_BUDGET_MS });
    // 감시 크론은 정규장 앞뒤에만 돈다. 어제까지였던 것을 데이장 내내 살아 있는 것으로 두면 안 된다.
    await expireConditionalOrders(db, now);
    const canceled = await cancelStray(db, now);

    const readDue = async () => {
        const active = await getActiveConditionalOrders(db);
        const sent = await getReservationOrders(db, new Date(session.start));
        const due: ConditionalOrder[] = [];
        for (const o of active) {
            const orders = sent.get(o.id) ?? [];
            if (!restsAtBroker(o) || canceled.has(o.id)) continue;
            if (whereIs(o, orders, now) !== 'scheduled') continue;
            const from = restsFrom(o, orders, now);
            if (from <= now.getTime()) due.push(o);
            // 애프터장에 건 "오늘만"을 받아 놓고 거듭 거뒀다. 더 낼 장이 없다.
            else if (from >= o.expiresAt.getTime()) {
                await endConditionalOrder(db, o.id, 'failed', o.note ?? NOT_TAKEN);
            }
        }
        return due;
    };
    let due = await readDue();
    if (due.length === 0) return Response.json({ due: 0 });
    const symbols = [...new Set(due.map((o) => o.symbol))];

    /** 이 종목의 예약을 지금 걸 때 볼 시세. undefined면 이번 분에는 걸지 않는다. */
    let quoteFor: (symbol: string) => Promise<LivePriceDetail | null | undefined>;
    if (session.kind === 'regular') {
        const quotes = new Map(
            await Promise.all(
                symbols.map(async (s) => {
                    const quote = await regularQuote(s).catch(() => null);
                    return [s, quote] as const;
                }),
            ),
        );
        // 분할을 살피지 못했으면 걸지 않는다(던진다). 10:1 병합 뒤 옛 값의 익절은 걸자마자 팔린다.
        const { hold, priorClose } = await settleSplits(db, quotes, now);
        // 분할이 예약의 가격과 수량을 바꿨을 수 있어 다시 읽는다.
        due = await readDue();
        quoteFor = async (symbol) => {
            const quote = todaysQuote(quotes.get(symbol), now);
            return quote && !hold.has(symbol)
                ? withPriorClose(quote, priorClose.get(symbol))
                : undefined;
        };
    } else {
        const unclear = new Map(
            await Promise.all(
                symbols.map(async (symbol) => {
                    const isUnclear = await mayBeSplit(db, symbol, now, listedSplits).catch(
                        (err) => {
                            console.warn('[resting] 분할인지 확인하지 못함', symbol, String(err));
                            return null;
                        },
                    );
                    return [symbol, isUnclear] as const;
                }),
            ),
        );
        for (const o of due) {
            if (unclear.get(o.symbol)) await noteCondition(db, o.id, WAITS_REGULAR);
        }
        quoteFor = async (symbol) => (unclear.get(symbol) === false ? null : undefined);
    }

    for (const o of due) {
        if (Date.now() > deadline) break;
        const quote = await quoteFor(o.symbol);
        if (quote === undefined) continue;
        await rest(db, o, quote, now).catch((err) =>
            console.error('[resting] 걸지 못함', { id: o.id, error: String(err) }),
        );
    }
    return Response.json({ due: due.length });
}

export const GET = perBroker(handler);
