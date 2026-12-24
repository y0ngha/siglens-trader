import type { Db } from '../../lib/db/index.js';
import { runWithBroker } from '../../lib/broker-context.js';
import {
    getManualOrdersByBrokerIds,
    getUnresolvedManualOrders,
    originalIdOf,
    REPLACEMENT_UNKNOWN,
    type ManualOrder,
} from '../../lib/db/manual-orders.js';
import { getPendingSubmittedOrders, getTrackedTossOrderIds } from '../../lib/db/queries.js';
import {
    listOpenOrders,
    listReservedOrders,
    type OpenOrder,
    type ReservedOrder,
} from '../../lib/trading/orders.js';
import { couldBe } from './manual-orders.js';

/** 화면은 몇 초마다 묻고 탭이 여럿일 수 있다. 이만큼은 같은 답을 돌려쓴다. */
const CACHE_MS = 5000;
/** 이만큼만 기다린다. 느린 증권사 하나가 다른 계좌의 주문까지 가리면 안 된다. */
const WAIT_MS = 6000;
/** 방금 끝난 우리 주문은 증권사의 목록에 잠깐 그대로 보일 수 있다. 답을 잃은 정정도 이 안에는 확정된다. */
const JUST_ENDED_MS = 60_000;

interface Standing {
    orders: OpenOrder[];
    reserved: ReservedOrder[];
    /** 둘 가운데 하나라도 읽지 못했다. */
    failed: boolean;
}
/** `at`은 답이 온 때다. 아직이면 null이고, 그동안은 새로 묻지 않는다. */
const cache = new Map<string, { at: number | null; answer: Promise<Standing> }>();
/** 방금 바꿨다. 다음에는 다시 묻는다. */
export const forgetOpenOrders = (broker: string) => cache.delete(broker);

function ask(broker: string): Promise<Standing> {
    const hit = cache.get(broker);
    if (hit && (hit.at == null || Date.now() - hit.at < CACHE_MS)) return hit.answer;
    const answer = runWithBroker(broker, () =>
        Promise.allSettled([listOpenOrders(), listReservedOrders()]),
    ).then(([orders, reserved]) => {
        for (const r of [orders, reserved]) {
            if (r.status === 'rejected') {
                console.warn('[open-orders] 조회 실패', { broker, error: String(r.reason) });
            }
        }
        return {
            orders: orders.status === 'fulfilled' ? orders.value : [],
            reserved: reserved.status === 'fulfilled' ? reserved.value : [],
            failed: orders.status === 'rejected' || reserved.status === 'rejected',
        };
    });
    const entry = { at: null as number | null, answer };
    cache.set(broker, entry);
    void answer.then(() => (entry.at = Date.now()));
    return answer;
}

/** 이 계좌에 걸려 있는 것 가운데 이 앱이 내지 않은 주문과, 증권사에 맡겨 둔 예약주문. */
export async function outsideOrders(db: Db, broker: string): Promise<Standing> {
    let timer: ReturnType<typeof setTimeout>;
    const late = new Promise<Standing>((resolve) => {
        timer = setTimeout(() => resolve({ orders: [], reserved: [], failed: true }), WAIT_MS);
    });
    const standing = await Promise.race([ask(broker), late]).finally(() => clearTimeout(timer));
    const orders = await runWithBroker(broker, () => withoutOurs(db, standing.orders));
    return { ...standing, orders };
}

/** 이 종목에, 이 앱이 내지 않은 매수가 걸려 있는가. 못 읽었으면 없다고 본다: 확인 하나의 실패가 손절을 막으면 안 된다. */
export async function hasOutsideBuy(db: Db, broker: string, symbol: string): Promise<boolean> {
    const standing = await outsideOrders(db, broker).catch(() => null);
    return !!standing?.orders.some((o) => o.symbol === symbol && o.side === 'BUY');
}

/**
 * 이 앱이 낸 주문을 뺀다. 번호를 아는 것은 번호로, 아직 모르는 것(내는 중이거나 답을 잃었다)은 내용과 시각으로 가린다. 장부에서는 끝났는데
 * 증권사에 살아 있는 주문은 빼지 않는다: 어디에도 보이지 않는 주문이 있으면 안 된다. 그 계좌의 컨텍스트 안에서 부른다.
 */
export async function withoutOurs(db: Db, open: OpenOrder[]): Promise<OpenOrder[]> {
    if (open.length === 0) return [];
    const ids = open.flatMap((o) => [o.orderId, ...(o.amendOf ? [o.amendOf] : [])]);
    const [bot, known, unresolved, sending] = await Promise.all([
        getTrackedTossOrderIds(db, ids),
        getManualOrdersByBrokerIds(db, ids),
        getUnresolvedManualOrders(db),
        getPendingSubmittedOrders(db),
    ]);
    const mine = new Set(
        known
            .filter((o) => !o.resolvedAt || Date.now() - o.resolvedAt.getTime() < JUST_ENDED_MS)
            .map((o) => o.brokerOrderId),
    );
    /**
     * 아무것도 가리지 않는 정정 행: 증권사 앱에서 한 정정은 새 가격을 모르고, 원주문이 그대로 살아 있으면 정정은 되지 않은 것이다. 이것으로
     * 가리면 똑같은 주문을 증권사 앱에서 냈을 때 그 주문이 보이지 않는다.
     */
    const alive = new Set(unresolved.map((o) => o.id));
    const isMoot = (o: ManualOrder) =>
        o.rejectReason === REPLACEMENT_UNKNOWN ||
        (o.status === 'error' &&
            alive.has(originalIdOf(o) ?? NaN) &&
            Date.now() - o.createdAt.getTime() > JUST_ENDED_MS);
    const lost = [
        ...unresolved.filter((o) => !o.brokerOrderId && !isMoot(o)),
        // 봇은 시장가만 낸다.
        ...sending
            .filter((o) => !o.tossOrderId)
            .map((o) => ({ ...o, limitPrice: null, createdAt: o.submittedAt })),
    ];
    return open.filter((o) => {
        // 증권사 앱에서 우리 주문을 정정한 것이면 곧 장부가 잇는다.
        if (bot.has(o.orderId) || mine.has(o.orderId) || mine.has(o.amendOf ?? null)) return false;
        // 하나가 하나만 가린다. 똑같은 주문을 증권사 앱에서도 냈으면 그것은 보여야 한다.
        const at = lost.findIndex((x) => couldBe(x, o));
        if (at >= 0) lost.splice(at, 1);
        return at < 0;
    });
}
