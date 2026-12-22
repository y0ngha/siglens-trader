import crypto from 'node:crypto';
import { isEtRegularSessionOpen } from '@y0ngha/siglens-core';
import { getDb } from './_lib/db.js';
import { isAuthenticated } from './_lib/auth.js';
import {
    getBotClaimedBuyQuantities,
    getConfigValue,
    getOpenPositionBySymbol,
} from '../lib/db/queries.js';
import {
    getRecentManualOrders,
    insertManualOrder,
    updateManualOrder,
} from '../lib/db/manual-orders.js';
import { refreshManualOrders } from './_lib/manual-orders.js';
import { configuredBrokers, runWithBroker } from '../lib/broker-context.js';
import { executeBuyOrder, executeSellOrder } from '../lib/trading/orders.js';
import { getSellableQuantity } from '../lib/trading/account.js';

/**
 * 수동 주문 — 운영자가 매매 화면에서 직접 내는 시장가 주문.
 *
 * - **봇과 분리**: 장부는 `manual_orders`뿐이다. `trades`·`positions`·`order_tracking`에 쓰지 않으므로 봇의 일일 한도·
 *   손실 차단기·포지션에 닿지 않는다. 매도는 그 계좌의 봇 포지션 수량을 뺀 만큼만 받는다 — 봇의 주식을 팔면 봇의 청산이 깨진다.
 * - **`trading_mode`·킬 스위치와 무관**: 그 둘은 봇의 설정이다. 여기서 나가는 주문은 `dry_run`이어도 그 계좌의 실제 주문이다
 *   (가상 계좌 `paper`만 가짜 돈).
 * - 시장가뿐이라 미국 정규장에서만 받는다.
 */
const SYMBOL = /^[A-Z][A-Z0-9.-]{0,9}$/;
const MAX_QUANTITY = 100_000;
/** `needs_review`로 끝난 봇 매수를 봇 몫으로 보는 기간 — 보유 동기화(`positions/sync.ts`)와 같은 7일. */
const BOT_CLAIM_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;
const CHECK_APP = '다시 누르지 말고 증권사 앱에서 체결 여부를 확인하세요.';

const queues = new Map<string, Promise<unknown>>();
/**
 * 같은 계좌·종목의 수동 주문을 한 줄로 세운다 — 매도 가능 수량 확인과 주문 사이에 다른 매도가 끼면(두 탭, 두 기기)
 * 둘 다 같은 수량을 보고 나가 봇의 주식까지 판다.
 * shortcut: 프로세스 안에서만 줄 세운다, 서버가 여러 대가 되면 Redis 락으로 올린다.
 */
function serialized<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const run = (queues.get(key) ?? Promise.resolve()).then(fn, fn);
    const tail = run.catch(() => undefined);
    queues.set(key, tail);
    void tail.then(() => {
        if (queues.get(key) === tail) queues.delete(key);
    });
    return run;
}
type Db = ReturnType<typeof getDb>;

const json = (body: unknown, status = 200) => Response.json(body, { status });
const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

async function place(db: Db, req: Request): Promise<Response> {
    const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
    const broker = body?.broker;
    const symbol = typeof body?.symbol === 'string' ? body.symbol.trim().toUpperCase() : '';
    const side = body?.side;
    const quantity = body?.quantity;
    if (typeof broker !== 'string' || !(configuredBrokers() as string[]).includes(broker)) {
        return json({ error: '설정되지 않은 계좌입니다.' }, 400);
    }
    if (!SYMBOL.test(symbol)) return json({ error: '종목을 확인하세요.' }, 400);
    if (side !== 'buy' && side !== 'sell') return json({ error: 'side는 buy 또는 sell' }, 400);
    if (
        typeof quantity !== 'number' ||
        !Number.isInteger(quantity) ||
        quantity <= 0 ||
        quantity > MAX_QUANTITY
    ) {
        return json({ error: '수량은 1 이상의 정수여야 합니다.' }, 400);
    }
    return submitManualOrder(db, { broker, symbol, side, quantity });
}

/**
 * 검증이 끝난 수동 주문 한 건을 낸다 — 매매 화면의 주문과 조건 주문 감시 크론(`cron/conditions.ts`)이 같이 쓴다.
 * 정규장 확인, 계좌·종목별 직렬화, 매도 가드, 장부 기록이 모두 여기 있어 두 경로가 같은 규칙을 탄다.
 */
export function submitManualOrder(
    db: Db,
    order: { broker: string; symbol: string; side: 'buy' | 'sell'; quantity: number },
): Promise<Response> {
    if (!isEtRegularSessionOpen(new Date())) {
        return Promise.resolve(
            json(
                {
                    error: '지금은 미국 정규장이 아닙니다. 시장가 주문은 정규장에서만 낼 수 있습니다.',
                },
                409,
            ),
        );
    }
    return serialized(`${order.broker}:${order.symbol}`, () =>
        runWithBroker(order.broker, () => send(db, order.symbol, order.side, order.quantity)),
    );
}

