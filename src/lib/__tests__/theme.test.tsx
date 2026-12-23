import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryStorage } from './memory-storage';
import { setTheme, usePalette, useTheme } from '../theme';

function Probe() {
    return (
        <p>
            {useTheme()} {usePalette().mine}
        </p>
    );
}

describe('화면 모드', () => {
    beforeEach(() => vi.stubGlobal('localStorage', memoryStorage()));
    afterEach(() => {
        vi.unstubAllGlobals();
        delete document.documentElement.dataset.theme;
    });

    it('처음에는 라이트다. 바꾸면 화면과 차트의 색이 함께 바뀌고 이 기기에 남는다', () => {
        render(<Probe />);
        expect(screen.getByText('light #191b1f')).toBeInTheDocument();
        act(() => setTheme('dark'));
        expect(screen.getByText('dark #eceef1')).toBeInTheDocument();
        expect(document.documentElement.dataset.theme).toBe('dark');
        expect(localStorage.getItem('theme')).toBe('dark');
    });

    it('worst: 저장할 수 없는 기기에서도 바뀐다', () => {
        vi.stubGlobal('localStorage', {
            setItem: () => {
                throw new Error('QuotaExceeded');
            },
        });
        render(<Probe />);
        act(() => setTheme('dark'));
        expect(screen.getByText('dark #eceef1')).toBeInTheDocument();
    });
});
