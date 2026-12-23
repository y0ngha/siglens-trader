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

/** 봇의 체결을 장부에 올리지 못했을 때 할 일. 산 주식은 봇 장부에 없으니 운영자의 것으로 보이고 봇이 팔지 않는다. */
export const unbookedAdvice = (side: string) =>
    side === 'buy'
        ? '봇 장부에 올리지 않았습니다. 봇이 팔지 않으니 매매 화면에서 직접 관리하세요.'
        : '수동 기록 필요.';
