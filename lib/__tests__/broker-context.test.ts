import { afterEach, describe, expect, it } from 'vitest';
import { activeBroker, configuredBrokers, currentBroker, runWithBroker } from '../broker-context';

afterEach(() => {
    delete process.env.BROKER;
});

describe('configuredBrokers', () => {
    it.each([undefined, '', '  ', ' , '])('BROKER=%j → 토스 하나', (value) => {
        if (value === undefined) delete process.env.BROKER;
        else process.env.BROKER = value;
        expect(configuredBrokers()).toEqual(['toss']);
    });

    it('쉼표로 여러 계좌 — 순서를 지키고 공백·대소문자·중복을 정리한다', () => {
        process.env.BROKER = ' Meritz , toss,meritz, PAPER ';
        expect(configuredBrokers()).toEqual(['meritz', 'toss', 'paper']);
    });

    it('worst: 모르는 이름이 하나라도 있으면 throw — 오타가 조용히 빠지거나 토스로 떨어지지 않는다', () => {
        process.env.BROKER = 'toss,meritzz';
        expect(() => configuredBrokers()).toThrow(
            'Unknown BROKER "meritzz" (expected: toss | meritz | paper)',
        );
    });
});

describe('runWithBroker', () => {
    it('컨텍스트 밖: currentBroker는 undefined, activeBroker는 첫 번째 설정 계좌', () => {
        process.env.BROKER = 'meritz,toss';
        expect(currentBroker()).toBeUndefined();
        expect(activeBroker()).toBe('meritz');
    });

    it('컨텍스트는 await를 건너 유지되고, 동시에 도는 두 계좌가 섞이지 않는다', async () => {
        const seen = await Promise.all(
            (['toss', 'meritz'] as const).map((name) =>
                runWithBroker(name, async () => {
                    await new Promise((r) => setTimeout(r, name === 'toss' ? 10 : 1));
                    return [currentBroker(), activeBroker()];
                }),
            ),
        );
        expect(seen).toEqual([
            ['toss', 'toss'],
            ['meritz', 'meritz'],
        ]);
        expect(currentBroker()).toBeUndefined();
    });

    it('컨텍스트가 env보다 우선한다 — 설정에 없는 계좌의 행도 그 계좌로 처리된다', () => {
        process.env.BROKER = 'toss';
        expect(runWithBroker('Paper', () => activeBroker())).toBe('paper');
    });

    it('worst: DB 행의 계좌 값이 손상됐으면 throw — 엉뚱한 계좌로 주문하지 않는다', () => {
        expect(() => runWithBroker('kiwoom', () => 1)).toThrow('Unknown BROKER "kiwoom"');
        expect(() => runWithBroker(undefined as unknown as string, () => 1)).toThrow();
    });
});
