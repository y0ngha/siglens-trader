import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * 어느 증권 계좌의 일을 하고 있는가.
 *
 * 봇은 계좌마다 같은 규칙을 **따로** 돌린다(계좌별 총자산·한도·포지션). 그 "지금 계좌"를 함수 인자로
 * 내리지 않고 비동기 컨텍스트에 둔다 — `lib/trading`의 디스패처와 `lib/db/queries.ts`의 장부 조회가
 * 같은 값을 읽어야 하고, 한쪽만 바뀌면 토스 주문이 메리츠 장부에 적힌다.
 *
 * 컨텍스트가 없으면(대시보드 조회) 장부 조회는 **모든 계좌**를 돌려주고, 쓰기와 브로커 호출은
 * 첫 번째 계좌(`configuredBrokers()[0]`)로 간다.
 */
export const BROKER_NAMES = ['toss', 'meritz', 'paper'] as const;
export type BrokerName = (typeof BROKER_NAMES)[number];

const store = new AsyncLocalStorage<BrokerName>();

function parseName(raw: string): BrokerName {
    const name = raw.trim().toLowerCase();
    if (!(BROKER_NAMES as readonly string[]).includes(name)) {
        throw new Error(`Unknown BROKER "${name}" (expected: ${BROKER_NAMES.join(' | ')})`);
    }
    return name as BrokerName;
}

/**
 * `BROKER` env — 쉼표로 여러 계좌(`toss,meritz`). 비어 있으면 `toss`. 호출 시점에 읽는다.
 * 모르는 이름은 조용히 토스로 떨어지지 않고 throw한다.
 */
export function configuredBrokers(): BrokerName[] {
    const names = (process.env.BROKER ?? '')
        .split(',')
        .filter((s) => s.trim() !== '')
        .map(parseName);
    return names.length === 0 ? ['toss'] : [...new Set(names)];
}

/** 컨텍스트에 걸린 계좌. 없으면 undefined — 장부 조회가 "전 계좌"로 읽는 신호다. */
export function currentBroker(): BrokerName | undefined {
    return store.getStore();
}

/** 쓰기·브로커 호출이 향하는 계좌: 컨텍스트, 없으면 첫 번째 설정 계좌. */
export function activeBroker(): BrokerName {
    return store.getStore() ?? configuredBrokers()[0];
}

/** `fn`을 그 계좌의 컨텍스트에서 돌린다. DB 행에서 읽은 값도 여기서 검증된다. */
export function runWithBroker<T>(name: string, fn: () => T): T {
    return store.run(parseName(name), fn);
}
