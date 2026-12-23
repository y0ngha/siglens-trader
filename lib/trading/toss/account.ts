import { tossFetch } from './client.js';
import { unlessRefused } from './refusal.js';
import { parseDecimal } from '../../validation.js';
import type { TossHolding } from '../types.js';

interface HoldingsItemRaw {
    symbol: string;
    name: string;
    marketCountry: string;
    currency: string;
    quantity: string;
    lastPrice: string;
    averagePurchasePrice: string;
    profitLoss?: { amount?: string };
}

export async function getHoldings(): Promise<TossHolding[]> {
    const overview = await tossFetch<{ items?: HoldingsItemRaw[] }>('GET', '/api/v1/holdings', {
        account: true,
    });
    const items = overview.items ?? [];
    return items.map((it) => ({
        symbol: it.symbol,
        quantity: parseDecimal(it.quantity, 0),
        avgPrice: parseDecimal(it.averagePurchasePrice, 0),
        currentPrice: parseDecimal(it.lastPrice, 0),
        pnl: parseDecimal(it.profitLoss?.amount, 0),
        marketCountry: it.marketCountry,
        currency: it.currency,
    }));
}

/**
 * 매수 가능 현금. **읽을 수 없으면 throw한다 — 0이 아니다.** 0은 "현금이 없다"는 정상 값이라
 * 총자산을 줄여 칸 크기·일일 손실 한도를 함께 줄인다. 응답이 깨졌으면 호출부가 실패로 처리해
 * 마지막 사이징 기록으로 잰다(`api/_lib/cash.ts`).
 */
export async function getBuyingPower(currency: 'USD' | 'KRW'): Promise<number> {
    const res = await tossFetch<{ cashBuyingPower?: string }>('GET', '/api/v1/buying-power', {
        account: true,
        query: { currency },
    });
    const parsed = parseDecimal(res.cashBuyingPower, NaN);
    if (!Number.isFinite(parsed) || parsed < 0) {
        throw new Error(
            `Toss buying-power: unreadable cashBuyingPower (${String(res.cashBuyingPower)})`,
        );
    }
    return parsed;
}

/**
 * 매도 가능 수량. **읽을 수 없으면 `null`이다 — 0이 아니다.**
 *
 * 이전에는 파싱 실패가 `0`으로 떨어졌는데, 호출부는 0을 "팔 수 있는 주식이 없다"로 읽어
 * 청산을 조용히 건너뛴다(이메일도 없다). 브로커가 200에 필드명을 바꾸거나 `null`을 주는
 * 것만으로 손절이 무기한 막히는 경로였다. `null`은 호출부에서 "가드 비활성"으로 처리되어
 * 게이트가 정한 수량이 그대로 나간다 — 청산 fail-open 원칙과 같은 방향이다.
 *
 * 브로커가 명시적으로 `"0"`을 주는 것은 정상 값이므로 그대로 0을 반환한다.
 */
export async function getSellableQuantity(symbol: string): Promise<number | null> {
    const res = await tossFetch<{ sellableQuantity?: string }>('GET', '/api/v1/sellable-quantity', {
        account: true,
        query: { symbol },
    });
    if (res.sellableQuantity == null) return null;
    const parsed = parseDecimal(res.sellableQuantity, NaN);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

export async function cancelOrder(orderId: string): Promise<void> {
    await tossFetch('POST', `/api/v1/orders/${orderId}/cancel`, { account: true }).catch(
        unlessRefused,
    );
}

/**
 * 미국 정규장 영업일 여부. `etDate`는 미국 동부 기준 `YYYY-MM-DD`.
 * 휴장이면 모든 세션이 null. today 누락 시 보수적으로 false.
 *
 * **날짜를 반드시 넘긴다.** 스펙은 `date` 생략 시의 기준일을 정의하지 않고 응답 시각은 KST다.
 * 판단 틱(15:40 ET)은 KST로 다음 날 새벽이라, 서버가 KST 오늘로 해석하면 금요일 판단 틱이
 * 토요일(휴장)을 받아 그날 실주문을 통째로 건너뛴다. 응답의 `today.date`가 요청한 날짜와
 * 다르면 다른 날의 세션으로 판단하는 것이므로 throw한다 — 호출부가 조회 실패로 처리한다.
 */
export async function isUsMarketOpen(etDate: string): Promise<boolean> {
    const cal = await tossFetch<{ today?: { date?: string; regularMarket?: unknown | null } }>(
        'GET',
        '/api/v1/market-calendar/US',
        { query: { date: etDate } },
    );
    if (!cal.today) return false;
    if (cal.today.date !== etDate) {
        throw new Error(
            `market calendar date mismatch: requested ${etDate}, got ${String(cal.today.date)}`,
        );
    }
    return cal.today.regularMarket != null;
}
