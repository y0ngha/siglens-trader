import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { APPEAR_MS, DOUBLE_TAP_MS, useConfirm } from '../useConfirm';

describe('useConfirm', () => {
    const run = vi.fn();
    beforeEach(() => {
        run.mockReset();
        vi.useFakeTimers();
    });
    afterEach(() => vi.useRealTimers());
    const wait = (ms: number) => act(() => vi.advanceTimersByTime(ms));
    const start = () => {
        const { result, rerender } = renderHook(({ what }) => useConfirm(run, what), {
            initialProps: { what: '10주' },
        });
        return { result, rerender, press: () => act(() => result.current.press()) };
    };

    it('조금 뒤에 다시 눌러야 나간다. 나가면 처음으로 돌아온다', () => {
        const { result, press } = start();
        wait(APPEAR_MS);
        press();
        expect(result.current.armed).toBe(true);
        expect(run).not.toHaveBeenCalled();
        wait(DOUBLE_TAP_MS);
        press();
        expect(run).toHaveBeenCalledTimes(1);
        expect(result.current.armed).toBe(false);
    });

    it('방금 나타난 버튼은 받지 않는다. 다른 버튼을 누르던 손가락 밑에 나타났을 수 있다', () => {
        const { result, press } = start();
        wait(APPEAR_MS - 1);
        press();
        expect(result.current.armed).toBe(false);
    });

    it('손가락이 두 번 닿은 것은 확인이 아니다. 세 번째 누름이 확인이다', () => {
        const { result, press } = start();
        wait(APPEAR_MS);
        press();
        wait(DOUBLE_TAP_MS - 1);
        press();
        expect(run).not.toHaveBeenCalled();
        expect(result.current.armed).toBe(true);
        wait(1);
        press();
        expect(run).toHaveBeenCalledTimes(1);
    });

    it('5초가 지나거나 내용이 바뀌면 풀린다', () => {
        const { result, rerender, press } = start();
        wait(APPEAR_MS);
        press();
        wait(5000);
        expect(result.current.armed).toBe(false);
        press();
        rerender({ what: '20주' });
        wait(1000);
        press();
        expect(result.current.armed).toBe(true);
        expect(run).not.toHaveBeenCalled();
        // 잠깐 다른 내용이었다가 돌아와도 처음부터다. 5초 안이어도 앞의 확인은 끝났다.
        rerender({ what: '10주' });
        rerender({ what: '20주' });
        expect(result.current.armed).toBe(false);
    });

    it('worst: 바뀐 내용이 확인된 채로 그려지는 순간이 없다. 그린 뒤에 풀면 그 틈의 누름이 바뀐 주문을 낸다', () => {
        const drawn: Array<[string, boolean]> = [];
        const { result, rerender } = renderHook(
            ({ what }) => {
                const confirm = useConfirm(run, what);
                drawn.push([what, confirm.armed]);
                return confirm;
            },
            { initialProps: { what: '10주' } },
        );
        wait(APPEAR_MS);
        act(() => result.current.press());
        expect(drawn.at(-1)).toEqual(['10주', true]);
        rerender({ what: '20주' });
        expect(drawn.filter(([what]) => what === '20주').some(([, armed]) => armed)).toBe(false);
    });
});
