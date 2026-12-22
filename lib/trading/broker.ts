import type { Broker } from './types.js';
import * as tossOrders from './toss/orders.js';
import * as tossAccount from './toss/account.js';
import * as meritzOrders from './meritz/orders.js';
import * as meritzAccount from './meritz/account.js';

const BROKERS: Record<string, Broker> = {
    toss: { ...tossOrders, ...tossAccount },
    meritz: { ...meritzOrders, ...meritzAccount },
};

/** `BROKER` env로 구현체를 고른다(기본 `toss`). 호출 시점에 읽는다 — 오타는 조용히 토스로 떨어지지 않고 throw한다. */
export function getBroker(): Broker {
    const name = (process.env.BROKER ?? 'toss').trim().toLowerCase() || 'toss';
    const broker = BROKERS[name];
    if (!broker)
        throw new Error(`Unknown BROKER "${name}" (expected: ${Object.keys(BROKERS).join(' | ')})`);
    return broker;
}
