import { getDb } from './_lib/db.js';
import { isAuthenticated } from './_lib/auth.js';
import {
    endedText,
    inOrderQueue,
    manualStatusFromDetail,
    SETTLE_ATTEMPTS,
    SETTLE_INTERVAL_MS,
    slippedAway,
} from './_lib/manual-orders.js';
import { forgetOpenOrders, outsideOrders, withoutOurs } from './_lib/open-orders.js';
import { nextSession } from './_lib/session.js';
import type { Db } from '../lib/db/index.js';
import { configuredBrokers, runWithBroker } from '../lib/broker-context.js';
import { etDayStart } from '../lib/market-session.js';
import { sleep } from '../lib/sleep.js';
import { cancelOrder } from '../lib/trading/account.js';
import {
    getOrder,
    listOpenOrders,
    modifyOrder,
    type OpenOrder,
    type ReservedOrder,
} from '../lib/trading/orders.js';
import { UnknownOutcomeError } from '../lib/trading/types.js';

/**
 * 증권사에 걸려 있는데 이 앱이 내지 않은 것: 증권사 앱에서 낸 미체결 주문과 예약주문.
 *
 * 장부에 적지 않는다. 증권사의 목록이 곧 답이고, 여기서 하는 취소와 정정도 증권사에 그대로 넘긴다. 체결되면 앱 밖에서 사고판 것이다
 * (`_lib/outside-sales.ts`). 이 앱이 낸 것은 `/api/orders`와 `/api/conditions`의 몫이라 여기서는 손대지 않는다.
 */
const ORDER_ID = /^[\w.-]{1,80}$/;
const MAX_PRICE = 1_000_000;
const HALF_HOUR_MS = 30 * 60_000;

const json = (body: unknown, status = 200) => Response.json(body, { status });
const message = (err: unknown) => (err instanceof Error ? err.message : String(err));
const sideOf = (o: { side: string }) => (o.side === 'BUY' ? 'buy' : 'sell');

/** 예약주문이 다음에 나가는 때. 장 마감 쪽은 어느 나라 날짜인지 증권사가 말하지 않아 시각으로 적지 않는다. */
function startsAt(o: ReservedOrder, now: Date): Date | null {
    const noon = new Date(`${o.from}T17:00:00Z`);
    if ((o.at !== 'open' && o.at !== 'open+30') || Number.isNaN(noon.getTime())) return null;
    const first = etDayStart(noon);
    const open = nextSession(first > now ? first : now, 'open');
    return new Date(open.getTime() + (o.at === 'open+30' ? HALF_HOUR_MS : 0));
}

async function list(db: Db): Promise<Response> {
    const now = new Date();
    const accounts = await Promise.all(
        configuredBrokers().map(async (broker) => ({
            broker,
            ...(await outsideOrders(db, broker)),
        })),
    );
    return json({
        orders: accounts.flatMap(({ broker, orders }) =>
            orders.map(({ amendOf: _, ...o }) => ({ ...o, broker, side: sideOf(o) })),
        ),
        reserved: accounts.flatMap(({ broker, reserved }) =>
            reserved.map((o) => ({
                ...o,
                broker,
                side: sideOf(o),
                startsAt: startsAt(o, now),
            })),
        ),
        failed: accounts.filter((a) => a.failed).map((a) => a.broker),
    });
}

/** 증권사가 받지 않았다. 대부분 그사이 끝난 것이라 지금 상태를 다시 읽어 사실대로 답한다. */
async function refused(order: OpenOrder, what: '취소' | '정정', err: unknown): Promise<Response> {
    const now = await statusOf(order.orderId).catch(() => null);
    return now?.resolvedAt
        ? json({ error: endedText(now.status) }, 409)
        : json({ error: `${what}하지 못했습니다: ${message(err)}` }, 502);
}
const statusOf = async (orderId: string) => manualStatusFromDetail(await getOrder(orderId));

/** 답만 잃었는가. 그러면 거절로 읽지 않고 지금 상태를 물어 답한다. 거절이면 그대로 던진다. */
const lostAnswer = (err: unknown): UnknownOutcomeError => {
    if (err instanceof UnknownOutcomeError) return err;
    throw err;
};
const unsure = (what: '취소' | '정정', err: UnknownOutcomeError) =>
    json({ error: `${what}됐는지 확인하지 못했습니다: ${message(err)}. 목록을 확인하세요.` }, 502);

