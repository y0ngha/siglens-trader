export const usd = (n: number) =>
    n.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 2 });

/** "가격이 $150.00 이하가 되면" · "장 마감 직전에" — 주문 버튼과 목록이 같은 문장을 쓴다. */
export function describeCondition(condition: string, triggerPrice: number | null): string {
    if (condition === 'at_close') return '장 마감 직전에';
    const price = triggerPrice != null ? usd(triggerPrice) : '-';
    return `가격이 ${price} ${condition === 'price_gte' ? '이상이' : '이하가'} 되면`;
}

export const MAX_SPLITS = 5;

/**
 * 분할 주문의 회차: 수량을 `count`번으로 나누고 가격을 `from`에서 `to`까지 같은 간격으로 놓는다.
 * 나머지 주식은 앞 회차부터 한 주씩 더한다(10주를 3번 → 4, 3, 3). 나눌 수 없으면(한 회차가 1주 미만) null.
 */
export function splitPlan(
    quantity: number,
    from: number,
    to: number,
    count: number,
): { quantity: number; price: number }[] | null {
    if (!Number.isInteger(count) || count < 2 || count > MAX_SPLITS) return null;
    if (!Number.isInteger(quantity) || quantity < count) return null;
    if (!(from > 0) || !(to > 0) || !Number.isFinite(from) || !Number.isFinite(to)) return null;
    const base = Math.floor(quantity / count);
    const extra = quantity % count;
    return Array.from({ length: count }, (_, i) => ({
        quantity: base + (i < extra ? 1 : 0),
        price: Math.round((from + ((to - from) * i) / (count - 1)) * 100) / 100,
    }));
}
