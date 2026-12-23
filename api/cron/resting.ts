import { isEtRegularSessionOpen } from '@y0ngha/siglens-core';
import { verifyCronSecret } from '../_lib/cron-auth.js';
import { getDb } from '../_lib/db.js';
import { refreshManualOrders } from '../_lib/manual-orders.js';
import { cancelStray, rest, restsAtBroker, whereIs } from '../_lib/resting.js';
import { todaysQuote } from '../_lib/session.js';
import { settleSplits, withPriorClose } from '../_lib/stock-splits.js';
import { getActiveConditionalOrders } from '../../lib/db/conditional-orders.js';
import { getReservationOrders } from '../../lib/db/manual-orders.js';
import { fetchLivePriceDetail } from '../../lib/data/live-price.js';
import { regularSession } from '../../lib/market-session.js';

/**
 * 예약을 증권사에 걸어 두는 일 — 정규장 중 1분마다(`_lib/resting.ts`).
 *
 * 1. 걸어 둔 주문이 어떻게 됐는지 증권사에 묻는다. 체결, 증권사 앱에서의 취소, 하루가 지난 것이 여기서 예약에 반영된다. 화면에서 직접 낸
 *    지정가도 같이 본다: 다 팔렸으면 남은 손절을 치워야 한다.
 * 2. 예약과 어긋난 주문을 취소한다.
 * 3. 정규장이면 아직 걸리지 않은 것을 건다.
 *
 * 손절 감시(`cron/conditions.ts`)와 나눈 까닭: 이 일은 증권사를 여러 번 부른다. 한 증권사가 멈춰도 손절이 늦어지면 안 된다
 * (루트 원칙 7). 같은 종목의 주문은 `inOrderQueue`가 한 줄로 세우므로 두 크론이 겹쳐도 두 번 나가지 않는다.
 */
/** 한 틱에서 묻는 데 쓰는 시간과, 새로 거는 일을 시작할 수 있는 시간. 남은 것은 다음 분에 한다. */
const ASK_BUDGET_MS = 15_000;
const REST_BUDGET_MS = 40_000;

async function handler(req: Request): Promise<Response> {
    if (!verifyCronSecret(req)) return new Response('Unauthorized', { status: 401 });
    const db = getDb();
    const now = new Date();
    const deadline = Date.now() + REST_BUDGET_MS;
    await refreshManualOrders(db, { budgetMs: ASK_BUDGET_MS });
    const canceled = await cancelStray(db, now);
    if (!isEtRegularSessionOpen(now)) {
        return Response.json({ skipped: true, reason: 'market_closed' });
    }

    const openedAt = new Date(regularSession(now).start);
    const readDue = async () => {
        const active = await getActiveConditionalOrders(db);
        const sent = await getReservationOrders(db, openedAt);
        return active.filter(
            (o) =>
                restsAtBroker(o) &&
                !canceled.has(o.id) &&
                whereIs(o, sent.get(o.id) ?? [], now) === 'scheduled',
        );
    };
    const symbols = [...new Set((await readDue()).map((o) => o.symbol))];
    if (symbols.length === 0) return Response.json({ due: 0 });
    const quotes = new Map(
        await Promise.all(
            symbols.map(async (s) => {
                const quote = await fetchLivePriceDetail(s, { log: false }).catch(() => null);
                return [s, quote] as const;
            }),
        ),
    );
    // 분할을 살피지 못했으면 걸지 않는다(던진다). 10:1 병합 뒤 옛 값의 익절은 걸자마자 팔린다.
    const { hold, priorClose } = await settleSplits(db, quotes, now);

    // 분할이 예약의 가격과 수량을 바꿨을 수 있어 다시 읽는다.
    const due = await readDue();
    await Promise.all(
        [...new Set(due.map((o) => o.broker))].map(async (broker) => {
            for (const o of due.filter((d) => d.broker === broker)) {
                if (Date.now() > deadline) return;
                const quote = todaysQuote(quotes.get(o.symbol), now);
                if (!quote || hold.has(o.symbol)) continue;
                await rest(db, o, withPriorClose(quote, priorClose.get(o.symbol)), now).catch(
                    (err) => console.error('[resting] 걸지 못함', { id: o.id, error: String(err) }),
                );
            }
        }),
    );
    return Response.json({ due: due.length });
}

export const GET = handler;