async function cancel(order: OpenOrder): Promise<Response> {
    let lost: UnknownOutcomeError | null;
    try {
        lost = await cancelOrder(order.orderId).then(() => null, lostAnswer);
    } catch (err) {
        return refused(order, '취소', err);
    }
    let filled = order.filledQuantity;
    for (let i = 0; i < SETTLE_ATTEMPTS; i++) {
        if (i > 0) await sleep(SETTLE_INTERVAL_MS);
        const now = await statusOf(order.orderId).catch(() => null);
        if (now) filled = now.filledQuantity;
        if (now && slippedAway(now)) return json({ error: endedText(now.status) }, 409);
        if (now?.resolvedAt) return json({ quantity: order.quantity - filled, pending: false });
    }
    return lost ? unsure('취소', lost) : json({ quantity: order.quantity - filled, pending: true });
}

/** 접수된 것은 된 것이 아니다(`modifyPrice`, `api/orders.ts`): 원주문이 정정된 것으로 끝나는 것까지 보고 답한다. */
async function amend(order: OpenOrder, limitPrice: number): Promise<Response> {
    if (order.type !== 'limit') {
        return json({ error: '지정가 주문만 정정할 수 있습니다.' }, 409);
    }
    let next: { orderId: string } | UnknownOutcomeError;
    try {
        next = await modifyOrder(order.orderId, limitPrice, order.side).catch(lostAnswer);
    } catch (err) {
        return refused(order, '정정', err);
    }
    for (let i = 0; i < SETTLE_ATTEMPTS; i++) {
        if (i > 0) await sleep(SETTLE_INTERVAL_MS);
        const now = await statusOf(order.orderId).catch(() => null);
        if (now?.status === 'replaced') return json({ ok: true, pending: false });
        if (now?.resolvedAt) return json({ error: endedText(now.status) }, 409);
        const isRefused =
            'orderId' in next &&
            next.orderId !== '' &&
            (await statusOf(next.orderId).catch(() => null))?.status === 'rejected';
        if (isRefused) {
            const error = '정정이 거절됐습니다. 기존 주문은 그대로 걸려 있습니다.';
            return json({ error }, 409);
        }
    }
    return 'orderId' in next ? json({ ok: true, pending: true }) : unsure('정정', next);
}

async function change(db: Db, body: Record<string, unknown> | null): Promise<Response> {
    const { action, broker, orderId, limitPrice } = body ?? {};
    if (typeof broker !== 'string' || !(configuredBrokers() as string[]).includes(broker)) {
        return json({ error: '설정되지 않은 계좌입니다.' }, 400);
    }
    if (typeof orderId !== 'string' || !ORDER_ID.test(orderId)) {
        return json({ error: '주문을 확인하세요.' }, 400);
    }
    if (action !== 'cancel' && action !== 'amend') {
        return json({ error: '취소나 정정을 고르세요.' }, 400);
    }
    const isPrice = typeof limitPrice === 'number' && limitPrice > 0 && limitPrice <= MAX_PRICE;
    if (action === 'amend' && !isPrice) return json({ error: '지정가를 확인하세요.' }, 400);

    let order: OpenOrder | undefined;
    try {
        const open = await runWithBroker(broker, listOpenOrders);
        order = open.find((o) => o.orderId === orderId);
    } catch (err) {
        return json({ error: `주문 상태를 확인하지 못했습니다: ${message(err)}` }, 502);
    }
    if (!order) return json({ error: '이미 체결됐거나 취소된 주문입니다.' }, 409);
    const target = order;
    return inOrderQueue(broker, target.symbol, async () => {
        if ((await withoutOurs(db, [target])).length === 0) {
            return json({ error: '이 앱에서 낸 주문입니다. 목록을 다시 확인하세요.' }, 409);
        }
        return action === 'cancel' ? cancel(target) : amend(target, limitPrice as number);
    }).finally(() => forgetOpenOrders(broker));
}

async function handler(req: Request): Promise<Response> {
    if (!(await isAuthenticated(req))) return new Response('Forbidden', { status: 403 });
    const db = getDb();
    if (req.method === 'POST') {
        return change(db, (await req.json().catch(() => null)) as Record<string, unknown> | null);
    }
    if (req.method !== 'GET') return new Response(null, { status: 405 });
    return list(db);
}

export const GET = handler;
export const POST = handler;
