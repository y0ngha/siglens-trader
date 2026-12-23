import type { ConditionalOrder } from '../../lib/db/conditional-orders.js';
import type { LivePriceDetail } from '../../lib/data/live-price.js';
import { sessionOpen, sessionPreviousClose } from './session.js';

type Trigger = Pick<ConditionalOrder, 'condition' | 'triggerPrice' | 'triggerBasis' | 'triggerPct'>;

/** 가격이 아니라 시각에 나가는 예약(장 시작, 장 마감)인가. */
export const isTimed = ({ condition }: Pick<ConditionalOrder, 'condition'>) =>
    condition === 'at_open' || condition === 'at_close';

/** 이 예약이 지금 보는 가격. 기준(시가 · 전일 종가)을 모르면 null. */
export function triggerPriceOf(
    order: Trigger,
    quote: LivePriceDetail | null,
    now: Date,
): number | null {
    if (order.triggerBasis == null) return Number(order.triggerPrice);
    const basis = (order.triggerBasis === 'open' ? sessionOpen : sessionPreviousClose)(quote, now);
    return basis == null ? null : basis * (1 + Number(order.triggerPct) / 100);
}

/** 가격 조건이 지금 맞는가. 시세나 기준을 모르면 맞지 않은 것이다. */
export function isConditionMet(order: Trigger, quote: LivePriceDetail | null, now: Date): boolean {
    const price = quote?.price;
    const trigger = triggerPriceOf(order, quote, now);
    if (price == null || trigger == null || !Number.isFinite(trigger)) return false;
    return order.condition === 'price_gte' ? price >= trigger : price <= trigger;
}
