import { render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, vi, describe, it, expect, beforeEach } from 'vitest';
import { PendingPage } from '../Pending';
import { api, ApiError } from '@/lib/api';
import { humanUser } from '@/test-utils/human-user';

vi.mock('@/lib/api', async (orig) => ({
    ...(await orig<typeof import('@/lib/api')>()),
    api: {
        getPending: vi.fn(),
        approveOrder: vi.fn(),
        rejectOrder: vi.fn(),
    },
}));

const mockedApi = vi.mocked(api);

function renderWithQuery(component: React.ReactElement) {
    const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
    });
    return render(<QueryClientProvider client={queryClient}>{component}</QueryClientProvider>);
}

const mockOrders = [
    {
        id: 1,
        symbol: 'AAPL',
        side: 'buy',
        quantity: 10,
        priceLimit: '150.00',
        analysisSummary: 'Strong bullish signal',
        signalScore: '0.85',
        createdAt: '2026-05-24T10:00:00Z',
        expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
        status: 'pending',
    },
    {
        id: 2,
        symbol: 'TSLA',
        side: 'sell',
        quantity: 5,
        priceLimit: null,
        analysisSummary: null,
        signalScore: '0.72',
        createdAt: '2026-05-24T11:00:00Z',
        expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
        status: 'pending',
    },
];