async function send(
    db: Db,
    symbol: string,
    side: 'buy' | 'sell',
    quantity: number,
): Promise<Response> {
    if (side === 'sell') {
        // 봇의 주식은 팔지 않는다. 매도 가능 수량이나 봇 몫을 못 읽으면 그 경계를 모르므로 받지 않는다.
        let manualSellable: number;
        let botQuantity = 0;
        try {
            const botIsLive =
                ((await getConfigValue<string>(db, 'trading_mode')) ?? 'dry_run') !== 'dry_run';
            const sellable = await getSellableQuantity(symbol);
            if (sellable == null) throw new Error('매도 가능 수량을 읽지 못했습니다');
            // 봇 몫 = 열린 포지션 + 아직 포지션이 되지 않은 봇 매수(미체결·확인 필요).
            botQuantity = botIsLive
                ? ((await getOpenPositionBySymbol(db, symbol))?.quantity ?? 0) +
                  ((
                      await getBotClaimedBuyQuantities(
                          db,
                          new Date(Date.now() - BOT_CLAIM_LOOKBACK_MS),
                      )
                  ).get(symbol) ?? 0)
                : 0;
            manualSellable = Math.max(0, Math.floor(sellable + 1e-9) - botQuantity);
        } catch (err) {
            return json({ error: `매도 가능 수량 확인 실패: ${message(err)}` }, 502);
        }
        if (quantity > manualSellable) {
            return json(
                {
                    error:
                        `${symbol}은(는) ${manualSellable}주까지 팔 수 있습니다` +
                        (botQuantity > 0 ? ` (봇이 운용 중인 ${botQuantity}주 제외).` : '.'),
                    manualSellable,
                },
                409,
            );
        }
    }

    const clientOrderId = crypto.randomUUID();
    const row = await insertManualOrder(db, { symbol, side, quantity, clientOrderId });
    let outcome;
    try {
        outcome = await (side === 'buy' ? executeBuyOrder : executeSellOrder)(
            symbol,
            quantity,
            clientOrderId,
        );
    } catch (err) {
        // 예외는 "주문이 안 나갔다"가 아니라 "결말을 모른다"다 — 거절로 닫지 않는다.
        const order = await updateManualOrder(db, row.id, {
            status: 'error',
            rejectReason: message(err),
        }).catch(() => undefined);
        return json(
            {
                error: `주문 결과를 확인하지 못했습니다: ${message(err)}. ${CHECK_APP}`,
                order: order ?? row,
            },
            502,
        );
    }

    const filledQuantity =
        outcome.filledQuantity ?? (outcome.status === 'filled' ? quantity : undefined);
    // "체결"인데 체결 수량이 0이면 읽지 못한 것이다 — 0주 체결로 닫으면 그 주식이 수동 몫에서 영영 빠진다.
    const status =
        outcome.status === 'filled' && !(filledQuantity && filledQuantity > 0)
            ? 'pending'
            : outcome.status;
    const open = status === 'pending' || status === 'partial';
    // 결말이 안 났는데 브로커 주문 id도 없으면 다시 물을 길이 없다(메리츠: 접수 응답을 못 읽은 경우) —
    // "처리 중"으로 두면 영영 그대로다. 결말 미확정(`error`)으로 남기고 화면이 증권사 앱 확인을 안내한다.
    const unresolvable = open && !outcome.orderId;
    try {
        const order = await updateManualOrder(db, row.id, {
            status: unresolvable ? 'error' : status,
            filledQuantity,
            filledPrice: outcome.avgFilledPrice,
            brokerOrderId: outcome.orderId || undefined,
            rejectReason: unresolvable ? 'no-order-id' : outcome.rejectReason,
            resolvedAt: open ? undefined : new Date(),
        });
        if (unresolvable) {
            return json(
                {
                    error: `주문은 접수됐을 수 있지만 주문 번호를 받지 못했습니다. ${CHECK_APP}`,
                    order: order ?? row,
                },
                502,
            );
        }
        return json({ order: order ?? row });
    } catch (err) {
        // 주문은 이미 나갔다 — 기록 실패를 평범한 오류로 돌려주면 운영자가 다시 눌러 두 번째 주문이 나간다.
        console.error('[orders] 주문 결과 기록 실패', {
            id: row.id,
            status,
            error: message(err),
        });
        return json(
            {
                error: `주문은 나갔습니다(${status}). 결과를 기록하지 못했습니다 — ${CHECK_APP}`,
                order: row,
            },
            502,
        );
    }
}

async function handler(req: Request): Promise<Response> {
    if (!(await isAuthenticated(req))) return new Response('Forbidden', { status: 403 });
    const db = getDb();
    if (req.method === 'POST') return place(db, req);
    if (req.method !== 'GET') return new Response(null, { status: 405 });
    await refreshManualOrders(db).catch((err) => console.warn('[orders] refresh failed', err));
    return json(await getRecentManualOrders(db));
}

export const GET = handler;
export const POST = handler;
