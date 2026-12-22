import type { Broker } from './types.js';
import { activeBroker, type BrokerName } from '../broker-context.js';
import * as tossOrders from './toss/orders.js';
import * as tossAccount from './toss/account.js';
import * as meritzOrders from './meritz/orders.js';
import * as meritzAccount from './meritz/account.js';
import { paperBroker } from './paper.js';

const BROKERS: Record<BrokerName, Broker> = {
    toss: { ...tossOrders, ...tossAccount },
    meritz: { ...meritzOrders, ...meritzAccount },
    paper: paperBroker,
};

/**
 * 지금 계좌의 구현체. 계좌는 `runWithBroker` 컨텍스트가 정하고, 없으면 `BROKER` env의 첫 번째(기본 `toss`)다.
 * 호출 시점에 읽는다 — 오타는 조용히 토스로 떨어지지 않고 throw한다.
 */
export function getBroker(): Broker {
    return BROKERS[activeBroker()];
}
