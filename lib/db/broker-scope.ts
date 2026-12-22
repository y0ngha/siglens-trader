import { eq, type SQL } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import { currentBroker } from '../broker-context.js';

/**
 * 계좌 범위 조건. 계좌 컨텍스트(`runWithBroker`) 안이면 그 계좌의 행만, 밖(대시보드 조회)이면
 * 조건 없음 = 전 계좌. 쓰기는 `activeBroker()`로 계좌를 명시한다 — 읽기와 쓰기가 같은 컨텍스트를 본다.
 */
export function brokerScope(column: AnyPgColumn): SQL | undefined {
    const broker = currentBroker();
    return broker ? eq(column, broker) : undefined;
}
