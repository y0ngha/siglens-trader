import { MemoryRouter } from 'react-router';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { vi, describe, it, expect, beforeEach } from 'vitest';
import { TradePage } from '../Trade';
import { api, ApiError, type Account, type ManualOrder } from '@/lib/api';

vi.mock('@/lib/api', async (orig) => {
    const real = await orig<typeof import('@/lib/api')>();
    return {
        ...real,
        api: {
            getAccounts: vi.fn(),
            getManualOrders: vi.fn(),
            getQuote: vi.fn(),
            placeOrder: vi.fn(),
            searchTickers: vi.fn(),
        },
    };
});
// 차트·분석 패널은 자기 테스트(SymbolInsight.test.tsx)가 본다 — 여기서는 종목과 실시간 가격이 넘어가는지만.
vi.mock('@/components/SymbolInsight', () => ({
    SymbolChart: (p: { symbol: string; livePrice: number | null; avgPrice: number | null }) => (
        <div data-testid="chart">
            {p.symbol}:{String(p.livePrice)}:평단 {String(p.avgPrice)}
        </div>
    ),
    SymbolAnalysis: ({ symbol }: { symbol: string }) => <div data-testid="analysis">{symbol}</div>,
}));
const mockedApi = vi.mocked(api);

const accounts: Account[] = [
    {
        broker: 'toss',
        cash: 1000,
        error: null,
        holdings: [
            {
                symbol: 'AAPL',
                quantity: 13,
                avgPrice: 100,
                currentPrice: 110,
                botQuantity: 10,
                manualQuantity: 3,
            },
        ],
    },
    { broker: 'paper', cash: 5000, error: null, holdings: [] },
];
const filled = (over: Partial<ManualOrder> = {}): ManualOrder => ({
    id: 1,
    broker: 'toss',
    symbol: 'NVDA',
    side: 'buy',
    quantity: 2,
    status: 'filled',
    filledQuantity: 2,
    filledPrice: '200',
    rejectReason: null,
    createdAt: '2026-12-22T15:00:00Z',
    ...over,
});

function renderPage(path = '/trade') {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return render(
        <QueryClientProvider client={client}>
            <MemoryRouter initialEntries={[path]}>
                <TradePage />
            </MemoryRouter>
        </QueryClientProvider>,
    );
}

/** 검색해서 종목을 고른다. */
async function pickSymbol(user: ReturnType<typeof userEvent.setup>, symbol = 'NVDA') {
    await user.type(await screen.findByRole('combobox', { name: '종목 검색' }), symbol);
    await user.click(await screen.findByRole('option', { name: new RegExp(symbol) }));
}

beforeEach(() => {
    vi.resetAllMocks();
    mockedApi.getAccounts.mockResolvedValue(accounts);
    mockedApi.getManualOrders.mockResolvedValue([]);
    mockedApi.searchTickers.mockResolvedValue([
        { symbol: 'NVDA', name: 'NVIDIA Corp', exchange: 'NASDAQ' },
    ]);
    mockedApi.getQuote.mockResolvedValue({
        symbol: 'NVDA',
        price: 200,
        previousClose: 196,
        change: 4,
        changePct: 2.0408,
    });
    mockedApi.placeOrder.mockResolvedValue({ order: filled() });
});

