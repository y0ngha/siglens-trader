import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { api } from '@/lib/api';
import { memoryStorage } from '@/lib/__tests__/memory-storage';

vi.mock('lightweight-charts', () => ({}));
vi.mock('@/lib/api', async (orig) => {
    const real = await orig<typeof import('@/lib/api')>();
    const pending = () => new Promise(() => {});
    return {
        ...real,
        api: {
            ...(Object.fromEntries(
                Object.keys(real.api).map((name) => [name, pending]),
            ) as unknown as typeof real.api),
            getMe: vi.fn(),
            getPending: vi.fn(),
            logout: vi.fn(),
        },
    };
});
const mocked = vi.mocked(api);

describe('더보기 메뉴', () => {
    beforeEach(() => {
        vi.stubGlobal('localStorage', memoryStorage());
        vi.stubGlobal('__APP_VERSION__', '0.0.0');
        mocked.getMe.mockResolvedValue({ id: '1', email: 'me@example.com' } as never);
        mocked.getPending.mockResolvedValue([]);
        mocked.logout.mockResolvedValue({ success: true });
    });
    afterEach(() => {
        vi.unstubAllGlobals();
        delete document.documentElement.dataset.theme;
    });

    it('화면 모드를 바꾸고 로그아웃한다', async () => {
        const user = userEvent.setup();
        render(
            <QueryClientProvider client={new QueryClient()}>
                <App />
            </QueryClientProvider>,
        );
        await user.click(await screen.findByTestId('more-button'));
        const menu = screen.getByTestId('overflow-sheet');
        const dark = screen.getAllByRole('radio', { name: '다크' }).find((r) => menu.contains(r))!;
        expect(dark).not.toBeChecked();
        await user.click(dark);
        expect(dark).toBeChecked();
        expect(document.documentElement.dataset.theme).toBe('dark');
        const logout = screen
            .getAllByRole('button', { name: '로그아웃' })
            .find((b) => menu.contains(b))!;
        await user.click(logout);
        await waitFor(() => expect(mocked.logout).toHaveBeenCalled());
    });
});
