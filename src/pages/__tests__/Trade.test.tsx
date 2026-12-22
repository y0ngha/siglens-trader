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
            getConditions: vi.fn(),
            createCondition: vi.fn(),
            cancelCondition: vi.fn(),
        },
    };
});
// 차트·분석 패널은 자기 테스트(SymbolInsight.test.tsx)가 본다 — 여기서는 종목과 실시간 가격이 넘어가는지만.
vi.mock('@/components/SymbolInsight', () => ({
    SymbolChart: (p: {
        symbol: string;
        livePrice: number | null;
        avgPrice: number | null;
        timeframe: string;
        onTimeframe: (tf: string) => void;
    }) => (
        <div data-testid="chart">
            {p.symbol}:{String(p.livePrice)}:평단 {String(p.avgPrice)}
            <button type="button" onClick={() => p.onTimeframe('1Hour')}>
                시간축 {p.timeframe}
            </button>
        </div>
    ),
    SymbolAnalysis: (p: { symbol: string; timeframe: string }) => (
        <div data-testid="analysis">
            {p.symbol}:{p.timeframe}
        </div>
    ),
    SymbolNews: ({ symbol }: { symbol: string }) => <div data-testid="news">{symbol}</div>,
}));
vi.mock('@/components/StopTargetForm', () => ({
    StopTargetForm: (p: {
        broker: string;
        symbol: string;
        avgPrice: number;
        price: number | null;
        maxQuantity: number;
    }) => (
        <div data-testid="stop-target">
            {p.broker}:{p.symbol}:평단 {p.avgPrice}:현재가 {String(p.price)}:최대 {p.maxQuantity}
        </div>
    ),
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
    mockedApi.getConditions.mockResolvedValue([]);
    mockedApi.createCondition.mockResolvedValue({ order: {} as never });
});

describe('TradePage', () => {
    it('계좌마다 현금을 보여주고, 실계좌, 가상 계좌를 구분해 알린다', async () => {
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

    it('매수: 수량을 고르고 두 번 눌러야 주문이 나간다. 예상 금액과 주문 뒤 현금을 미리 보여준다', async () => {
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
            screen.getByRole('button', { name: /한 번 더 누르면 주문: NVDA 2주 시장가 매수/ }),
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

    it('확인 단계에서 수량을 바꾸면 확인이 풀린다. 확인한 것과 다른 주문이 나가지 않는다', async () => {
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

    it('새로고침: 주소에 남은 계좌, 종목으로 바로 열린다. 이상한 종목 글자는 무시한다', async () => {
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

    it('시간축: 고르면 주소에 남고(새로고침해도 그대로), 차트와 분석이 같은 시간축을 본다. 이상한 값은 일봉', async () => {
        const user = userEvent.setup();
        const view = renderPage('/trade?symbol=NVDA');
        expect(await screen.findByRole('button', { name: '시간축 1Day' })).toBeInTheDocument();
        expect(screen.getByTestId('analysis')).toHaveTextContent('NVDA:1Day');
        await user.click(screen.getByRole('button', { name: '시간축 1Day' }));
        expect(await screen.findByRole('button', { name: '시간축 1Hour' })).toBeInTheDocument();
        expect(screen.getByTestId('analysis')).toHaveTextContent('NVDA:1Hour');
        expect(screen.getByTestId('news')).toHaveTextContent('NVDA');
        view.unmount();

        const deep = renderPage('/trade?symbol=NVDA&tf=15Min');
        expect(await screen.findByRole('button', { name: '시간축 15Min' })).toBeInTheDocument();
        deep.unmount();
        renderPage('/trade?symbol=NVDA&tf=1Month');
        expect(await screen.findByRole('button', { name: '시간축 1Day' })).toBeInTheDocument();
    });

    it('손절, 익절 걸기는 고른 계좌에 수동 몫이 있는 종목에만 보인다: 평단, 현재가, 수동 몫을 넘긴다', async () => {
        mockedApi.getQuote.mockResolvedValue({
            symbol: 'AAPL',
            price: 110,
            previousClose: 100,
            change: 10,
            changePct: 10,
        });
        const held = renderPage('/trade?account=toss&symbol=AAPL');
        await waitFor(() =>
            expect(screen.getByTestId('stop-target')).toHaveTextContent(
                'toss:AAPL:평단 100:현재가 110:최대 3',
            ),
        );
        held.unmount();

        // 다른 계좌에는 그 종목이 없다.
        const other = renderPage('/trade?account=paper&symbol=AAPL');
        await waitFor(() => expect(screen.getByTestId('quote-price')).toBeInTheDocument());
        expect(screen.queryByTestId('stop-target')).not.toBeInTheDocument();
        other.unmount();

        // 봇 몫만 있으면(수동 몫 0) 걸 수 없다: 봇의 주식은 봇이 판다.
        mockedApi.getAccounts.mockResolvedValue([
            {
                ...accounts[0],
                holdings: [{ ...accounts[0].holdings![0], botQuantity: 13, manualQuantity: 0 }],
            },
        ]);
        renderPage('/trade?account=toss&symbol=AAPL');
        await waitFor(() => expect(screen.getByTestId('quote-price')).toBeInTheDocument());
        expect(screen.queryByTestId('stop-target')).not.toBeInTheDocument();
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
        expect(screen.getByText('보유 13주 (봇 10주, 수동 3주)')).toBeInTheDocument();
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

    it('worst: 시세를 못 읽으면 주문 버튼이 잠긴다. 금액을 모르는 주문을 내지 않는다', async () => {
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
        expect(screen.getByTestId('order-amount')).toHaveTextContent('-');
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

    it('최근 수동 주문을 계좌, 상태와 함께 보여준다', async () => {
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

    it('worst: 계좌 조회 실패, 부분 실패를 숨기지 않는다', async () => {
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

    describe('조건 주문, 장마감 주문', () => {
        const submitButton = (name: RegExp) => screen.getByRole('button', { name });

        describe('분할 주문', () => {
            async function openSplit(user: ReturnType<typeof userEvent.setup>) {
                renderPage();
                await pickSymbol(user);
                await waitFor(() =>
                    expect(screen.getByTestId('quote-price')).toHaveTextContent('$200.00'),
                );
                await user.click(screen.getByRole('radio', { name: '가격 도달 시' }));
            }

            it('분할 매수: 첫 가격에서 끝 가격까지 여러 조건으로 나눠 건다. 회차와 합계 금액을 미리 보여준다', async () => {
                const user = userEvent.setup();
                await openSplit(user);
                expect(screen.getByRole('radio', { name: '한 번에' })).toBeChecked();
                expect(
                    screen.queryByRole('textbox', { name: '분할 끝 가격' }),
                ).not.toBeInTheDocument();

                await user.click(screen.getByRole('radio', { name: '3분할' }));
                await user.click(screen.getByRole('radio', { name: '30일' }));
                await user.type(screen.getByRole('textbox', { name: '조건 가격' }), '190');
                await user.type(screen.getByRole('textbox', { name: '분할 끝 가격' }), '17x0');
                await user.clear(screen.getByRole('textbox', { name: '수량' }));
                await user.type(screen.getByRole('textbox', { name: '수량' }), '10');
                expect(
                    screen.getByText('분할 매수: $190.00에 4주, $180.00에 3주, $170.00에 3주'),
                ).toBeInTheDocument();
                // 4 × 190 + 3 × 180 + 3 × 170 = 1,810.
                expect(screen.getByText(/\$1,810\.00/)).toBeInTheDocument();

                await user.click(submitButton(/3번에 나눠 매수 10주/));
                expect(mockedApi.createCondition).not.toHaveBeenCalled();
                await user.click(submitButton(/한 번 더 누르면 3번에 나눠 걸기: NVDA 10주 매수/));

                await waitFor(() => expect(mockedApi.createCondition).toHaveBeenCalledTimes(3));
                expect(mockedApi.createCondition.mock.calls.map((c) => c[0])).toEqual(
                    [
                        [4, 190],
                        [3, 180],
                        [3, 170],
                    ].map(([quantity, triggerPrice]) => ({
                        broker: 'toss',
                        symbol: 'NVDA',
                        side: 'buy',
                        condition: 'price_lte',
                        quantity,
                        triggerPrice,
                        validDays: 30,
                    })),
                );
                expect(await screen.findByRole('status')).toHaveTextContent(
                    '3번에 나눠 조건을 걸었습니다: NVDA 매수, $190.00에 4주, $180.00에 3주, $170.00에 3주.',
                );
                // 걸고 나면 분할도 풀린다.
                await user.click(screen.getByRole('radio', { name: '가격 도달 시' }));
                expect(screen.getByRole('radio', { name: '한 번에' })).toBeChecked();
            });

            it('분할 매도: 수동 몫을 나눠 올라가는 가격에 건다("이상이 되면")', async () => {
                mockedApi.getQuote.mockResolvedValue({
                    symbol: 'AAPL',
                    price: 110,
                    previousClose: 110,
                    change: 0,
                    changePct: 0,
                });
                const user = userEvent.setup();
                renderPage();
                await user.click(await screen.findByRole('button', { name: /AAPL 선택/ }));
                await waitFor(() =>
                    expect(screen.getByTestId('quote-price')).toHaveTextContent('$110.00'),
                );
                await user.click(screen.getByRole('radio', { name: '가격 도달 시' }));
                await user.click(screen.getByRole('radio', { name: '2분할' }));
                await user.type(screen.getByRole('textbox', { name: '조건 가격' }), '115');
                await user.type(screen.getByRole('textbox', { name: '분할 끝 가격' }), '120');
                await user.clear(screen.getByRole('textbox', { name: '수량' }));
                await user.type(screen.getByRole('textbox', { name: '수량' }), '3');
                await user.click(submitButton(/2번에 나눠 매도 3주/));
                await user.click(submitButton(/한 번 더 누르면/));
                await waitFor(() => expect(mockedApi.createCondition).toHaveBeenCalledTimes(2));
                expect(mockedApi.createCondition.mock.calls.map((c) => c[0])).toMatchObject([
                    { side: 'sell', condition: 'price_gte', quantity: 2, triggerPrice: 115 },
                    { side: 'sell', condition: 'price_gte', quantity: 1, triggerPrice: 120 },
                ]);
            });

            it('worst: 끝 가격이 없거나, 수량이 횟수보다 적거나, 가격이 현재가를 사이에 두면 걸 수 없다', async () => {
                const user = userEvent.setup();
                await openSplit(user);
                await user.click(screen.getByRole('radio', { name: '3분할' }));
                await user.type(screen.getByRole('textbox', { name: '조건 가격' }), '190');
                expect(screen.getByRole('alert')).toHaveTextContent(
                    '분할의 첫 가격과 끝 가격을 입력하세요.',
                );
                expect(submitButton(/분할 가격을 확인하세요/)).toBeDisabled();

                await user.type(screen.getByRole('textbox', { name: '분할 끝 가격' }), '170');
                expect(screen.getByRole('alert')).toHaveTextContent(
                    '3번에 나누려면 3주 이상이어야 합니다.',
                );
                await user.clear(screen.getByRole('textbox', { name: '수량' }));
                await user.type(screen.getByRole('textbox', { name: '수량' }), '3');
                expect(screen.queryByRole('alert')).not.toBeInTheDocument();

                // 190 → 210: 현재가 200을 사이에 둔다. 일부는 걸자마자 나간다.
                await user.clear(screen.getByRole('textbox', { name: '분할 끝 가격' }));
                await user.type(screen.getByRole('textbox', { name: '분할 끝 가격' }), '210');
                expect(screen.getByRole('alert')).toHaveTextContent(
                    '분할 가격이 현재가 $200.00를 사이에 두고 있습니다.',
                );
                expect(submitButton(/분할 가격을 확인하세요/)).toBeDisabled();
                expect(mockedApi.createCondition).not.toHaveBeenCalled();
            });

            it('확인 단계에서 분할 횟수나 끝 가격을 바꾸면 확인이 풀린다', async () => {
                const user = userEvent.setup();
                await openSplit(user);
                await user.click(screen.getByRole('radio', { name: '2분할' }));
                await user.type(screen.getByRole('textbox', { name: '조건 가격' }), '190');
                await user.type(screen.getByRole('textbox', { name: '분할 끝 가격' }), '180');
                await user.clear(screen.getByRole('textbox', { name: '수량' }));
                await user.type(screen.getByRole('textbox', { name: '수량' }), '4');
                await user.click(submitButton(/2번에 나눠 매수 4주/));
                expect(submitButton(/한 번 더 누르면 2번에 나눠 걸기/)).toBeInTheDocument();
                await user.click(screen.getByRole('radio', { name: '4분할' }));
                expect(submitButton(/^4번에 나눠 매수 4주/)).toBeInTheDocument();
                expect(mockedApi.createCondition).not.toHaveBeenCalled();
            });

            it('worst: 일부 회차만 걸리고 실패하면 그렇게 말한다. 하나도 못 걸었으면 사유만', async () => {
                mockedApi.createCondition
                    .mockResolvedValueOnce({ order: {} as never })
                    .mockRejectedValueOnce(
                        new ApiError(409, '조건 주문은 20개까지 걸 수 있습니다.'),
                    );
                const user = userEvent.setup();
                await openSplit(user);
                await user.click(screen.getByRole('radio', { name: '3분할' }));
                await user.click(screen.getByRole('radio', { name: '30일' }));
                await user.type(screen.getByRole('textbox', { name: '조건 가격' }), '190');
                await user.type(screen.getByRole('textbox', { name: '분할 끝 가격' }), '170');
                await user.clear(screen.getByRole('textbox', { name: '수량' }));
                await user.type(screen.getByRole('textbox', { name: '수량' }), '3');
                await user.click(submitButton(/3번에 나눠 매수 3주/));
                await user.click(submitButton(/한 번 더 누르면/));
                expect(await screen.findByRole('alert')).toHaveTextContent(
                    '3번 중 1번만 걸렸습니다. 나머지 실패: 조건 주문은 20개까지 걸 수 있습니다.',
                );
                expect(mockedApi.createCondition).toHaveBeenCalledTimes(2);

                mockedApi.createCondition.mockRejectedValueOnce(
                    new ApiError(409, '장이 닫혀 있습니다'),
                );
                await user.click(submitButton(/3번에 나눠 매수 3주/));
                await user.click(submitButton(/한 번 더 누르면/));
                await waitFor(() =>
                    expect(screen.getByRole('alert')).toHaveTextContent('장이 닫혀 있습니다'),
                );
                expect(screen.getByRole('alert')).not.toHaveTextContent('번만 걸렸습니다');
            });
        });

        it('가격 도달 시: 조건 가격이 지금보다 낮으면 "이하가 되면": 두 번 눌러 조건을 건다(주문은 나가지 않는다)', async () => {
            const user = userEvent.setup();
            renderPage();
            await pickSymbol(user);
            await waitFor(() =>
                expect(screen.getByTestId('quote-price')).toHaveTextContent('$200.00'),
            );
            await user.click(screen.getByRole('radio', { name: '가격 도달 시' }));
            // 조건 가격을 넣기 전에는 잠긴다.
            expect(submitButton(/조건 가격을 입력하세요/)).toBeDisabled();

            await user.type(screen.getByRole('textbox', { name: '조건 가격' }), '18a0.5.');
            expect(screen.getByRole('textbox', { name: '조건 가격' })).toHaveValue('180.5');
            await user.click(submitButton(/가격이 \$180\.50 이하가 되면 매수 1주/));
            await user.click(submitButton(/한 번 더 누르면 조건 걸기/));

            await waitFor(() =>
                expect(mockedApi.createCondition).toHaveBeenCalledWith({
                    broker: 'toss',
                    symbol: 'NVDA',
                    side: 'buy',
                    quantity: 1,
                    condition: 'price_lte',
                    triggerPrice: 180.5,
                    validDays: 1,
                }),
            );
            expect(mockedApi.placeOrder).not.toHaveBeenCalled();
            expect(await screen.findByRole('status')).toHaveTextContent(
                /조건을 걸었습니다: NVDA 1주 매수, 가격이 \$180\.50 이하가 되면/,
            );
            // 걸고 나면 "지금"으로 돌아온다 — 다음 누름이 또 조건이 되지 않게.
            expect(screen.getByRole('radio', { name: '지금' })).toBeChecked();
        });

        it('조건 가격이 지금보다 높으면 "이상이 되면", 30일을 고르면 30일: 조건 매수는 현금으로 막지 않는다', async () => {
            const user = userEvent.setup();
            renderPage();
            await pickSymbol(user);
            await waitFor(() =>
                expect(screen.getByTestId('quote-price')).toHaveTextContent('$200.00'),
            );
            // 10주 = $2,000 > 현금 $1,000. 지금 주문이면 잠기지만 조건 주문은 받는다.
            await user.click(screen.getByRole('button', { name: '10주' }));
            expect(submitButton(/매수 10주/)).toBeDisabled();
            await user.click(screen.getByRole('radio', { name: '가격 도달 시' }));
            await user.type(screen.getByRole('textbox', { name: '조건 가격' }), '250');
            await user.click(screen.getByRole('radio', { name: '30일' }));
            // 예상 금액은 조건 가격으로 센다.
            expect(screen.getByTestId('order-amount')).toHaveTextContent('$2,500.00');
            await user.click(submitButton(/가격이 \$250\.00 이상이 되면 매수 10주/));
            await user.click(submitButton(/한 번 더 누르면 조건 걸기/));
            await waitFor(() =>
                expect(mockedApi.createCondition).toHaveBeenCalledWith(
                    expect.objectContaining({
                        condition: 'price_gte',
                        triggerPrice: 250,
                        validDays: 30,
                        quantity: 10,
                    }),
                ),
            );
        });

        it('조건 매도는 수동 몫까지만: 봇의 주식에는 조건도 걸 수 없다', async () => {
            const user = userEvent.setup();
            mockedApi.getQuote.mockResolvedValue({
                symbol: 'AAPL',
                price: 110,
                previousClose: 110,
                change: 0,
                changePct: 0,
            });
            renderPage();
            await user.click(await screen.findByRole('button', { name: 'AAPL 선택' }));
            await waitFor(() =>
                expect(screen.getByTestId('quote-price')).toHaveTextContent('$110.00'),
            );
            await user.click(screen.getByRole('radio', { name: '장 마감 직전' }));
            await user.click(screen.getByRole('button', { name: '5주' }));
            expect(submitButton(/장 마감 직전에 매도 5주/)).toBeDisabled();
            expect(screen.getByText(/팔 수 있는 수량은 3주입니다/)).toBeInTheDocument();
        });

        it('장 마감 직전: 가격, 기간 없이 건다', async () => {
            const user = userEvent.setup();
            renderPage();
            await pickSymbol(user);
            await waitFor(() =>
                expect(screen.getByTestId('quote-price')).toHaveTextContent('$200.00'),
            );
            await user.click(screen.getByRole('radio', { name: '장 마감 직전' }));
            expect(screen.queryByRole('textbox', { name: '조건 가격' })).not.toBeInTheDocument();
            expect(screen.getByText(/마감 5분 전에 시장가로 냅니다/)).toBeInTheDocument();
            await user.click(submitButton(/장 마감 직전에 매수 1주/));
            await user.click(submitButton(/한 번 더 누르면 조건 걸기/));
            await waitFor(() =>
                expect(mockedApi.createCondition).toHaveBeenCalledWith({
                    broker: 'toss',
                    symbol: 'NVDA',
                    side: 'buy',
                    quantity: 1,
                    condition: 'at_close',
                }),
            );
        });

        it('조건을 바꾸면 확인 단계가 풀리고, 서버가 거부하면 사유를 보여준다', async () => {
            const user = userEvent.setup();
            mockedApi.createCondition.mockRejectedValue(
                new ApiError(
                    409,
                    JSON.stringify({ error: '장마감 주문은 미국 정규장 중에만 걸 수 있습니다.' }),
                ),
            );
            renderPage();
            await pickSymbol(user);
            await waitFor(() =>
                expect(screen.getByTestId('quote-price')).toHaveTextContent('$200.00'),
            );
            await user.click(screen.getByRole('radio', { name: '가격 도달 시' }));
            await user.type(screen.getByRole('textbox', { name: '조건 가격' }), '150');
            await user.click(submitButton(/이하가 되면 매수 1주/));
            expect(submitButton(/한 번 더 누르면 조건 걸기/)).toBeInTheDocument();
            await user.click(screen.getByRole('radio', { name: '장 마감 직전' }));
            expect(screen.queryByRole('button', { name: /한 번 더/ })).not.toBeInTheDocument();
            await user.click(submitButton(/장 마감 직전에 매수 1주/));
            await user.click(submitButton(/한 번 더 누르면 조건 걸기/));
            expect(await screen.findByRole('alert')).toHaveTextContent(
                '장마감 주문은 미국 정규장 중에만 걸 수 있습니다.',
            );
        });
    });
});
