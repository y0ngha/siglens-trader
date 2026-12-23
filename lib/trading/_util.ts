import { Redis } from '@upstash/redis';
import { parseDecimal } from '../validation.js';
import type { OrderOutcome, TossOrderStatus } from './types.js';

/** Resolves after `ms` milliseconds. */
export function delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

let redisClient: Redis | null = null;
/** Lazily constructs the Upstash Redis client from env, or null if unconfigured (dev). */
export function getTradingRedis(): Redis | null {
    if (redisClient) return redisClient;
    const url = process.env.UPSTASH_REDIS_REST_URL;
    const token = process.env.UPSTASH_REDIS_REST_TOKEN;
    if (!url || !token) return null;
    redisClient = new Redis({ url, token });
    return redisClient;
}

// ── 브로커 구현체가 공유하는 주문 헬퍼 ──

export function validateOrderInputs(symbol: string, quantity: number): void {
    if (!symbol || typeof symbol !== 'string') throw new Error('Invalid symbol');
    if (!Number.isInteger(quantity) || quantity <= 0) {
        throw new Error('Quantity must be a positive integer');
    }
}

/**
 * 미국 주식 호가 단위에 맞춘 지정가: $1 이상은 소수 둘째 자리, 그 아래는 넷째 자리.
 * 브로커에 맡기면 토스는 남는 자리를 버리고(매수가가 말없이 낮아진다) 메리츠는 주문을 거절한다.
 */
export function limitPriceText(price: number): string {
    if (!Number.isFinite(price) || price <= 0) throw new Error('Limit price must be positive');
    return price.toFixed(price >= 1 ? 2 : 4);
}

/** 유한한 양수로 파싱되는 값만 통과시킨다. 그 외(없음/빈 문자열/0/음수)는 `null`. */
export function positiveOrNull(value: unknown): number | null {
    if (value == null) return null;
    const parsed = parseDecimal(value, NaN);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

/** 읽을 수 있는 시각만 통과시킨다. */
export function dateOrNull(value: string | null | undefined): Date | null {
    const at = value ? new Date(value) : null;
    return at && !Number.isNaN(at.getTime()) ? at : null;
}

/** 정규화 주문 상태 → 파사드 결과. `null`은 미확정(계속 폴링, 끝내 미확정이면 `pending`). */
export function mapStatus(
    s: TossOrderStatus,
    filledQuantity: number,
): OrderOutcome['status'] | null {
    switch (s) {
        case 'FILLED':
            return 'filled';
        case 'PARTIAL_FILLED':
            // non-terminal: reconcile cron resolves partial → filled when remaining quantity clears
            return 'partial';
        case 'REJECTED':
        case 'CANCEL_REJECTED':
        case 'REPLACE_REJECTED':
            return 'rejected';
        case 'CANCELED':
            // 부분 체결 뒤 잔량이 취소된 주문은 산(판) 주식이 있다. 'canceled'(종료)로 돌려주면
            // 호출부가 거부처럼 닫아 체결분이 장부에 안 남는다. 'partial'(미확정)로 남기면
            // reconcile이 같은 주문을 다시 조회해 CANCELED + 체결분 → needs_review + 메일로 넘긴다.
            return filledQuantity > 0 ? 'partial' : 'canceled';
        case 'REPLACED':
            return null; // 정정으로 원주문 대체됨. 봇은 정정하지 않는다(수동 주문은 manualStatusFromDetail이 읽는다)
        default:
            return null; // PENDING/PENDING_* → 미확정
    }
}
