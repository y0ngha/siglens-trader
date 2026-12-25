import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { vi, describe, it, expect, beforeEach } from 'vitest';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import { PositionsPage } from '../Positions';
import { api, ApiError, type AccountHolding } from '@/lib/api';

vi.mock('@/lib/api', async (orig) => ({
    ...(await orig<typeof import('@/lib/api')>()),
    api: {
        getPositions: vi.fn(),
        closePosition: vi.fn(),
        getAccounts: vi.fn(),
        getConditions: vi.fn(),
        getStatus: vi.fn(),
    },
}));

const mockedApi = vi.mocked(api);

function renderWithQuery(component: React.ReactElement) {
    const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
    });
    return render(
        <QueryClientProvider client={queryClient}>
            <MemoryRouter initialEntries={['/positions']}>
                <Routes>
                    <Route path="/positions" element={component} />
                    <Route path="*" element={<Elsewhere />} />
                </Routes>
            </MemoryRouter>
        </QueryClientProvider>,
    );
}
function Elsewhere() {
    const { pathname, search } = useLocation();
    return <p data-testid="url">{pathname + search}</p>;
}

const mockPositions = [
    {
        id: 1,
        symbol: 'AAPL',
        side: 'long',
        quantity: 10,
        avgPrice: '150.00',
        currentPrice: '165.00',
        openedAt: '2026-05-20T10:00:00Z',
        status: 'open',
    },
    {
        id: 2,
        symbol: 'TSLA',
        side: 'short',
        quantity: 5,
        avgPrice: '200.00',
        currentPrice: '180.00',
        openedAt: '2026-05-21T14:00:00Z',
        status: 'open',
    },
];