describe('PendingPage', () => {
    afterEach(() => vi.useRealTimers());
    beforeEach(() => {
        vi.clearAllMocks();
    });

    /** 승인하면 바로 시장가로 나간다. 두 번 눌러야 한다. */
    const approve = async (symbol: string) => {
        const user = humanUser();
        await user.click(screen.getByLabelText(`${symbol} 승인`));
        await user.click(screen.getByLabelText(`${symbol} 승인`));
    };

    it('shows loading skeleton initially', () => {
        mockedApi.getPending.mockReturnValue(new Promise(() => {}));
        renderWithQuery(<PendingPage />);
        expect(screen.getByLabelText('로딩 중')).toBeInTheDocument();
    });

    it('displays pending orders with approve/reject buttons', async () => {
        mockedApi.getPending.mockResolvedValue(mockOrders);

        renderWithQuery(<PendingPage />);

        await waitFor(() => {
            expect(screen.getByText('승인 대기')).toBeInTheDocument();
        });

        expect(screen.getByText('AAPL')).toBeInTheDocument();
        expect(screen.getByText('매수')).toBeInTheDocument();
        expect(screen.getByText('10')).toBeInTheDocument();
        expect(screen.getByText('0.85')).toBeInTheDocument();
        expect(screen.getByText('$150.00')).toBeInTheDocument();
        expect(screen.getByText('Strong bullish signal')).toBeInTheDocument();

        expect(screen.getByText('TSLA')).toBeInTheDocument();
        expect(screen.getByText('매도')).toBeInTheDocument();
        expect(screen.getByText('5')).toBeInTheDocument();

        // 무엇을 승인하는지, 파는 승인인지 버튼에서 보인다. 신호 때 가격이 있으면 금액도 적는다.
        expect(screen.getByText('매수 승인')).toHaveClass('bg-green-600');
        expect(screen.getByText('매도 승인')).toHaveClass('bg-red-600');
        expect(screen.getByText('$1,500.00')).toBeInTheDocument();
        expect(screen.getAllByText('거부')).toHaveLength(2);
    });

    it('calls approve API when approve button is clicked', async () => {
        const user = humanUser();
        mockedApi.getPending.mockResolvedValue(mockOrders);
        mockedApi.approveOrder.mockResolvedValue({});

        renderWithQuery(<PendingPage />);

        await waitFor(() => {
            expect(screen.getByText('AAPL')).toBeInTheDocument();
        });

        await user.click(screen.getByLabelText('AAPL 승인'));
        expect(screen.getByLabelText('AAPL 승인')).toHaveTextContent('한 번 더 누르면 매수');
        expect(mockedApi.approveOrder).not.toHaveBeenCalled();
        await user.click(screen.getByLabelText('AAPL 승인'));

        expect(mockedApi.approveOrder).toHaveBeenCalledWith(1);
    });

    it('calls reject API when reject button is clicked', async () => {
        const user = humanUser();
        mockedApi.getPending.mockResolvedValue(mockOrders);
        mockedApi.rejectOrder.mockResolvedValue(undefined);

        renderWithQuery(<PendingPage />);

        await waitFor(() => {
            expect(screen.getByText('AAPL')).toBeInTheDocument();
        });

        await user.click(screen.getByLabelText('AAPL 거부'));

        expect(mockedApi.rejectOrder).toHaveBeenCalledWith(1);
    });

    it('shows empty state when no pending orders', async () => {
        mockedApi.getPending.mockResolvedValue([]);

        renderWithQuery(<PendingPage />);

        await waitFor(() => {
            expect(screen.getByText('승인 대기 중인 주문이 없습니다')).toBeInTheDocument();
        });
    });

    it('shows error message on failure', async () => {
        mockedApi.getPending.mockRejectedValue(new Error('Connection refused'));

        renderWithQuery(<PendingPage />);

        await waitFor(() => {
            expect(screen.getByRole('alert')).toBeInTheDocument();
        });

        expect(screen.getByText('오류: Connection refused')).toBeInTheDocument();
    });

    it('worst: 답이 올 때까지 누른 줄에만 "처리 중"이라고 적는다. 그 줄은 사라지지 않고, 다른 줄은 잠시 누를 수 없다', async () => {
        mockedApi.getPending.mockResolvedValue(mockOrders);
        mockedApi.approveOrder.mockReturnValue(new Promise(() => {}));
        renderWithQuery(<PendingPage />);
        await screen.findByText('AAPL');
        await approve('AAPL');
        await waitFor(() =>
            expect(screen.getByLabelText('AAPL 승인')).toHaveTextContent('처리 중…'),
        );
        expect(screen.getByLabelText('AAPL 거부')).toHaveTextContent('거부');
        for (const name of ['TSLA 승인', 'TSLA 거부']) {
            expect(screen.getByLabelText(name)).toBeDisabled();
            expect(screen.getByLabelText(name)).not.toHaveTextContent('처리 중');
        }
    });

    it('승인했으면 목록을 다시 읽기를 기다리지 않고 바로 지운다', async () => {
        mockedApi.getPending
            .mockResolvedValueOnce(mockOrders)
            .mockReturnValue(new Promise(() => {}));
        mockedApi.approveOrder.mockResolvedValue({});
        renderWithQuery(<PendingPage />);
        await screen.findByText('AAPL');
        await approve('AAPL');
        await waitFor(() => expect(screen.queryByText('AAPL')).not.toBeInTheDocument());
        expect(screen.getByText('체결됐습니다')).toBeInTheDocument();
        expect(screen.getByLabelText('TSLA 승인')).toBeEnabled();
    });

    // --- 결과가 나온 뒤의 목록 ---

    it('승인한 것은 목록에서 사라진다', async () => {
        // First call returns both, subsequent refetch after mutation returns only TSLA
        mockedApi.getPending.mockResolvedValueOnce(mockOrders).mockResolvedValue([mockOrders[1]]);
        mockedApi.approveOrder.mockResolvedValue({});

        renderWithQuery(<PendingPage />);

        await waitFor(() => {
            expect(screen.getByText('AAPL')).toBeInTheDocument();
        });

        await approve('AAPL');

        await waitFor(() => {
            expect(screen.queryByText('AAPL')).not.toBeInTheDocument();
        });

        expect(screen.getByText('TSLA')).toBeInTheDocument();
    });

    it('거부한 것은 목록에서 사라진다', async () => {
        const user = humanUser();
        // First call returns both, subsequent refetch after mutation returns only AAPL
        mockedApi.getPending.mockResolvedValueOnce(mockOrders).mockResolvedValue([mockOrders[0]]);
        mockedApi.rejectOrder.mockResolvedValue(undefined);

        renderWithQuery(<PendingPage />);

        await waitFor(() => {
            expect(screen.getByText('TSLA')).toBeInTheDocument();
        });

        await user.click(screen.getByLabelText('TSLA 거부'));

        await waitFor(() => {
            expect(screen.queryByText('TSLA')).not.toBeInTheDocument();
        });

        expect(screen.getByText('AAPL')).toBeInTheDocument();
    });

    // --- Feedback message tests ---

    it('shows success feedback after approve', async () => {
        mockedApi.getPending.mockResolvedValue(mockOrders);
        mockedApi.approveOrder.mockResolvedValue({});

        renderWithQuery(<PendingPage />);

        await waitFor(() => {
            expect(screen.getByText('AAPL')).toBeInTheDocument();
        });

        await approve('AAPL');

        await waitFor(() => {
            expect(screen.getByText('체결됐습니다')).toBeInTheDocument();
        });
    });

    it('worst: 접수만 됐으면 서버가 준 사정을 그대로 말한다. 마지막 하나였어도 결과는 남는다', async () => {
        mockedApi.getPending.mockResolvedValueOnce([mockOrders[0]]).mockResolvedValue([]);
        mockedApi.approveOrder.mockResolvedValue({
            accepted: true,
            message: '체결이 예상과 달라 수동 확인이 필요합니다.',
        });
        renderWithQuery(<PendingPage />);
        await screen.findByText('AAPL');
        await approve('AAPL');
        expect(await screen.findByText('승인 대기 중인 주문이 없습니다')).toBeInTheDocument();
        expect(
            screen.getByText('주문을 냈습니다. 체결이 예상과 달라 수동 확인이 필요합니다.'),
        ).toBeInTheDocument();
    });

    it('shows success feedback after reject', async () => {
        const user = humanUser();
        mockedApi.getPending.mockResolvedValue(mockOrders);
        mockedApi.rejectOrder.mockResolvedValue(undefined);

        renderWithQuery(<PendingPage />);

        await waitFor(() => {
            expect(screen.getByText('TSLA')).toBeInTheDocument();
        });

        await user.click(screen.getByLabelText('TSLA 거부'));

        await waitFor(() => {
            expect(screen.getByText('거부했습니다')).toBeInTheDocument();
        });
    });

    it('shows error feedback and restores order on approve failure', async () => {
        mockedApi.getPending.mockResolvedValue(mockOrders);
        mockedApi.approveOrder.mockRejectedValue(
            new ApiError(410, JSON.stringify({ error: 'Order has expired' })),
        );

        renderWithQuery(<PendingPage />);

        await waitFor(() => {
            expect(screen.getByText('AAPL')).toBeInTheDocument();
        });

        await approve('AAPL');

        await waitFor(() => {
            // 서버의 영문 사유도 말로 바꾼다.
            expect(
                screen.getByText('승인하지 못했습니다: 승인할 수 있는 시간이 지났습니다'),
            ).toBeInTheDocument();
        });

        // Order should be restored after rollback
        expect(screen.getByText('AAPL')).toBeInTheDocument();
    });

    it('worst: 체결은 됐는데 장부에 못 적은 승인을 "승인하지 못했다"고 하지 않는다', async () => {
        const booked =
            '주문은 체결됐지만 장부에 적지 못했습니다. 다시 승인하지 마세요. 증권사에 물어 장부에 자동으로 반영됩니다.';
        mockedApi.getPending.mockResolvedValue(mockOrders);
        mockedApi.approveOrder.mockRejectedValue(
            new ApiError(500, JSON.stringify({ error: booked })),
        );
        renderWithQuery(<PendingPage />);
        await screen.findByText('AAPL');
        await approve('AAPL');
        expect(await screen.findByText(booked)).toBeInTheDocument();
        expect(screen.queryByText(/승인하지 못했습니다/)).not.toBeInTheDocument();
    });

    it('shows error feedback and restores order on reject failure', async () => {
        const user = humanUser();
        mockedApi.getPending.mockResolvedValue(mockOrders);
        mockedApi.rejectOrder.mockRejectedValue(new Error('Server error'));

        renderWithQuery(<PendingPage />);

        await waitFor(() => {
            expect(screen.getByText('TSLA')).toBeInTheDocument();
        });

        await user.click(screen.getByLabelText('TSLA 거부'));

        await waitFor(() => {
            expect(screen.getByText('거부하지 못했습니다: Server error')).toBeInTheDocument();
        });

        // Order should be restored after rollback
        expect(screen.getByText('TSLA')).toBeInTheDocument();
    });

    // --- Expiry display ---

    it('shows time remaining for pending orders', async () => {
        mockedApi.getPending.mockResolvedValue([
            {
                ...mockOrders[0],
                expiresAt: new Date(Date.now() + 90 * 60_000).toISOString(),
            },
        ]);

        renderWithQuery(<PendingPage />);

        await waitFor(() => {
            // 90 minutes = 1 hour 30 minutes
            expect(screen.getByText(/1시간.*분 남음/)).toBeInTheDocument();
        });
    });

    it('shows "만료됨" for expired orders', async () => {
        mockedApi.getPending.mockResolvedValue([
            {
                ...mockOrders[0],
                expiresAt: new Date(Date.now() - 5 * 60_000).toISOString(),
            },
        ]);

        renderWithQuery(<PendingPage />);

        await waitFor(() => {
            expect(screen.getAllByText('만료됨').length).toBeGreaterThanOrEqual(1);
        });
    });

    it('disables approve/reject buttons for expired orders', async () => {
        mockedApi.getPending.mockResolvedValue([
            {
                ...mockOrders[0],
                expiresAt: new Date(Date.now() - 5 * 60_000).toISOString(),
            },
        ]);

        renderWithQuery(<PendingPage />);

        await waitFor(() => {
            expect(screen.getByLabelText('AAPL 승인')).toBeDisabled();
        });
        expect(screen.getByLabelText('AAPL 거부')).toBeDisabled();
    });

    it('shows "만료됨" text on approve button for expired orders', async () => {
        mockedApi.getPending.mockResolvedValue([
            {
                ...mockOrders[0],
                expiresAt: new Date(Date.now() - 5 * 60_000).toISOString(),
            },
        ]);

        renderWithQuery(<PendingPage />);

        await waitFor(() => {
            const approveBtn = screen.getByLabelText('AAPL 승인');
            expect(approveBtn).toHaveTextContent('만료됨');
        });
    });

    // --- Accessibility ---

    it('has aria-labels on approve and reject buttons', async () => {
        mockedApi.getPending.mockResolvedValue(mockOrders);

        renderWithQuery(<PendingPage />);

        await waitFor(() => {
            expect(screen.getByLabelText('AAPL 승인')).toBeInTheDocument();
        });

        expect(screen.getByLabelText('AAPL 거부')).toBeInTheDocument();
        expect(screen.getByLabelText('TSLA 승인')).toBeInTheDocument();
        expect(screen.getByLabelText('TSLA 거부')).toBeInTheDocument();
    });
});
