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
        const client = new QueryClient();
        render(
            <QueryClientProvider client={client}>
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
        // 로그아웃하지 못했으면 로그인 화면을 보여주지 않는다. 쿠키가 남아 있어 다시 열면 들어가 있다.
        mocked.logout.mockRejectedValueOnce(new TypeError('Failed to fetch'));
        await user.click(logout);
        await waitFor(() => expect(logout).toHaveTextContent('로그아웃 실패, 다시 누르기'));
        expect(screen.getByTestId('more-button')).toBeInTheDocument();
        // 됐으면 바로 로그인 화면이다. 앞 사람의 것은 남기지 않는다.
        await user.click(logout);
        expect(await screen.findByRole('button', { name: '로그인' })).toBeInTheDocument();
        expect(screen.queryByTestId('more-button')).not.toBeInTheDocument();
        expect(
            client
                .getQueryCache()
                .getAll()
                .map((q) => q.queryKey),
        ).toEqual([['me']]);
    });
});
