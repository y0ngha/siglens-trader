import { activeBroker, BROKER_NAMES, type BrokerName } from '../../lib/broker-context.js';
import { getConfigRow, getRealizedPnlSince } from '../../lib/db/queries.js';
import type { Db } from '../../lib/db/index.js';
import type { BotBudget } from '../../lib/strategy/allocation.js';

const keyOf = (broker: BrokerName) => `bot_budget_${broker}`;
/** 계좌별 봇 예산의 설정 키. */
export const BOT_BUDGET_KEYS: ReadonlySet<string> = new Set(BROKER_NAMES.map(keyOf));

/**
 * 지금 계좌의 봇 예산(`docs/specs/2026-12-24-bot-budget-design.md`). 저장한 적이 없으면 null이고, 봇은 계좌의 달러를 전부 쓴다.
 *
 * 손익은 금액을 저장한 때(`since`)부터 센다. 행은 있는데 값을 읽을 수 없으면 0으로 본다: 제한 없음으로 떨어지면 달러를 전부
 * 쓴다. 조회 실패는 던진다 — 예산이 있는지 모르는 채로 사면 안 된다.
 */
export async function readBotBudget(
    db: Db,
    tradingMode: string,
): Promise<(BotBudget & { since: Date }) | null> {
    const key = keyOf(activeBroker());
    const row = await getConfigRow(db, key);
    if (!row) return null;
    const { value, updatedAt: since } = row;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
        console.error(`[bot-budget] ${key}를 읽을 수 없어 0으로 봅니다`, value);
        return { usd: 0, realized: 0, since };
    }
    return { usd: value, realized: await getRealizedPnlSince(db, tradingMode, since), since };
}
