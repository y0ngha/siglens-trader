import { isUsTradingDay } from '@y0ngha/siglens-core';
import type { Db } from '../../lib/db/index.js';
import { getConfigValue } from '../../lib/db/queries.js';
import { etDateOf } from '../../lib/market-session.js';
import { INDEX_DIP_HOLD_DAYS, indexGroupOf } from '../../lib/strategy/index-dip.js';
import { ma5ExitPrice, type DailyBar } from '../../lib/strategy/mean-reversion.js';
import { readMrParams } from './mr-config.js';
import { nextSession } from './session.js';

const DAY_MS = 86_400_000;

/**
 * 봇이 다음에 판단할 장(장중이면 오늘, 마감 뒤나 휴장일이면 다음 거래일)에서 5일선 회복 청산이 켜지는 종가. 바로 앞 장의
 * 봉이 없으면 null이다: 마감 직후 공급자가 오늘 봉을 빠뜨렸을 때 한 장 묵은 기준을 지금 것처럼 보여주면 안 된다.
 */
export function nextExitPrice(bars: readonly DailyBar[], now: Date): number | null {
    const decision = nextSession(now, 'close');
    let previous = decision;
    do previous = new Date(previous.getTime() - DAY_MS);
    while (!isUsTradingDay(previous));
    return bars.some((b) => b.date === etDateOf(previous))
        ? ma5ExitPrice(bars, etDateOf(decision))
        : null;
}

/** 봇이 파는 규칙. `index`는 정해진 거래일째(손절 없음), `mr`는 5일선 회복 · 최대 보유 기간 · 재난 손절이다. */
export interface ExitRule {
    exitRule: 'mr' | 'index';
    maxHoldDays: number;
}

/**
 * 종목마다 봇이 어느 규칙으로 파는가. 주문을 내는 지수 묶음의 종목은 지수 규칙이고 나머지는 RSI(2) 규칙이다. `execute`가
 * 소유를 가르는 것과 같은 설정을 읽는다.
 */
export async function readExitRules(db: Db): Promise<(symbol: string) => ExitRule> {
    const on = async (key: string) => (await getConfigValue<unknown>(db, key)) !== false;
    const [{ maxHoldDays }, track, one, three] = await Promise.all([
        readMrParams(db),
        on('idx_track_enabled'),
        on('idx_orders_1x'),
        on('idx_orders_3x'),
    ]);
    return (symbol) => {
        const group = indexGroupOf(symbol);
        const byIndex = track && group != null && (group === '1x' ? one : three);
        return byIndex
            ? { exitRule: 'index', maxHoldDays: INDEX_DIP_HOLD_DAYS }
            : { exitRule: 'mr', maxHoldDays };
    };
}