describe('PositionsPage', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mockedApi.getAccounts.mockResolvedValue([]);
        mockedApi.getConditions.mockResolvedValue([]);
        mockedApi.getStatus.mockResolvedValue({ tradingEnabled: true } as never);
    });

    it('shows loading skeleton initially', () => {
        mockedApi.getPositions.mockReturnValue(new Promise(() => {}));
        renderWithQuery(<PositionsPage />);
        expect(screen.getByLabelText('로딩 중')).toBeInTheDocument();
    });

    it('displays positions when loaded', async () => {
        mockedApi.getPositions.mockResolvedValue(mockPositions);

        renderWithQuery(<PositionsPage />);

        await waitFor(() => {
            expect(screen.getByRole('heading', { name: '봇이 산 주식 2' })).toBeInTheDocument();
        });

        expect(screen.getByText('AAPL')).toBeInTheDocument();
        expect(screen.getByText('10주')).toBeInTheDocument();
        expect(screen.getByText('$150.00')).toBeInTheDocument();

        expect(screen.getByText('TSLA')).toBeInTheDocument();
        expect(screen.getByText('5주')).toBeInTheDocument();
        expect(screen.getByText('$200.00')).toBeInTheDocument();
    });

    it('shows empty state when no positions', async () => {
        mockedApi.getPositions.mockResolvedValue([]);

        renderWithQuery(<PositionsPage />);

        await waitFor(() => {
            expect(screen.getByRole('heading', { name: '봇이 산 주식 0' })).toBeInTheDocument();
        });
        expect(screen.getByText('없습니다.')).toBeInTheDocument();
    });

    it('shows error message on failure', async () => {
        mockedApi.getPositions.mockRejectedValue(new Error('Server down'));

        renderWithQuery(<PositionsPage />);

        await waitFor(() => {
            expect(screen.getByRole('alert')).toBeInTheDocument();
        });

        expect(screen.getByText('오류: Server down')).toBeInTheDocument();
    });

    // --- P&L display tests ---

    it('displays positive P&L for profitable long position', async () => {
        mockedApi.getPositions.mockResolvedValue([
            {
                id: 1,
                symbol: 'AAPL',
                side: 'long',
                quantity: 10,
                avgPrice: '150.00',
                currentPrice: '165.00',
                openedAt: '2026-05-20T10:00:00Z',
                status: 'open',
            },
        ]);

        renderWithQuery(<PositionsPage />);

        await waitFor(() => {
            expect(screen.getByText('+10.00%')).toBeInTheDocument();
        });
    });

    it('displays negative P&L for losing long position', async () => {
        mockedApi.getPositions.mockResolvedValue([
            {
                id: 1,
                symbol: 'AAPL',
                side: 'long',
                quantity: 10,
                avgPrice: '150.00',
                currentPrice: '135.00',
                openedAt: '2026-05-20T10:00:00Z',
                status: 'open',
            },
        ]);

        renderWithQuery(<PositionsPage />);

        await waitFor(() => {
            expect(screen.getByText('-10.00%')).toBeInTheDocument();
        });
    });

    it('displays positive P&L for profitable short position (price went down)', async () => {
        mockedApi.getPositions.mockResolvedValue([
            {
                id: 2,
                symbol: 'TSLA',
                side: 'short',
                quantity: 5,
                avgPrice: '200.00',
                currentPrice: '180.00',
                openedAt: '2026-05-21T14:00:00Z',
                status: 'open',
            },
        ]);

        renderWithQuery(<PositionsPage />);

        await waitFor(() => {
            expect(screen.getByText('+10.00%')).toBeInTheDocument();
        });
    });

    it('displays dash when currentPrice is not available', async () => {
        mockedApi.getPositions.mockResolvedValue([
            {
                id: 1,
                symbol: 'AAPL',
                side: 'long',
                quantity: 10,
                avgPrice: '150.00',
                openedAt: '2026-05-20T10:00:00Z',
                status: 'open',
            },
        ]);

        renderWithQuery(<PositionsPage />);

        await waitFor(() => {
            // 평가손익과 현재가.
            expect(screen.getAllByText('-')).toHaveLength(2);
        });
    });

    // --- Current price display ---

    it('shows current price when available', async () => {
        mockedApi.getPositions.mockResolvedValue([mockPositions[0]]);

        renderWithQuery(<PositionsPage />);

        await waitFor(() => {
            expect(screen.getByText('$165.00')).toBeInTheDocument();
        });
    });

    // --- Close position button ---

    it('shows a close position button for each position', async () => {
        mockedApi.getPositions.mockResolvedValue(mockPositions);

        renderWithQuery(<PositionsPage />);

        await waitFor(() => {
            expect(screen.getByLabelText('AAPL 포지션 청산')).toBeInTheDocument();
        });

        expect(screen.getByLabelText('TSLA 포지션 청산')).toBeInTheDocument();
    });

    it('calls closePosition API when close button is clicked then confirmed', async () => {
        const user = userEvent.setup();
        mockedApi.getPositions.mockResolvedValue(mockPositions);
        mockedApi.closePosition.mockResolvedValue({});

        renderWithQuery(<PositionsPage />);

        await waitFor(() => {
            expect(screen.getByLabelText('AAPL 포지션 청산')).toBeInTheDocument();
        });

        // First tap: shows inline confirm
        await user.click(screen.getByLabelText('AAPL 포지션 청산'));

        // Confirm dialog appears; closePosition NOT yet called
        // 무엇을 얼마나 파는지. 봇의 것만이다.
        expect(
            screen.getByText('AAPL 봇 10주를 시장가로 매도합니다 (약 $1,650.00)'),
        ).toBeInTheDocument();
        expect(mockedApi.closePosition).not.toHaveBeenCalled();

        // Second tap: confirm button (aria-label == 'AAPL 포지션 청산' on the confirm btn)
        await user.click(screen.getByLabelText('AAPL 포지션 청산'));

        expect(mockedApi.closePosition).toHaveBeenCalledWith(1);
        expect(await screen.findByText('AAPL 포지션을 청산했습니다')).toBeInTheDocument();
    });

    it('주문은 나갔는데 아직 체결 전이면 그렇게 말한다. 그 줄은 남는다', async () => {
        const user = userEvent.setup();
        mockedApi.getPositions
            .mockResolvedValueOnce(mockPositions)
            .mockReturnValue(new Promise(() => {}));
        mockedApi.closePosition.mockResolvedValue({
            accepted: true,
            message: '지금까지 2주 체결됐습니다.',
        });
        renderWithQuery(<PositionsPage />);
        await user.click(await screen.findByLabelText('TSLA 포지션 청산'));
        await user.click(screen.getByLabelText('TSLA 포지션 청산'));
        expect(
            await screen.findByText('TSLA 매도 주문을 냈습니다. 지금까지 2주 체결됐습니다.'),
        ).toBeInTheDocument();
        // 아직 봇의 주식이다.
        await waitFor(() => expect(screen.getByLabelText('TSLA 포지션 청산')).toBeEnabled());
    });

    it('봇이 언제 파는지 적는다. 규칙을 모르면 비운다', async () => {
        mockedApi.getPositions.mockResolvedValue([
            {
                ...mockPositions[0],
                targetPrice: '168.20',
                stopPrice: '121.00',
                exitRule: 'mr',
                maxHoldDays: 10,
                holdDays: 3,
            },
            { ...mockPositions[1], symbol: 'SPY', exitRule: 'index', maxHoldDays: 5, holdDays: 1 },
            { ...mockPositions[1], id: 3, symbol: 'AMD' },
        ] as never);
        renderWithQuery(<PositionsPage />);
        const rules = (await screen.findAllByText('손절')).map(
            (term) => term.closest('dl')!.textContent,
        );
        expect(rules).toEqual([
            '마감 때 매도$168.20 넘으면손절$121.00보유 기한3 / 10거래일',
            '손절없음보유 기한1 / 5거래일',
        ]);
    });

    it('worst: 자동매매가 꺼져 있으면 봇의 손절도 멈춘다. 살아 있는 것처럼 적지 않는다', async () => {
        mockedApi.getStatus.mockResolvedValue({ tradingEnabled: false } as never);
        mockedApi.getPositions.mockResolvedValue([
            { ...mockPositions[0], stopPrice: '121.00', exitRule: 'mr', maxHoldDays: 10 },
        ] as never);
        renderWithQuery(<PositionsPage />);
        expect(
            await screen.findByText('자동매매가 꺼져 있어 손절도 매도도 하지 않습니다.'),
        ).toBeInTheDocument();
        expect(screen.queryByText('손절')).not.toBeInTheDocument();
        expect(screen.queryByText('$121.00')).not.toBeInTheDocument();
    });

    it('cancel button dismisses the confirm dialog without calling closePosition', async () => {
        const user = userEvent.setup();
        mockedApi.getPositions.mockResolvedValue(mockPositions);
        mockedApi.closePosition.mockResolvedValue({});

        renderWithQuery(<PositionsPage />);

        await waitFor(() => {
            expect(screen.getByLabelText('AAPL 포지션 청산')).toBeInTheDocument();
        });

        // Show confirm
        await user.click(screen.getByLabelText('AAPL 포지션 청산'));
        expect(screen.getByText(/시장가로 매도합니다/)).toBeInTheDocument();

        // Cancel
        await user.click(screen.getByRole('button', { name: '취소' }));

        // Confirm dialog gone; closePosition never called
        expect(screen.queryByText(/시장가로 매도합니다/)).not.toBeInTheDocument();
        expect(mockedApi.closePosition).not.toHaveBeenCalled();
        // The original 청산 button is back
        expect(screen.getByLabelText('AAPL 포지션 청산')).toBeInTheDocument();
    });

    const close = async (symbol: string) => {
        const user = userEvent.setup();
        await user.click(await screen.findByLabelText(`${symbol} 포지션 청산`));
        await user.click(screen.getByLabelText(`${symbol} 포지션 청산`));
    };

    it('worst: 답이 올 때까지 "청산 중"이라고 적는다. 미리 지우면 실패했을 때 되살아난다. 다른 줄은 누를 수 있다', async () => {
        mockedApi.getPositions.mockResolvedValue(mockPositions);
        mockedApi.closePosition.mockReturnValue(new Promise(() => {}));
        renderWithQuery(<PositionsPage />);
        await close('AAPL');
        const button = screen.getByLabelText('AAPL 포지션 청산');
        await waitFor(() => expect(button).toHaveTextContent('청산 중…'));
        expect(button).toBeDisabled();
        await close('TSLA');
        await waitFor(() => expect(screen.getAllByText('청산 중…')).toHaveLength(2));
        expect(mockedApi.closePosition.mock.calls).toEqual([[1], [2]]);
    });

    it('worst: 청산했으면 목록을 다시 읽기를 기다리지 않고 바로 지운다. 계좌도 다시 읽는다', async () => {
        mockedApi.getPositions
            .mockResolvedValueOnce(mockPositions)
            .mockReturnValue(new Promise(() => {}));
        mockedApi.closePosition.mockResolvedValue({});
        renderWithQuery(<PositionsPage />);
        await close('AAPL');
        expect(await screen.findByText('AAPL 포지션을 청산했습니다')).toBeInTheDocument();
        await waitFor(() =>
            expect(screen.queryByLabelText('AAPL 포지션 청산')).not.toBeInTheDocument(),
        );
        expect(screen.getByLabelText('TSLA 포지션 청산')).toBeEnabled();
        expect(mockedApi.getAccounts).toHaveBeenCalledTimes(2);
    });

    it('restores the position and shows an error when close fails', async () => {
        const user = userEvent.setup();
        mockedApi.getPositions.mockResolvedValue(mockPositions);
        mockedApi.closePosition.mockRejectedValue(new Error('boom'));

        renderWithQuery(<PositionsPage />);

        await waitFor(() => {
            expect(screen.getByLabelText('AAPL 포지션 청산')).toBeInTheDocument();
        });

        // Two-step: click 청산, then confirm
        await user.click(screen.getByLabelText('AAPL 포지션 청산'));
        await user.click(screen.getByLabelText('AAPL 포지션 청산'));

        await waitFor(() => {
            expect(screen.getByText(/^AAPL: 청산하지 못했습니다: /)).toBeInTheDocument();
        });
        // Rolled back: the position is visible again.
        expect(screen.getByLabelText('AAPL 포지션 청산')).toBeInTheDocument();
    });

    it('worst: 겹쳐 청산한 것 가운데 앞의 것이 실패했으면, 뒤의 성공이 그 말을 덮지 않는다', async () => {
        const user = userEvent.setup();
        mockedApi.getPositions.mockResolvedValue(mockPositions);
        let refuse!: (err: Error) => void;
        let accept!: (value: object) => void;
        mockedApi.closePosition
            .mockReturnValueOnce(new Promise((_, no) => (refuse = no)))
            .mockReturnValueOnce(new Promise((ok) => (accept = ok as never)));
        renderWithQuery(<PositionsPage />);
        for (const symbol of ['AAPL', 'TSLA']) {
            await user.click(await screen.findByLabelText(`${symbol} 포지션 청산`));
            await user.click(screen.getByLabelText(`${symbol} 포지션 청산`));
        }
        await act(async () => refuse(new ApiError(409, '{"error":"진행 중인 매도가 있습니다"}')));
        const failed = /^AAPL: 청산하지 못했습니다: 진행 중인 매도가 있습니다/;
        expect(screen.getByText(failed)).toBeInTheDocument();
        await act(async () => accept({}));
        expect(screen.getByText(failed)).toBeInTheDocument();
        expect(screen.queryByText('TSLA 포지션을 청산했습니다')).not.toBeInTheDocument();
    });

    it('worst: 주문이 나갔는지 모르면 청산하지 못했다고 하지 않는다. 다시 누르면 두 번 판다', async () => {
        const user = userEvent.setup();
        mockedApi.getPositions.mockResolvedValue(mockPositions);
        const unknown =
            '주문이 나갔는지 확인하지 못했습니다. 증권사 앱에서 확인한 뒤 다시 시도하세요';
        const close = async (error: Error) => {
            mockedApi.closePosition.mockRejectedValueOnce(error);
            await user.click(await screen.findByLabelText('AAPL 포지션 청산'));
            await user.click(screen.getByLabelText('AAPL 포지션 청산'));
        };
        renderWithQuery(<PositionsPage />);
        await close(new ApiError(502, JSON.stringify({ error: unknown })));
        expect(await screen.findByText(`AAPL: ${unknown}`)).toBeInTheDocument();
        await close(new TypeError('Failed to fetch'));
        expect(
            await screen.findByText(
                'AAPL: 답을 받지 못했습니다. 주문이 나갔을 수 있으니 증권사 앱에서 확인하세요.',
            ),
        ).toBeInTheDocument();
        expect(screen.queryByText(/청산하지 못했습니다/)).not.toBeInTheDocument();
    });

    // --- timeAgo display ---

    it('shows time ago for recently opened positions', async () => {
        mockedApi.getPositions.mockResolvedValue([
            {
                id: 1,
                symbol: 'NVDA',
                side: 'long',
                quantity: 3,
                avgPrice: '900.00',
                currentPrice: '910.00',
                openedAt: new Date(Date.now() - 30 * 60_000).toISOString(),
                status: 'open',
            },
        ]);

        renderWithQuery(<PositionsPage />);

        await waitFor(() => {
            expect(screen.getByText('30분 전')).toBeInTheDocument();
        });
    });

    describe('직접 산 주식', () => {
        const held = (
            symbol: string,
            manual: number,
            botQuantity = 0,
            manualAvgPrice: number | null = 100,
        ): AccountHolding => ({
            symbol,
            quantity: manual + botQuantity,
            avgPrice: 100,
            currentPrice: 110,
            botQuantity,
            manualQuantity: Math.floor(manual),
            manualAvgPrice,
        });
        const account = (broker: string, holdings: AccountHolding[] | null) => ({
            broker,
            cash: 0,
            holdings,
            error: holdings ? null : '조회 실패',
        });

        it('모든 계좌의 종목을 봇과 나눠 보여준다. 섞인 종목은 봇 몫을 뺀다', async () => {
            mockedApi.getPositions.mockResolvedValue([{ ...mockPositions[0]!, broker: 'meritz' }]);
            mockedApi.getAccounts.mockResolvedValue([
                account('toss', [held('IBM', 3), held('LAES', 40)]),
                account('meritz', [held('AAPL', 5, 10, 50), held('MSFT', 0, 7)]),
            ]);
            renderWithQuery(<PositionsPage />);
            expect(
                await screen.findByRole('heading', { name: '직접 산 주식 3' }),
            ).toBeInTheDocument();
            expect(screen.getByRole('button', { name: /^LAES/ })).toHaveTextContent('40주');
            // 평단과 손익도 내 몫의 것이다. 증권사 평단($100)은 봇의 것이 섞여 있다.
            const mixed = screen.getByRole('button', { name: /^AAPL 5주/ });
            expect(mixed).toHaveTextContent('5주, 평단 $50.00');
            expect(mixed).toHaveTextContent('+$300.00 (+120.00%)');
        });

        it('내 몫의 평단을 셀 수 없으면 손익을 지어내지 않는다. 합계에도 넣지 않는다', async () => {
            mockedApi.getPositions.mockResolvedValue([]);
            mockedApi.getAccounts.mockResolvedValue([
                account('toss', [held('IBM', 3), held('AAPL', 5, 10, null)]),
            ]);
            renderWithQuery(<PositionsPage />);
            const row = await screen.findByRole('button', { name: /^AAPL 5주/ });
            expect(row).not.toHaveTextContent('평단');
            expect(row).not.toHaveTextContent('%');
            expect(screen.getByTestId('total-pnl')).toHaveTextContent('+$30.00 (+10.00%)');
        });

        it('소수 주도 빠뜨리지 않는다. 1주가 안 되는 것도 내 것이다', async () => {
            mockedApi.getPositions.mockResolvedValue([]);
            mockedApi.getAccounts.mockResolvedValue([
                account('toss', [held('IBM', 3.6), held('LAES', 0.7)]),
            ]);
            renderWithQuery(<PositionsPage />);
            expect(await screen.findByRole('button', { name: /^IBM 3\.6주/ })).toBeInTheDocument();
            expect(screen.getByRole('button', { name: /^LAES 0\.7주/ })).toBeInTheDocument();
        });

        it('결과를 확인하는 중인 봇 매수는 봇 쪽에 적는다. 어느 쪽에도 없으면 사라진 것처럼 보인다', async () => {
            mockedApi.getPositions.mockResolvedValue([
                { ...mockPositions[0]!, broker: 'meritz', quantity: 10 },
            ]);
            mockedApi.getAccounts.mockResolvedValue([
                account('meritz', [
                    { ...held('AAPL', 5, 14, null), botUnbooked: 4 },
                    { ...held('MSFT', 0, 7, null), botUnbooked: 7 },
                    { ...held('KO', 0, 2, null), botUnbooked: 0 },
                ]),
            ]);
            renderWithQuery(<PositionsPage />);
            const waiting = await screen.findAllByText('봇 매수의 결과를 확인하는 중입니다.');
            expect(waiting.map((w) => w.parentElement!.textContent)).toEqual([
                'AAPL 메리츠 4주봇 매수의 결과를 확인하는 중입니다.',
                'MSFT 메리츠 7주봇 매수의 결과를 확인하는 중입니다.',
            ]);
            expect(screen.getByRole('heading', { name: '직접 산 주식 1' })).toBeInTheDocument();
        });

        it('걸어 둔 손절과 익절을 그 계좌의 종목에만 적는다', async () => {
            mockedApi.getPositions.mockResolvedValue([]);
            mockedApi.getAccounts.mockResolvedValue([
                account('toss', [held('IBM', 3)]),
                account('meritz', [held('IBM', 4)]),
            ]);
            mockedApi.getConditions.mockResolvedValue([
                {
                    id: 1,
                    broker: 'meritz',
                    symbol: 'IBM',
                    side: 'sell',
                    quantity: 4,
                    condition: 'price_lte',
                    triggerPrice: '90',
                    status: 'active',
                    createdAt: '2026-12-22T00:00:00Z',
                },
            ] as never);
            renderWithQuery(<PositionsPage />);
            await waitFor(() =>
                expect(screen.getAllByRole('button', { name: /^IBM/ })[1]).toHaveTextContent(
                    '손절 $90.00',
                ),
            );
            expect(screen.getAllByRole('button', { name: /^IBM/ })[0]).toHaveTextContent(
                '손절 없음',
            );
        });

        it('줄을 누르면 그 계좌의 그 종목을 연다. 봇의 종목도 같다', async () => {
            mockedApi.getPositions.mockResolvedValue([{ ...mockPositions[0]!, broker: 'meritz' }]);
            mockedApi.getAccounts.mockResolvedValue([account('toss', [held('IBM', 3)])]);
            const user = userEvent.setup();
            const { unmount } = renderWithQuery(<PositionsPage />);
            await user.click(await screen.findByRole('button', { name: /^IBM/ }));
            expect(screen.getByTestId('url')).toHaveTextContent('/trade?symbol=IBM&account=toss');
            unmount();
            renderWithQuery(<PositionsPage />);
            await user.click(await screen.findByRole('button', { name: /^AAPL 메리츠/ }));
            expect(screen.getByTestId('url')).toHaveTextContent(
                '/trade?symbol=AAPL&account=meritz',
            );
        });

        it('worst: 한 계좌의 보유를 못 읽었으면 없다고도, 몇 종목이라고도 하지 않는다', async () => {
            mockedApi.getPositions.mockResolvedValue([]);
            mockedApi.getAccounts.mockResolvedValue([account('toss', []), account('meritz', null)]);
            renderWithQuery(<PositionsPage />);
            expect(await screen.findByText('토스: 없습니다.')).toBeInTheDocument();
            expect(screen.getByText('메리츠 보유 종목을 불러오지 못했습니다.')).toBeInTheDocument();
            expect(screen.getByRole('heading', { name: '직접 산 주식' })).toBeInTheDocument();
        });

        it('봇의 목록을 못 읽어도 직접 산 주식은 보인다. 계좌를 못 읽었으면 그렇게 적는다', async () => {
            mockedApi.getPositions.mockRejectedValue(new Error('Server down'));
            mockedApi.getAccounts.mockResolvedValue([account('toss', [held('IBM', 3)])]);
            const { unmount } = renderWithQuery(<PositionsPage />);
            expect(await screen.findByText('오류: Server down')).toBeInTheDocument();
            expect(await screen.findByRole('button', { name: /^IBM/ })).toBeInTheDocument();
            unmount();
            mockedApi.getPositions.mockResolvedValue([]);
            mockedApi.getAccounts.mockRejectedValue(new Error('down'));
            renderWithQuery(<PositionsPage />);
            expect(await screen.findByText('계좌를 불러오지 못했습니다.')).toBeInTheDocument();
        });
    });
});
