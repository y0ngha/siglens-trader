import crypto from 'node:crypto';
import { isEtRegularSessionOpen } from '@y0ngha/siglens-core';
import { getDb } from './_lib/db.js';
import { isAuthenticated } from './_lib/auth.js';
import { getConfigValue, getOpenPositionBySymbol } from '../lib/db/queries.js';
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
    if (!isEtRegularSessionOpen(new Date())) {
        return json(
            { error: '지금은 미국 정규장이 아닙니다. 시장가 주문은 정규장에서만 낼 수 있습니다.' },
            409,
        );
    }

    return runWithBroker(broker, async () => {
        if (side === 'sell') {
            // 봇의 주식은 팔지 않는다. 매도 가능 수량이나 봇 몫을 못 읽으면 그 경계를 모르므로 받지 않는다.
            let manualSellable: number;
            let botQuantity = 0;
            try {
                const botIsLive =
                    ((await getConfigValue<string>(db, 'trading_mode')) ?? 'dry_run') !== 'dry_run';
                const sellable = await getSellableQuantity(symbol);
                if (sellable == null) throw new Error('매도 가능 수량을 읽지 못했습니다');
                botQuantity = botIsLive
                    ? ((await getOpenPositionBySymbol(db, symbol))?.quantity ?? 0)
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
                    error: `주문 결과를 확인하지 못했습니다: ${message(err)}. 증권사 앱에서 체결 여부를 확인하세요.`,
                    order: order ?? row,
                },
                502,
            );
        }

        const done = outcome.status !== 'pending' && outcome.status !== 'partial';
        const order = await updateManualOrder(db, row.id, {
            status: outcome.status,
            filledQuantity:
                outcome.filledQuantity ?? (outcome.status === 'filled' ? quantity : undefined),
            filledPrice: outcome.avgFilledPrice,
            brokerOrderId: outcome.orderId || undefined,
            rejectReason: outcome.rejectReason,
            resolvedAt: done ? new Date() : undefined,
        });
        return json({ order: order ?? row });
    });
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
