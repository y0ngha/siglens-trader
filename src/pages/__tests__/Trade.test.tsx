import { MemoryRouter, useLocation } from 'react-router';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TradePage } from '../Trade';
import {
    api,
    ApiError,
    type Account,
    type ConditionalOrder,
    type ManualOrder,
    type Quote,
} from '@/lib/api';
import { memoryStorage } from '@/lib/__tests__/memory-storage';

vi.mock('@/lib/api', async (orig) => ({
    ...(await orig<typeof import('@/lib/api')>()),
    api: {
        getAccounts: vi.fn(),
        getManualOrders: vi.fn(),
        getConditions: vi.fn(),
        getQuote: vi.fn(),
        getOrderbook: vi.fn(),
        placeOrder: vi.fn(),
        searchTickers: vi.fn(),
    },
}));
// 차트, 분석, 뉴스, 손절 칸은 자기 테스트가 본다 — 여기서는 무엇이 넘어가는지만.
vi.mock('@/components/SymbolInsight', () => ({
    SymbolChart: (p: {
        symbol: string;
        livePrice: number | null;
        avgPrice: number | null;
        timeframe: string;
        onTimeframe: (tf: string) => void;
        orderLines: Array<{ price: number; text: string }>;
    }) => (
        <div data-testid="chart">
            {p.symbol}:{String(p.livePrice)}:평단 {String(p.avgPrice)}:
            {p.orderLines.map((l) => `${l.text} ${l.price}`).join(' / ')}
            <button type="button" onClick={() => p.onTimeframe('1Hour')}>
                시간축 {p.timeframe}
            </button>
        </div>
    ),
    SymbolAnalysis: (p: {
        symbol: string;
        timeframe: string;
        onTimeframe: (tf: string) => void;
    }) => (
        <button type="button" data-testid="analysis" onClick={() => p.onTimeframe('1Week')}>
            {p.symbol}:{p.timeframe}
        </button>
    ),
    SymbolNews: (p: { symbol: string; timeframe: string }) => (
        <div data-testid="news">
            {p.symbol}:{p.timeframe}
        </div>
    ),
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
const quote = (over: Partial<Quote> = {}): Quote => ({
    symbol: 'NVDA',
    price: 200,
    previousClose: 196,
    change: 4,
    changePct: 2.0408,
    open: 197,
    dayHigh: 203,
    dayLow: 195.5,
    marketOpen: true,
    ...over,
});
const order = (over: Partial<ManualOrder> = {}): ManualOrder => ({
    id: 1,
    broker: 'toss',
    symbol: 'AAPL',
    side: 'sell',
    quantity: 2,
    limitPrice: '120',
    status: 'pending',
    filledQuantity: 0,
    filledPrice: null,
    rejectReason: null,
    createdAt: '2026-12-22T15:00:00Z',
    resolvedAt: null,
    ...over,
});
const reservation = (over: Partial<ConditionalOrder> = {}) =>
    ({
        id: 1,
        broker: 'toss',
        symbol: 'AAPL',
        side: 'buy',
        quantity: 1,
        condition: 'price_lte',
        triggerPrice: '90',
        triggerBasis: null,
        triggerPct: null,
        status: 'active',
        expiresAt: '2026-12-22T21:00:00Z',
        createdAt: '2026-12-22T14:00:00Z',
        ...over,
    }) as ConditionalOrder;

let url = '';
function Url() {
    const { search } = useLocation();
    url = search;
    return null;
}
function renderPage(path = '/trade') {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
        <QueryClientProvider client={client}>
            <MemoryRouter initialEntries={[path]}>
                <TradePage />
                <Url />
            </MemoryRouter>
        </QueryClientProvider>,
    );
    return userEvent.setup();
}

beforeEach(() => {
    vi.resetAllMocks();
    vi.stubGlobal('localStorage', memoryStorage());
    mockedApi.getAccounts.mockResolvedValue(accounts);
    mockedApi.getManualOrders.mockResolvedValue([]);
    mockedApi.getConditions.mockResolvedValue([]);
    mockedApi.searchTickers.mockResolvedValue([
        { symbol: 'NVDA', name: 'NVIDIA Corp', exchange: 'NASDAQ' },
    ]);
    mockedApi.getQuote.mockImplementation(async (symbol) => quote({ symbol }));
    mockedApi.getOrderbook.mockResolvedValue({
        symbol: 'NVDA',
        source: null,
        asks: [],
        bids: [],
    });
});
afterEach(() => vi.unstubAllGlobals());

describe('TradePage: 계좌와 종목', () => {
    it('계좌마다 현금을 보여준다. 고른 계좌는 주소와 기기에 남고, 보유 목록이 따라온다', async () => {
        const user = renderPage();
        expect(await screen.findByRole('radio', { name: /토스.*\$1,000\.00/ })).toBeChecked();
        await user.click(screen.getByRole('radio', { name: /가상계좌.*\$5,000\.00/ }));
        expect(screen.getByText('가상계좌에 보유 종목이 없습니다.')).toBeInTheDocument();
        expect(url).toContain('account=paper');
        expect(localStorage.getItem('trade:account')).toBe('paper');
    });

    it('검색해서 고르면 시세를 보여준다: 현재가, 전일 대비, 시가, 고가, 저가, 정규장', async () => {
        const user = renderPage();
        await user.type(await screen.findByRole('combobox', { name: '종목 검색' }), 'nvda');
        await user.click(await screen.findByRole('option', { name: /NVDA/ }));
        await waitFor(() => expect(screen.getByTestId('quote-price')).toHaveTextContent('$200.00'));
        expect(screen.getByTestId('quote-change')).toHaveTextContent('▲ +4.00 (+2.04%)');
        expect(screen.getByTestId('quote-change')).toHaveClass('text-green-400');
        for (const text of ['$197.00', '$203.00', '$195.50', '정규장']) {
            expect(screen.getByText(text)).toBeInTheDocument();
        }
        expect(url).toContain('symbol=NVDA');
    });

    it('하락은 빨간색 ▼. 장이 닫혀 있으면 그렇게 적고, 모르는 값은 뺀다', async () => {
        mockedApi.getQuote.mockResolvedValue(
            quote({
                price: 190,
                change: -6,
                changePct: -3.06,
                open: null,
                dayHigh: null,
                dayLow: null,
                marketOpen: false,
            }),
        );
        renderPage('/trade?symbol=NVDA');
        const change = await screen.findByTestId('quote-change');
        expect(change).toHaveTextContent('▼ -6.00 (-3.06%)');
        expect(change).toHaveClass('text-red-400');
        expect(screen.getByText('장 마감')).toBeInTheDocument();
        expect(screen.queryByText('시가')).not.toBeInTheDocument();
    });

    it('보합은 화살표 없이', async () => {
        mockedApi.getQuote.mockResolvedValue(quote({ change: 0, changePct: 0 }));
        renderPage('/trade?symbol=NVDA');
        expect((await screen.findByTestId('quote-change')).textContent!.trim()).toBe(
            '0.00 (0.00%)',
        );
    });

    it('보유 종목이면 수량과 수익률, 봇 몫을 같이 보여준다', async () => {
        mockedApi.getQuote.mockResolvedValue(quote({ symbol: 'AAPL', price: 110 }));
        renderPage('/trade?symbol=AAPL');
        await waitFor(() =>
            expect(screen.getByText('보유', { selector: 'dt' }).parentElement).toHaveTextContent(
                '보유13주+10.00% (봇 10주)',
            ),
        );
    });

    it('메뉴로 다시 들어오면 마지막에 본 종목과 계좌가 열린다. 검색칸을 누르면 최근 본 종목이 나온다', async () => {
        localStorage.setItem('trade:recent', '["TSLA","AAPL"]');
        localStorage.setItem('trade:account', 'paper');
        const user = renderPage('/trade');
        expect(await screen.findByRole('heading', { name: 'TSLA' })).toBeInTheDocument();
        expect(screen.getByRole('radio', { name: /가상계좌/ })).toBeChecked();
        await user.click(screen.getByRole('combobox', { name: '종목 검색' }));
        await user.click(
            within(screen.getByRole('listbox', { name: '최근 본 종목' })).getByRole('option', {
                name: 'AAPL',
            }),
        );
        expect(await screen.findByRole('heading', { name: 'AAPL' })).toBeInTheDocument();
        expect(localStorage.getItem('trade:recent')).toBe('["AAPL","TSLA"]');
    });

    it('새로고침: 주소에 남은 계좌, 종목, 화면, 시간축으로 열린다', async () => {
        renderPage('/trade?account=paper&symbol=nvda&view=analysis&tf=4Hour');
        expect(await screen.findByTestId('analysis')).toHaveTextContent('NVDA:4Hour');
        expect(screen.getByRole('radio', { name: /가상계좌/ })).toBeChecked();
    });

    it('worst: 주소의 이상한 글자는 무시한다', async () => {
        renderPage('/trade?symbol=%3Cscript%3E&view=hack&tf=1Month&account=kiwoom');
        expect(await screen.findByRole('radio', { name: /토스/ })).toBeChecked();
        expect(screen.queryByTestId('chart')).not.toBeInTheDocument();
        expect(mockedApi.getQuote).not.toHaveBeenCalled();
    });

    it('worst: 이상한 화면과 시간축은 일봉 차트로', async () => {
        renderPage('/trade?symbol=NVDA&view=hack&tf=1Month');
        expect(await screen.findByTestId('chart')).toHaveTextContent('시간축 1Day');
    });
});

describe('TradePage: 화면', () => {
    it('차트, 주문, 분석, 뉴스를 오간다. 시간축은 차트와 분석이 같이 쓴다', async () => {
        const user = renderPage('/trade?symbol=NVDA');
        await user.click(await screen.findByRole('button', { name: '시간축 1Day' }));
        expect(url).toContain('tf=1Hour');
        await user.click(screen.getByRole('tab', { name: '분석' }));
        expect(screen.getByTestId('analysis')).toHaveTextContent('NVDA:1Hour');
        await user.click(screen.getByTestId('analysis'));
        await user.click(screen.getByRole('tab', { name: '뉴스' }));
        expect(screen.getByTestId('news')).toHaveTextContent('NVDA:1Week');
        expect(url).toContain('view=news');
    });

    it('차트에 실시간 가격, 평단, 이 계좌에 걸린 주문과 가격 예약을 넘긴다', async () => {
        mockedApi.getManualOrders.mockResolvedValue([
            order(),
            order({ id: 2, symbol: 'NVDA' }),
            order({ id: 3, broker: 'paper' }),
            order({ id: 4, limitPrice: null }),
            order({ id: 5, status: 'filled', resolvedAt: '2026-12-22T15:00:00Z' }),
        ]);
        mockedApi.getConditions.mockResolvedValue([
            reservation(),
            // 시가 기준은 가격이 날마다 바뀌어 긋지 않는다.
            reservation({ id: 2, triggerPrice: null, triggerBasis: 'open', triggerPct: '-3' }),
            reservation({ id: 3, status: 'canceled' }),
        ]);
        renderPage('/trade?symbol=AAPL');
        await waitFor(() =>
            expect(screen.getByTestId('chart')).toHaveTextContent(
                'AAPL:200:평단 100:매도 120 / 매수 예약 90',
            ),
        );
    });

    it.each(['매수', '매도'] as const)(
        '차트 아래의 %s를 누르면 그쪽으로 주문 화면이 열린다',
        async (side) => {
            const user = renderPage('/trade?symbol=NVDA');
            await user.click(await screen.findByRole('button', { name: side }));
            expect(screen.getByRole('tab', { name: '주문' })).toHaveAttribute(
                'aria-selected',
                'true',
            );
            expect(screen.getByRole('radio', { name: side })).toBeChecked();
        },
    );

    it('보유 종목을 누르면 매도로 열리고, 대기 중인 매도와 봇 몫을 뺀 만큼만 팔 수 있다', async () => {
        mockedApi.getManualOrders.mockResolvedValue([order()]);
        const user = renderPage();
        await user.click(await screen.findByRole('tab', { name: '보유' }));
        await user.click(screen.getByRole('button', { name: 'AAPL 선택' }));
        expect(await screen.findByRole('radio', { name: '매도' })).toBeChecked();
        await waitFor(() =>
            expect(screen.getByText('매도 가능').nextSibling).toHaveTextContent('1주'),
        );
    });

    it('손절, 익절은 고른 계좌에 수동 몫이 있을 때만 주문 화면에 보인다', async () => {
        mockedApi.getQuote.mockResolvedValue(quote({ symbol: 'AAPL', price: 110 }));
        const user = renderPage('/trade?symbol=AAPL&view=order');
        await waitFor(() =>
            expect(screen.getByTestId('stop-target')).toHaveTextContent(
                'toss:AAPL:평단 100:현재가 110:최대 3',
            ),
        );
        await user.click(screen.getByRole('radio', { name: /가상계좌/ }));
        expect(screen.queryByTestId('stop-target')).not.toBeInTheDocument();
    });

    it('주문이 대기로 걸리면 아래 목록이 대기를, 체결되면 내역을 보여준다', async () => {
        mockedApi.placeOrder.mockResolvedValueOnce({ order: order({ symbol: 'NVDA' }) });
        const user = renderPage('/trade?symbol=NVDA&view=order');
        const press = async () => {
            await user.click(await screen.findByRole('button', { name: '매수' }));
            await user.click(screen.getByRole('button', { name: '한 번 더 누르면 매수' }));
        };
        await waitFor(() =>
            expect(screen.getByTestId('order-summary')).toHaveTextContent('시장가 매수'),
        );
        await press();
        expect(await screen.findByRole('tab', { name: '대기', selected: true })).toBeVisible();
        mockedApi.placeOrder.mockResolvedValueOnce({
            order: order({ symbol: 'NVDA', status: 'filled', filledQuantity: 2 }),
        });
        await press();
        expect(await screen.findByRole('tab', { name: '내역', selected: true })).toBeVisible();
    });
});

describe('TradePage: 읽지 못할 때', () => {
    it('worst: 시세를 못 읽으면 "시세 없음"이고 주문이 잠긴다', async () => {
        mockedApi.getQuote.mockResolvedValue(
            quote({ price: null, previousClose: null, change: null, changePct: null }),
        );
        renderPage('/trade?symbol=NVDA&view=order');
        await waitFor(() =>
            expect(screen.getByTestId('quote-price')).toHaveTextContent('시세 없음'),
        );
        expect(screen.queryByTestId('quote-change')).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: '매수' })).toBeDisabled();
    });

    it('worst: 계좌를 못 읽으면 사유를 보여준다', async () => {
        mockedApi.getAccounts.mockRejectedValue(new ApiError(500, '{"error":"db down"}'));
        renderPage();
        expect(await screen.findByRole('alert')).toHaveTextContent('db down');
    });

    it('worst: 계좌가 하나도 없으면 그렇게 말한다', async () => {
        mockedApi.getAccounts.mockResolvedValue([]);
        renderPage();
        expect(await screen.findByRole('alert')).toHaveTextContent('설정된 계좌가 없습니다');
    });

    it('worst: 한 계좌의 오류는 그 계좌에만 알린다', async () => {
        mockedApi.getAccounts.mockResolvedValue([
            { broker: 'toss', cash: null, holdings: null, error: 'toss 503' },
            accounts[1]!,
        ]);
        const user = renderPage();
        expect(await screen.findByRole('alert')).toHaveTextContent(
            '토스 계좌를 조회하지 못했습니다: toss 503',
        );
        expect(screen.getByRole('radio', { name: /조회 실패/ })).toBeChecked();
        expect(screen.getByText('토스 보유 종목을 불러오지 못했습니다.')).toBeInTheDocument();
        await user.click(screen.getByRole('radio', { name: /가상계좌/ }));
        expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });
});