describe('TradePage', () => {
    it('계좌마다 현금을 보여주고, 실계좌·가상 계좌를 구분해 알린다', async () => {
        const user = userEvent.setup();
        renderPage();
        expect(await screen.findByRole('radio', { name: /Toss.*\$1,000\.00/ })).toBeChecked();
        expect(screen.getByText(/실제 계좌입니다/)).toBeInTheDocument();

        await user.click(screen.getByRole('radio', { name: /가상계좌.*\$5,000\.00/ }));
        expect(screen.getByText(/가상 계좌입니다/)).toBeInTheDocument();
        expect(screen.getByText('보유 종목이 없습니다.')).toBeInTheDocument();
    });

    it('종목을 고르면 현재가와 전일 대비 변동을 보여준다', async () => {
        const user = userEvent.setup();
        renderPage();
        await pickSymbol(user);
        await waitFor(() => expect(screen.getByTestId('quote-price')).toHaveTextContent('$200.00'));
        expect(screen.getByTestId('quote-change')).toHaveTextContent('▲ +4.00 (+2.04%)');
        expect(screen.getByTestId('quote-change')).toHaveClass('text-green-400');
        expect(mockedApi.getQuote).toHaveBeenCalledWith('NVDA', expect.anything());
        // 차트에는 종목과 실시간 가격이, 분석 패널에는 종목이 넘어간다.
        // 들고 있지 않은 종목은 평단이 없다.
        expect(screen.getByTestId('chart')).toHaveTextContent('NVDA:200:평단 null');
        expect(screen.getByTestId('analysis')).toHaveTextContent('NVDA');
    });

    it('하락은 빨간색 ▼', async () => {
        mockedApi.getQuote.mockResolvedValue({
            symbol: 'NVDA',
            price: 190,
            previousClose: 200,
            change: -10,
            changePct: -5,
        });
        const user = userEvent.setup();
        renderPage();
        await pickSymbol(user);
        const change = await screen.findByTestId('quote-change');
        expect(change).toHaveTextContent('▼ -10.00 (-5.00%)');
        expect(change).toHaveClass('text-red-400');
    });

    it('매수: 수량을 고르고 두 번 눌러야 주문이 나간다 — 예상 금액과 주문 뒤 현금을 미리 보여준다', async () => {
        const user = userEvent.setup();
        renderPage();
        await pickSymbol(user);
        await waitFor(() => expect(screen.getByTestId('quote-price')).toHaveTextContent('$200.00'));

        await user.click(screen.getByRole('button', { name: '수량 늘리기' }));
        expect(screen.getByTestId('order-amount')).toHaveTextContent('$400.00');
        expect(screen.getByText(/주문 뒤 현금 \$600\.00/)).toBeInTheDocument();

        await user.click(screen.getByRole('button', { name: '매수 2주' }));
        expect(mockedApi.placeOrder).not.toHaveBeenCalled();
        await user.click(
            screen.getByRole('button', { name: /한 번 더 누르면 주문 — NVDA 2주 시장가 매수/ }),
        );

        expect(mockedApi.placeOrder).toHaveBeenCalledWith({
            broker: 'toss',
            symbol: 'NVDA',
            side: 'buy',
            quantity: 2,
        });
        expect(await screen.findByRole('status')).toHaveTextContent(
            '체결: NVDA 매수 2주 @ $200.00',
        );
    });

    it('확인 단계에서 수량을 바꾸면 확인이 풀린다 — 확인한 것과 다른 주문이 나가지 않는다', async () => {
        const user = userEvent.setup();
        renderPage();
        await pickSymbol(user);
        await waitFor(() => expect(screen.getByTestId('quote-price')).toHaveTextContent('$200.00'));
        await user.click(screen.getByRole('button', { name: '매수 1주' }));
        expect(screen.getByRole('button', { name: /한 번 더 누르면 주문/ })).toBeInTheDocument();

        await user.click(screen.getByRole('button', { name: '5주' }));
        await user.click(screen.getByRole('button', { name: '매수 5주' }));
        expect(mockedApi.placeOrder).not.toHaveBeenCalled();
    });

    it('현금으로 살 수 없는 수량은 막고, "최대"가 살 수 있는 수량을 채운다', async () => {
        const user = userEvent.setup();
        renderPage();
        await pickSymbol(user);
        await waitFor(() => expect(screen.getByTestId('quote-price')).toHaveTextContent('$200.00'));

        await user.click(screen.getByRole('button', { name: '10주' }));
        expect(screen.getByText('현금으로 살 수 있는 수량은 5주입니다.')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: '매수 10주' })).toBeDisabled();

        await user.click(screen.getByRole('button', { name: '최대 5주' }));
        expect(screen.getByRole('button', { name: '매수 5주' })).toBeEnabled();
    });

    it('수량 입력: 숫자만 받고, 지우고 다시 칠 수 있다', async () => {
        const user = userEvent.setup();
        renderPage();
        await pickSymbol(user);
        const input = await screen.findByRole('textbox', { name: '수량' });
        await user.click(screen.getByRole('button', { name: '수량 줄이기' }));
        expect(input).toHaveValue('1');
        // 지워도 1로 튀지 않는다 — 빈 칸에서는 주문 버튼이 잠긴다.
        await user.clear(input);
        expect(input).toHaveValue('');
        expect(screen.getByRole('button', { name: '수량을 입력하세요' })).toBeDisabled();
        await user.type(input, '02a5');
        expect(input).toHaveValue('25');
    });

    it('새로고침: 주소에 남은 계좌·종목으로 바로 열린다 — 이상한 종목 글자는 무시한다', async () => {
        mockedApi.getQuote.mockResolvedValue({
            symbol: 'AAPL',
            price: 110,
            previousClose: 100,
            change: 10,
            changePct: 10,
        });
        const view = renderPage('/trade?account=paper&symbol=aapl');
        await waitFor(() => expect(screen.getByTestId('quote-price')).toHaveTextContent('$110.00'));
        expect(screen.getByRole('radio', { name: /가상계좌/ })).toBeChecked();
        expect(mockedApi.getQuote).toHaveBeenCalledWith('AAPL', expect.anything());
        view.unmount();

        renderPage('/trade?symbol=%3Cscript%3E');
        await screen.findByRole('combobox', { name: '종목 검색' });
        expect(screen.queryByTestId('quote-price')).not.toBeInTheDocument();
    });

    it('보유 종목을 누르면 매도로 열리고, 봇이 운용 중인 주식은 팔 수 없다', async () => {
        mockedApi.getQuote.mockResolvedValue({
            symbol: 'AAPL',
            price: 110,
            previousClose: 110,
            change: 0,
            changePct: 0,
        });
        mockedApi.placeOrder.mockResolvedValue({
            order: filled({ symbol: 'AAPL', side: 'sell', quantity: 3, filledQuantity: 3 }),
        });
        const user = userEvent.setup();
        renderPage();
        await user.click(await screen.findByRole('button', { name: 'AAPL 선택' }));

        expect(screen.getByRole('radio', { name: '매도' })).toBeChecked();
        expect(screen.getByText('보유 13주 (봇 10주 · 수동 3주)')).toBeInTheDocument();
        await waitFor(() => expect(screen.getByTestId('quote-price')).toHaveTextContent('$110.00'));
        expect(screen.getByTestId('quote-change')).toHaveClass('text-neutral-300');
        // 고른 계좌의 평단이 차트로 넘어간다.
        expect(screen.getByTestId('chart')).toHaveTextContent('AAPL:110:평단 100');

        await user.click(screen.getByRole('button', { name: '5주' }));
        expect(screen.getByText('팔 수 있는 수량은 3주입니다 (봇 10주 제외).')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: '매도 5주' })).toBeDisabled();

        await user.click(screen.getByRole('button', { name: '최대 3주' }));
        await user.click(screen.getByRole('button', { name: '매도 3주' }));
        await user.click(screen.getByRole('button', { name: /한 번 더 누르면 주문/ }));
        expect(mockedApi.placeOrder).toHaveBeenCalledWith({
            broker: 'toss',
            symbol: 'AAPL',
            side: 'sell',
            quantity: 3,
        });
    });

    it('worst: 시세를 못 읽으면 주문 버튼이 잠긴다 — 금액을 모르는 주문을 내지 않는다', async () => {
        mockedApi.getQuote.mockResolvedValue({
            symbol: 'NVDA',
            price: null,
            previousClose: null,
            change: null,
            changePct: null,
        });
        const user = userEvent.setup();
        renderPage();
        await pickSymbol(user);
        await waitFor(() =>
            expect(screen.getByTestId('quote-price')).toHaveTextContent('시세 없음'),
        );
        expect(screen.getByTestId('order-amount')).toHaveTextContent('—');
        expect(screen.getByRole('button', { name: '매수 1주' })).toBeDisabled();
    });

    it('worst: 주문이 실패하면 서버가 준 사유를 그대로 보여준다', async () => {
        mockedApi.placeOrder.mockRejectedValue(
            new ApiError(409, JSON.stringify({ error: '지금은 미국 정규장이 아닙니다.' })),
        );
        const user = userEvent.setup();
        renderPage();
        await pickSymbol(user);
        await waitFor(() => expect(screen.getByTestId('quote-price')).toHaveTextContent('$200.00'));
        await user.click(screen.getByRole('button', { name: '매수 1주' }));
        await user.click(screen.getByRole('button', { name: /한 번 더 누르면 주문/ }));
        expect(await screen.findByRole('alert')).toHaveTextContent(
            '지금은 미국 정규장이 아닙니다.',
        );
    });

    it.each([
        [
            { status: 'rejected', rejectReason: 'insufficient-cash' },
            'alert',
            /거절.*insufficient-cash/,
        ],
        [{ status: 'canceled', rejectReason: null }, 'alert', /취소.*사유 없음/],
        [{ status: 'pending', filledQuantity: 0, filledPrice: null }, 'status', /접수.*미체결/],
    ] as const)('주문 결과 %o 를 알린다', async (over, role, text) => {
        mockedApi.placeOrder.mockResolvedValue({ order: filled(over) });
        const user = userEvent.setup();
        renderPage();
        await pickSymbol(user);
        await waitFor(() => expect(screen.getByTestId('quote-price')).toHaveTextContent('$200.00'));
        await user.click(screen.getByRole('button', { name: '매수 1주' }));
        await user.click(screen.getByRole('button', { name: /한 번 더 누르면 주문/ }));
        expect(await screen.findByRole(role)).toHaveTextContent(text);
    });

    it('최근 수동 주문을 계좌·상태와 함께 보여준다', async () => {
        mockedApi.getManualOrders.mockResolvedValue([
            filled(),
            filled({ id: 2, broker: 'paper', side: 'sell', status: 'error', filledPrice: null }),
        ]);
        renderPage();
        const list = (await screen.findByRole('heading', { name: '최근 수동 주문' }))
            .parentElement!;
        const rows = within(list).getAllByRole('listitem');
        expect(rows[0]).toHaveTextContent(/매수 NVDA 2주.*Toss.*체결.*\$200\.00/);
        expect(rows[1]).toHaveTextContent(/매도 NVDA 2주.*가상계좌.*확인 필요/);
    });

    it('worst: 계좌 조회 실패·부분 실패를 숨기지 않는다', async () => {
        mockedApi.getAccounts.mockResolvedValue([
            { broker: 'toss', cash: null, holdings: null, error: 'IP address not allowed' },
        ]);
        const first = renderPage();
        expect(await screen.findByRole('radio', { name: /현금 조회 실패/ })).toBeInTheDocument();
        expect(screen.getByRole('alert')).toHaveTextContent('IP address not allowed');
        expect(screen.getByText('보유를 불러오지 못했습니다.')).toBeInTheDocument();
        first.unmount();

        mockedApi.getAccounts.mockRejectedValue(new ApiError(500, 'boom'));
        renderPage();
        expect(await screen.findByRole('alert')).toHaveTextContent('계좌를 불러오지 못했습니다');
    });
});
