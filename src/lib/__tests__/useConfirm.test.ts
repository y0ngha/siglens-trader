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
        const { result } = renderHook(() => useConfirm(run));
        return { result, press: () => act(() => result.current.press()) };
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
        const { result, press } = start();
        wait(APPEAR_MS);
        press();
        wait(5000);
        expect(result.current.armed).toBe(false);
        press();
        act(() => result.current.disarm());
        wait(1000);
        press();
        expect(result.current.armed).toBe(true);
        expect(run).not.toHaveBeenCalled();
    });
});
