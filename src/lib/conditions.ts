export const usd = (n: number) =>
    n.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 2 });

/** "가격이 $150.00 이하가 되면" · "장 마감 직전에" — 주문 버튼과 목록이 같은 문장을 쓴다. */
export function describeCondition(condition: string, triggerPrice: number | null): string {
    if (condition === 'at_close') return '장 마감 직전에';
    const price = triggerPrice != null ? usd(triggerPrice) : '—';
    return `가격이 ${price} ${condition === 'price_gte' ? '이상이' : '이하가'} 되면`;
}
