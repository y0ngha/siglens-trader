import type { Db } from '../../lib/db/index.js';
import { getNeedsReviewSymbols, getPendingSubmittedOrders } from '../../lib/db/queries.js';
import { claimsSince } from './manual-orders.js';

/** 봇 포지션을 고치기 전에 잡는 락. execute가 포지션을 보고 파는 사이에 장부가 바뀌면 안 된다. */
export const EXECUTE_LOCK_KEY = 'cron:execute:lock';

/** 결말이 나지 않은 봇 주문이 있는 종목(미체결, 최근 7일의 `needs_review`). 체결 중인 상태를 장부에 굳히지 않는다. */
export async function unsettledBotSymbols(db: Db): Promise<string[]> {
    const [inflight, needsReview] = await Promise.all([
        getPendingSubmittedOrders(db),
        getNeedsReviewSymbols(db, claimsSince()),
    ]);
    return [...new Set([...inflight.map((o) => o.symbol), ...needsReview])].sort();
}
