import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { OrderBook } from '../OrderBook';
import { api } from '@/lib/api';

vi.mock('@/lib/api', async (orig) => ({
    ...(await orig<typeof import('@/lib/api')>()),
    api: { getOrderbook: vi.fn() },
}));
const mocked = vi.mocked(api);

const levels = (from: number, step: number) =>
    Array.from({ length: 10 }, (_, i) => ({ price: from + i * step, quantity: 100 * (i + 1) }));

function renderBook(over: Partial<Parameters<typeof OrderBook>[0]> = {}) {
    const onPick = vi.fn();
    const client = new QueryClient();
    render(
        <QueryClientProvider client={client}>
            <OrderBook
                symbol="NVDA"
                broker="toss"
                price={200}
                previousClose={198}
                onPick={onPick}
                {...over}
            />
        </QueryClientProvider>,
    );
    return onPick;
}

beforeEach(() => {
    vi.resetAllMocks();
    mocked.getOrderbook.mockResolvedValue({
        symbol: 'NVDA',
        source: 'toss',
        asks: levels(201, 1),
        bids: levels(199, -1),
    });
});

describe('OrderBook', () => {
    it('가까운 다섯 단계씩, 매도는 위에서 현재가 쪽으로 내려온다. 잔량을 같이 보여준다', async () => {
        renderBook();
        await screen.findByRole('button', { name: '매도 호가 $201.00, 100주' });
        const prices = (label: string) =>
            within(screen.getByRole('list', { name: label }))
                .getAllByRole('button')
                .map((b) => b.getAttribute('aria-label')!.match(/\$(\d+)/)![1]);
        expect(prices('매도 호가')).toEqual(['205', '204', '203', '202', '201']);
        expect(prices('매수 호가')).toEqual(['199', '198', '197', '196', '195']);
        expect(mocked.getOrderbook).toHaveBeenCalledWith('NVDA', 'toss', expect.anything());
    });

    it('누르면 그 가격을 알린다. 현재가도 누를 수 있다', async () => {
        const onPick = renderBook();
        const user = userEvent.setup();
        await user.click(await screen.findByRole('button', { name: /매수 호가 \$197\.00/ }));
        await user.click(screen.getByRole('button', { name: '현재가 $200.00' }));
        expect(onPick.mock.calls).toEqual([[197], [200]]);
    });

    it('많은 잔량은 줄여 쓴다', async () => {
        mocked.getOrderbook.mockResolvedValue({
            symbol: 'NVDA',
            source: 'toss',
            asks: [{ price: 201, quantity: 12_345 }],
            bids: [],
        });
        renderBook();
        expect(await screen.findByText('12.3K')).toBeInTheDocument();
        expect(
            screen.getByRole('button', { name: '매도 호가 $201.00, 12,345주' }),
        ).toBeInTheDocument();
    });

    it('호가를 줄 계좌가 없으면 현재가 위아래의 가격표를 잔량 없이 보여준다', async () => {
        mocked.getOrderbook.mockResolvedValue({
            symbol: 'NVDA',
            source: null,
            asks: [],
            bids: [],
        });
        const onPick = renderBook();
        expect(await screen.findByText(/가격만 표시합니다/)).toBeInTheDocument();
        await userEvent.setup().click(screen.getByRole('button', { name: '매도 호가 $200.10' }));
        expect(onPick).toHaveBeenCalledWith(200.1);
    });

    it('단계가 모자라면 그 바깥을 잔량 없는 가격으로 채운다. 누를 수 있는 칸은 늘 위아래 다섯이다', async () => {
        mocked.getOrderbook.mockResolvedValue({
            symbol: 'NVDA',
            source: 'toss',
            asks: [{ price: 134.58, quantity: 511 }],
            bids: [],
        });
        renderBook({ price: 134.56 });
        await screen.findByRole('button', { name: '매도 호가 $134.58, 511주' });
        const names = (label: string) =>
            within(screen.getByRole('list', { name: label }))
                .getAllByRole('button')
                .map((b) => b.getAttribute('aria-label'));
        expect(names('매도 호가')).toEqual([
            '매도 호가 $134.90',
            '매도 호가 $134.80',
            '매도 호가 $134.70',
            '매도 호가 $134.60',
            '매도 호가 $134.58, 511주',
        ]);
        expect(names('매수 호가')).toEqual([
            '매수 호가 $134.50',
            '매수 호가 $134.40',
            '매수 호가 $134.30',
            '매수 호가 $134.20',
            '매수 호가 $134.10',
        ]);
        expect(screen.queryByText(/잔량이 없어/)).not.toBeInTheDocument();
    });

    it('worst: 호가가 지금 가격과 떨어져 있으면 앞 장의 것일 수 있다고 적는다', async () => {
        const warning = '지금 가격과 떨어진 호가입니다. 앞 장의 호가일 수 있습니다.';
        renderBook({ price: 200 });
        await screen.findByRole('button', { name: '매도 호가 $201.00, 100주' });
        expect(screen.queryByText(warning)).not.toBeInTheDocument();
        // 매도 1호가(201)보다 1% 넘게 높은 가격에 거래되고 있다.
        renderBook({ price: 204 });
        expect(await screen.findByText(warning)).toBeInTheDocument();
        // 매수 1호가(199)보다 1% 넘게 낮은 가격도 같다.
        renderBook({ price: 196 });
        await vi.waitFor(() => expect(screen.getAllByText(warning)).toHaveLength(2));
    });

    it('worst: 조회에 실패해도 가격표로 고를 수 있다', async () => {
        mocked.getOrderbook.mockRejectedValue(new Error('down'));
        renderBook();
        expect(
            await screen.findByRole('button', { name: '매수 호가 $199.90' }),
        ).toBeInTheDocument();
    });

    it('worst: 호가도 시세도 없으면 불러오는 중이라고 말한다', async () => {
        mocked.getOrderbook.mockRejectedValue(new Error('down'));
        renderBook({ price: null, previousClose: null });
        expect(await screen.findByText('시세를 불러오는 중…')).toBeInTheDocument();
    });

    it('edge: 시세만 없으면 호가는 보여주고 현재가는 누를 수 없다', async () => {
        renderBook({ price: null, previousClose: null });
        expect(await screen.findByRole('button', { name: /매도 호가 \$201/ })).toBeEnabled();
        expect(screen.getByRole('button', { name: '현재가 없음' })).toBeDisabled();
    });
});
