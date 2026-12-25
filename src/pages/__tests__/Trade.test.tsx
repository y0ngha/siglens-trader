import { MemoryRouter, useLocation } from 'react-router';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TradePage } from '../Trade';
import {
    api,
    ApiError,
    type Account,
    type ChartData,
    type ConditionalOrder,
    type ManualOrder,
    type Quote,
} from '@/lib/api';
import { memoryStorage } from '@/lib/__tests__/memory-storage';
import { humanUser } from '@/test-utils/human-user';

vi.mock('lightweight-charts', () => ({}));
vi.mock('@/lib/api', async (orig) => ({
    ...(await orig<typeof import('@/lib/api')>()),
    api: {
        getAccounts: vi.fn(),
        getChart: vi.fn(),
        getManualOrders: vi.fn(),
        getConditions: vi.fn(),
        getOutsideOrders: vi.fn(),
        getQuote: vi.fn(),
        getOrderbook: vi.fn(),
        placeOrder: vi.fn(),
        searchTickers: vi.fn(),
        getPositions: vi.fn(),
        getStatus: vi.fn(),
        createCondition: vi.fn(),
        cancelCondition: vi.fn(),
        cancelOrder: vi.fn(),
    },
}));
// 차트, 분석, 뉴스, 손절 칸은 자기 테스트가 본다 — 여기서는 무엇이 넘어가는지만.
vi.mock('@/components/SymbolNews', () => ({
    SymbolNews: (p: { symbol: string }) => <div data-testid="news">{p.symbol}</div>,
}));
vi.mock('@/components/SymbolInsight', () => ({
    SymbolChart: (p: {
        symbol: string;
        livePrice: number | null;
        regularPrice: number | null;
        regularOnly: boolean;
        onRegularOnly: (on: boolean) => void;
        avgPrice: number | null;
        timeframe: string;
        onTimeframe: (tf: string) => void;
        orderLines: Array<{ price: number; text: string }>;
        canSell: boolean;
        onPick: (action: string, price: number) => void;
    }) => (
        <div data-testid="chart" data-spot data-can-sell={p.canSell}>
            {(['buy', 'sell', 'stop', 'target'] as const).flatMap((action) =>
                [90, 130].map((price) => (
                    <button
                        key={`${action}${price}`}
                        type="button"
                        onClick={() => p.onPick(action, price)}
                    >
                        {action} {price}
                    </button>
                )),
            )}
            {p.symbol}:{String(p.livePrice)}:평단 {String(p.avgPrice)}:
            {p.orderLines.map((l) => `${l.text} ${l.price}`).join(' / ')}
            <button type="button" onClick={() => p.onTimeframe('1Hour')}>
                시간축 {p.timeframe}
            </button>
            <button type="button" onClick={() => p.onRegularOnly(!p.regularOnly)}>
                정규장만 {String(p.regularOnly)} {String(p.regularPrice)}
            </button>
        </div>
    ),
    SymbolAnalysis: (p: {
        symbol: string;
        timeframe: string;
        onTimeframe: (tf: string) => void;
        regularOnly: boolean;
        livePrice: number | null;
        mine: { avgPrice: number | null; quantity: number; orders: unknown[]; canSell: boolean };
        onPick: (action: string, price: number) => void;
    }) => (
        <>
            <button type="button" data-testid="analysis" onClick={() => p.onTimeframe('1Week')}>
                {p.symbol}:{p.timeframe}
                {p.regularOnly ? '' : ':시간외 포함'}
            </button>
            <p data-testid="mine">
                현재가 {String(p.livePrice)}:평단 {String(p.mine.avgPrice)}:{p.mine.quantity}주:주문{' '}
                {p.mine.orders.length}:매도 {String(p.mine.canSell)}
            </p>
            <ul>
                {(['buy', 'stop', 'target'] as const).map((action, i) => (
                    <li key={action}>
                        <button type="button" onClick={() => p.onPick(action, 90 + i * 15)}>
                            {action}
                        </button>
                    </li>
                ))}
            </ul>
        </>
    ),
}));
vi.mock('@/components/StopTargetForm', () => ({
    StopTargetForm: (p: {
        broker: string;
        symbol: string;
        avgPrice: number;
        blended?: boolean;
        price: number | null;
        maxQuantity: number;
        levels: unknown[];
        draft: { stop: string | null; target: string | null };
        onDraft: (draft: unknown) => void;
        onDone: (result: { ok: boolean; text: string }, seen: boolean) => void;
    }) => (
        <div data-testid="stop-target">
            {p.broker}:{p.symbol}:{p.blended && '봇 포함 '}평단 {p.avgPrice}:현재가{' '}
            {String(p.price)}:최대 {p.maxQuantity}
            :분석 {p.levels.length}:{p.draft.stop}/{p.draft.target}
            <button type="button" onClick={() => p.onDraft({ ...p.draft, target: '120.00' })}>
                익절도
            </button>
            <button type="button" onClick={() => p.onDone({ ok: true, text: '걸었습니다.' }, true)}>
                걸기
            </button>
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
                manualAvgPrice: 100,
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
        expiresAt: '2100-01-01T00:00:00Z',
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
    return humanUser();
}

/** 보던 화면 위에 뜬 창. */
const popup = () => within(screen.getByRole('dialog'));
const noPopup = () => expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

beforeEach(() => {
    vi.resetAllMocks();
    vi.stubGlobal('localStorage', memoryStorage());
    mockedApi.getPositions.mockResolvedValue([]);
    mockedApi.getStatus.mockResolvedValue({ tradingEnabled: true } as never);
    mockedApi.getAccounts.mockResolvedValue(accounts);
    mockedApi.getManualOrders.mockResolvedValue([]);
    mockedApi.getConditions.mockResolvedValue([]);
    mockedApi.getOutsideOrders.mockResolvedValue({ orders: [], reserved: [], failed: [] });
    mockedApi.getChart.mockResolvedValue({
        levels: [
            { price: 95, kind: 'support', note: 'MA20' },
            { price: 250, kind: 'resistance', note: '전고점' },
        ],
    } as unknown as ChartData);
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
afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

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

    describe('정규장 밖의 시세', () => {
        const outside = { price: 210, change: 10, changePct: 5, volume: 120_000, source: 'toss' };
        const open = async (over: Partial<Quote>) => {
            mockedApi.getQuote.mockResolvedValue(quote({ marketOpen: false, ...over }));
            renderPage('/trade?symbol=NVDA');
            await screen.findByTestId('quote-price');
        };

        it.each([
            ['day', '데이장'],
            ['pre', '프리장'],
            ['after', '애프터장'],
        ] as const)(
            '%s: 그 장의 가격이 크게 보이고, 정규장 종가는 따로 적는다',
            async (session, name) => {
                await open({ session, extended: outside, name: 'NVIDIA Corp', volume: 45_000_000 });
                await waitFor(() =>
                    expect(screen.getByTestId('quote-price')).toHaveTextContent('$210.00'),
                );
                expect(screen.getByTestId('quote-change')).toHaveTextContent('▲ +10.00 (+5.00%)');
                // 끝난 정규장의 값은 아래 줄에 따로 있다.
                expect(screen.getByTestId('regular-session')).toHaveTextContent(
                    /^정규장\$200\.00시가\$197\.00고가\$203\.00저가\$195\.50거래량4500만시간외 거래량12만$/,
                );
                expect(screen.getByText(name).closest('p')).toHaveTextContent(
                    `${name}정규장 +2.04%`,
                );
                expect(screen.getByText('NVIDIA Corp')).toBeInTheDocument();
                // 차트와 분석의 현재가도 지금 거래되는 가격이다. 정규장 가격은 따로 넘긴다.
                expect(screen.getByTestId('chart')).toHaveTextContent('NVDA:210:');
                expect(screen.getByTestId('chart')).toHaveTextContent('정규장만 true 200');
            },
        );

        it('끝난 장의 시가와 고가에는 정규장이라고 적고, 보는 종목의 손익은 지금 가격으로 센다', async () => {
            mockedApi.getQuote.mockResolvedValue(
                quote({ symbol: 'AAPL', marketOpen: false, session: 'pre', extended: outside }),
            );
            renderPage('/trade?symbol=AAPL');
            expect(await screen.findByTestId('regular-session')).toHaveTextContent(/^정규장/);
            // 평단 100, 증권사가 준 가격은 110(+10.0%), 프리장은 210이다. 바로 아래의 내 보유와 같은 숫자여야 한다.
            const chips = screen.getByRole('group', { name: '보유 종목' });
            await waitFor(() => expect(chips).toHaveTextContent('내 손익AAPL +110.0%'));
            expect(screen.getByRole('region', { name: '내 보유' })).toHaveTextContent('+110.00%');
        });

        it.each([
            ['regular', '정규장, 06:00까지'],
            ['pre', '프리장, 23:30 개장'],
            ['closed', '장 마감, 23:30 개장'],
        ] as const)('%s: 장이 언제 끝나고 언제 열리는지 시각으로 적는다', async (session, text) => {
            vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 11, 23, 19, 0) });
            await open({
                session,
                marketOpen: session === 'regular',
                extended: null,
                opensAt: new Date(2026, 11, 23, 23, 30).toISOString(),
                closesAt: new Date(2026, 11, 24, 6, 0).toISOString(),
            });
            const head = screen.getByRole('heading', { name: 'NVDA' }).closest('section')!;
            expect(head).toHaveTextContent(text);
            vi.useRealTimers();
        });

        it('한산한 종목은 언제 체결된 가격인지 적는다. 방금 난 체결이면 적지 않는다', async () => {
            const at = Date.now();
            await open({ session: 'pre', extended: { ...outside, at: at - 95 * 60_000 } });
            expect(await screen.findByText('1시간 전 체결')).toBeInTheDocument();
        });
        it.each([
            [12, '12분 전 체결'],
            [2, null],
        ])('%s분 전의 체결', async (minutes, text) => {
            await open({
                session: 'pre',
                extended: { ...outside, at: Date.now() - minutes * 60_000 },
            });
            await waitFor(() =>
                expect(screen.getByTestId('quote-price')).toHaveTextContent('$210.00'),
            );
            if (text) expect(screen.getByText(text)).toBeInTheDocument();
            else expect(screen.queryByText(/전 체결/)).not.toBeInTheDocument();
        });

        it('worst: 장이 열렸는데 오늘 체결을 못 받았으면 어제 종가라고 적는다', async () => {
            await open({
                marketOpen: true,
                session: 'regular',
                waiting: true,
                change: null,
                changePct: null,
            });
            expect(
                await screen.findByText('아직 오늘 체결을 받지 못했습니다. 어제 종가입니다.'),
            ).toBeInTheDocument();
            expect(screen.queryByTestId('quote-change')).not.toBeInTheDocument();
            fireEvent.click(screen.getByRole('button', { name: '매도' }));
            expect(popup().getByRole('alert')).toHaveTextContent('어제 종가입니다.');
        });

        it('모두 닫혀 있으면 마지막 애프터장의 가격이 크게 보이고, 언제 다시 열리는지는 정규장이 아니라 데이장이다', async () => {
            vi.useFakeTimers({
                toFake: ['Date'],
                now: new Date(2026, 11, 25, 14, 35),
            });
            await open({
                session: 'closed',
                price: 38.09,
                changePct: -1.42,
                tradesAt: new Date(2026, 11, 28, 10, 0).toISOString(),
                opensAt: new Date(2026, 11, 28, 23, 30).toISOString(),
                extended: {
                    price: 38.23,
                    change: 0.14,
                    changePct: 0.37,
                    volume: null,
                    at: new Date(2026, 11, 25, 6, 59).getTime(),
                    source: 'toss',
                },
            });
            await waitFor(() =>
                expect(screen.getByTestId('quote-price')).toHaveTextContent('$38.23'),
            );
            expect(
                screen.getByText(
                    (_t, el) => el?.textContent === '장 마감, 12. 28. 10:00 데이장 개장',
                ),
            ).toBeInTheDocument();
            expect(screen.getByText('애프터장 06:59')).toBeInTheDocument();
            expect(screen.getByTestId('regular-session')).toHaveTextContent(/^정규장\$38\.09/);
        });

        it('아직 체결이 없는 것과 못 읽은 것을 가른다. 가격은 정규장 종가다', async () => {
            await open({ session: 'day', extended: null });
            expect(await screen.findByText('아직 체결 없음', { exact: false })).toBeInTheDocument();
            expect(screen.getByTestId('quote-price')).toHaveTextContent('$200.00');
            // 그 장의 시가와 고가로 읽히지 않게 정규장이라고 적는다.
            expect(screen.getByTestId('regular-session')).toHaveTextContent(/^정규장/);
        });

        it('worst: 시간외 시세를 못 읽으면 그렇다고 적는다', async () => {
            await open({ session: 'day', extended: null, extendedFailed: true });
            expect(await screen.findByText(/시세를 읽지 못했습니다/)).toHaveClass(
                'text-yellow-500',
            );
        });

        it('계좌를 바꿔도 같은 시세다. 가격이 사라지지 않고 다시 묻지도 않는다', async () => {
            mockedApi.getQuote.mockResolvedValue(quote());
            const user = renderPage('/trade?symbol=NVDA');
            await waitFor(() =>
                expect(screen.getByTestId('quote-price')).toHaveTextContent('$200.00'),
            );
            expect(mockedApi.getQuote).toHaveBeenLastCalledWith('NVDA', expect.anything());
            const asked = mockedApi.getQuote.mock.calls.length;
            await user.click(screen.getByRole('radio', { name: /가상계좌/ }));
            expect(screen.getByTestId('quote-price')).toHaveTextContent('$200.00');
            expect(mockedApi.getQuote).toHaveBeenCalledTimes(asked);
        });
    });

    it('worst: 새 시세를 15초 넘게 못 받으면 묵은 시세라고 적는다', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        renderPage('/trade?symbol=NVDA');
        await waitFor(() => expect(screen.getByTestId('quote-price')).toHaveTextContent('$200.00'));
        mockedApi.getQuote.mockRejectedValue(new Error('offline'));
        expect(screen.queryByText(/새 시세를 받지/)).not.toBeInTheDocument();
        await act(() => vi.advanceTimersByTimeAsync(16_000));
        expect(screen.getByRole('alert')).toHaveTextContent(/시세입니다. 새 시세를 받지 못하고/);
        // 가격은 지우지 않고 흐리게 둔다.
        expect(screen.getByTestId('quote-price')).toHaveTextContent('$200.00');
        expect(screen.getByTestId('quote-price').parentElement).toHaveClass('opacity-50');
        // 주문 창이 머리를 덮어도 보인다.
        fireEvent.click(screen.getByRole('button', { name: '매수' }));
        expect(popup().getByRole('alert')).toHaveTextContent('새 시세를 받지 못하고 있습니다.');
    });

    it('보유 종목 사이를 바로 오간다. 계좌 칸에는 이 종목을 몇 주 들고 있는지 보인다', async () => {
        const user = renderPage('/trade?symbol=NVDA');
        const chip = within(await screen.findByRole('group', { name: '보유 종목' })).getByRole(
            'button',
            { name: 'AAPL +10.0%' },
        );
        expect(screen.getByRole('radio', { name: /토스/ })).not.toHaveTextContent('주');
        await user.click(chip);
        expect(await screen.findByRole('heading', { name: 'AAPL' })).toBeInTheDocument();
        expect(screen.getByRole('radio', { name: /토스/ })).toHaveTextContent('토스 13주');
    });

    it('보합은 화살표 없이', async () => {
        mockedApi.getQuote.mockResolvedValue(quote({ change: 0, changePct: 0 }));
        renderPage('/trade?symbol=NVDA');
        expect((await screen.findByTestId('quote-change')).textContent!.trim()).toBe(
            '0.00 (0.00%)',
        );
    });

    it('보유 종목이면 어느 탭에서나 종목 머리 아래에 수량, 평단, 손익, 걸어 둔 손절과 익절이 보인다', async () => {
        mockedApi.getQuote.mockResolvedValue(quote({ symbol: 'AAPL', price: 110 }));
        mockedApi.getConditions.mockResolvedValue([
            reservation({ side: 'sell', condition: 'price_gte', triggerPrice: '130', quantity: 3 }),
            reservation({ id: 2, side: 'sell', triggerPrice: '90', quantity: 3 }),
            // 다른 계좌, 다른 종목, 매수 예약은 이 칸의 것이 아니다.
            reservation({ id: 3, side: 'sell', broker: 'paper', triggerPrice: '80' }),
            reservation({ id: 4, side: 'sell', symbol: 'NVDA', triggerPrice: '70' }),
            reservation({ id: 5, side: 'buy', triggerPrice: '60' }),
        ]);
        const user = renderPage('/trade?symbol=AAPL');
        const box = await screen.findByRole('region', { name: '내 보유' });
        await waitFor(() => expect(box).toHaveTextContent('+$30.00 (+10.00%)'));
        expect(box).toHaveTextContent('토스 3주, 평단 $100.00');
        await waitFor(() => expect(box).toHaveTextContent('손절 $90.00, 익절 $130.00'));
        for (const name of ['주문', '분석', '뉴스']) {
            await user.click(screen.getByRole('tab', { name }));
            expect(screen.getByRole('region', { name: '내 보유' })).toBeInTheDocument();
        }
        await user.click(screen.getByRole('radio', { name: /가상계좌/ }));
        expect(screen.queryByRole('region', { name: '내 보유' })).not.toBeInTheDocument();
    });

    it('봇과 섞인 종목은 내 평단으로 센다. 머리의 손익도, 차트의 평단도', async () => {
        mockedApi.getQuote.mockResolvedValue(quote({ symbol: 'AAPL', price: 110 }));
        const [toss, ...others] = await api.getAccounts();
        mockedApi.getAccounts.mockResolvedValue([
            { ...toss!, holdings: toss!.holdings!.map((h) => ({ ...h, manualAvgPrice: 55 })) },
            ...others,
        ]);
        renderPage('/trade?symbol=AAPL');
        const box = await screen.findByRole('region', { name: '내 보유' });
        await waitFor(() =>
            expect(box).toHaveTextContent('토스 3주, 평단 $55.00+$165.00 (+100.00%)'),
        );
        expect(screen.getByRole('group', { name: '보유 종목' })).toHaveTextContent('AAPL +100.0%');
        expect(screen.getByTestId('chart')).toHaveTextContent('55');
    });

    it('내 평단을 셀 수 없으면 차트에 내 평단이라고 긋지 않고, 거는 창에는 봇 포함이라고 적는다', async () => {
        mockedApi.getQuote.mockResolvedValue(quote({ symbol: 'AAPL', price: 110 }));
        const [toss, ...others] = await api.getAccounts();
        mockedApi.getAccounts.mockResolvedValue([
            { ...toss!, holdings: toss!.holdings!.map((h) => ({ ...h, manualAvgPrice: null })) },
            ...others,
        ]);
        const user = renderPage('/trade?symbol=AAPL');
        const box = await screen.findByRole('region', { name: '내 보유' });
        expect(box).toHaveTextContent('토스 13주 (내 3주, 봇 10주), 봇 포함 평단 $100.00');
        expect(screen.getByTestId('chart')).not.toHaveTextContent('100');
        await user.click(await screen.findByRole('button', { name: /걸기$/ }));
        expect(popup().getByTestId('stop-target')).toHaveTextContent('봇 포함');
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
        expect(screen.getByTestId('news')).toHaveTextContent('NVDA');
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

    it('증권사 앱에서 낸 주문과 예약주문도 차트에 긋고, 팔 수 있는 수량에서 빼고, 대기에 센다', async () => {
        const what = {
            broker: 'toss',
            symbol: 'AAPL',
            side: 'sell' as const,
            type: 'limit' as const,
            quantity: 4,
            filledQuantity: 1,
            limitPrice: 130,
        };
        const outside = { ...what, orderId: 'a', orderedAt: null };
        const day = '2026-12-28';
        const waits = { ...what, from: day, to: day, at: 'open' as const, startsAt: null };
        mockedApi.getOutsideOrders.mockResolvedValue({
            orders: [
                outside,
                { ...outside, orderId: 'b', broker: 'paper' },
                { ...outside, orderId: 'c', limitPrice: null, side: 'buy' },
            ],
            reserved: [
                { ...waits, id: 'r', side: 'buy', limitPrice: 80 },
                { ...waits, id: 's', limitPrice: null },
            ],
            failed: [],
        });
        const user = renderPage('/trade?symbol=AAPL');
        await waitFor(() =>
            expect(screen.getByTestId('chart')).toHaveTextContent(
                'AAPL:200:평단 100:매도 130 / 매수 예약 80',
            ),
        );
        expect(screen.getByRole('button', { name: '대기 5' })).toBeInTheDocument();
        await user.click(screen.getByRole('button', { name: '매도' }));
        expect(popup().getByText(/대기 중인 매도 3주/)).toBeInTheDocument();
    });

    it.each(['매수', '매도'] as const)(
        '차트 아래의 %s를 누르면 보던 화면 위에 그쪽으로 주문 창이 뜬다. 닫으면 보던 화면이다',
        async (side) => {
            const user = renderPage('/trade?symbol=NVDA');
            noPopup();
            await user.click(await screen.findByRole('button', { name: side }));
            expect(screen.getByRole('dialog', { name: '주문' })).toHaveTextContent(
                '토스 NVDA$200.00 +2.04%',
            );
            expect(popup().getByRole('radio', { name: side })).toBeChecked();
            expect(screen.getByRole('tab', { name: '차트', selected: true })).toBeVisible();
            await user.click(popup().getByRole('button', { name: '닫기' }));
            noPopup();
            expect(url).not.toContain('view=order');
        },
    );

    it('대기 목록은 바깥을 누르거나 Esc로 닫는다. 주문 창은 뒤 화면을 쓰는 동안 떠 있고 Esc로 닫는다', async () => {
        mockedApi.getManualOrders.mockResolvedValue([order()]);
        const user = renderPage('/trade?symbol=NVDA');
        await user.click(await screen.findByRole('button', { name: '대기 1' }));
        // 창의 바깥(backdrop)을 누르면 창 자신이 눌린 것으로 온다.
        fireEvent.click(screen.getByRole('dialog'));
        noPopup();
        await user.click(screen.getByRole('button', { name: '매수' }));
        fireEvent.click(screen.getByRole('dialog'));
        await user.click(screen.getByTestId('chart'));
        expect(screen.getByRole('dialog', { name: '주문' })).toBeInTheDocument();
        fireEvent.keyDown(document.body, { key: 'Escape' });
        noPopup();
    });

    describe('차트와 분석을 보면서 주문한다', () => {
        const quantity = () => popup().getByRole('textbox', { name: '수량' });

        it('주문 창을 띄운 채 탭을 오간다. 적던 것이 그대로다', async () => {
            const user = renderPage('/trade?symbol=AAPL&view=analysis');
            await user.click(await screen.findByRole('button', { name: '매수' }));
            await user.click(popup().getByRole('radio', { name: '지정가' }));
            await user.type(popup().getByRole('textbox', { name: '가격' }), '91');
            await user.type(quantity(), '3');
            for (const [tab, seen] of [
                ['차트', 'chart'],
                ['뉴스', 'news'],
                ['분석', 'analysis'],
            ] as const) {
                await user.click(screen.getByRole('tab', { name: tab }));
                expect(screen.getByTestId(seen)).toBeInTheDocument();
                expect(popup().getByRole('textbox', { name: '가격' })).toHaveValue('91');
                expect(quantity()).toHaveValue('3');
            }
        });

        it('뒤의 차트나 분석에서 가격을 고르면 떠 있는 주문칸에 들어간다. 수량은 남는다', async () => {
            mockedApi.getQuote.mockResolvedValue(quote({ symbol: 'AAPL', price: 110 }));
            const user = renderPage('/trade?symbol=AAPL&view=chart');
            await user.click(await screen.findByRole('button', { name: '매수' }));
            await user.type(quantity(), '3');
            await user.click(screen.getByRole('button', { name: 'buy 90' }));
            expect(popup().getByRole('textbox', { name: '가격' })).toHaveValue('90.00');
            expect(quantity()).toHaveValue('3');
            await user.click(screen.getByRole('button', { name: 'buy 130' }));
            expect(popup().getByRole('textbox', { name: '가격' })).toHaveValue('130.00');
            expect(popup().getByTestId('price-role')).toHaveTextContent('돌파 매수');
            expect(quantity()).toHaveValue('3');
        });

        it('30일로 바꿔 둔 창에 다른 가격을 넣으면 가격만 바뀐다. 반대쪽을 고르면 새 주문이다', async () => {
            mockedApi.getQuote.mockResolvedValue(quote({ symbol: 'AAPL', price: 110 }));
            const user = renderPage('/trade?symbol=AAPL&view=chart');
            await user.click(await screen.findByRole('button', { name: 'buy 90' }));
            const chosen = (name: string) =>
                expect(popup().getByRole('radio', { name })).toBeChecked();
            await user.click(popup().getByRole('radio', { name: '30일' }));
            await user.type(quantity(), '3');
            // 돌파 매수는 다른 일이라 기간도 따로다. 돌아오면 고른 대로다.
            for (const [pick, price, days] of [
                ['buy 130', '130.00', '오늘만'],
                ['buy 90', '90.00', '30일'],
            ] as const) {
                await user.click(screen.getByRole('button', { name: pick }));
                chosen(days);
                expect(popup().getByRole('textbox', { name: '가격' })).toHaveValue(price);
                expect(quantity()).toHaveValue('3');
            }
            await user.click(screen.getByRole('button', { name: 'sell 130' }));
            chosen('매도');
            chosen('오늘만');
            expect(quantity()).toHaveValue('1');
            // 칸 안에서 방향을 바꿔 두었으면, 고른 쪽의 주문을 새로 시작한다.
            await user.click(popup().getByRole('radio', { name: '매수' }));
            await user.click(screen.getByRole('button', { name: 'sell 130' }));
            chosen('매도');
        });

        it('worst: 앞의 것을 보내는 중에 고른 가격은 새 주문이다. 앞의 답이 와도 그 창을 닫지 않는다', async () => {
            let answer = (_: unknown) => {};
            mockedApi.placeOrder.mockReturnValue(
                new Promise((resolve) => (answer = resolve as never)),
            );
            mockedApi.getQuote.mockResolvedValue(quote({ symbol: 'AAPL', price: 110 }));
            const user = renderPage('/trade?symbol=AAPL&view=chart');
            await user.click(await screen.findByRole('button', { name: 'buy 90' }));
            await user.click(popup().getByRole('button', { name: '매수' }));
            await user.click(popup().getByRole('button', { name: /^한 번 더 누르면/ }));
            await user.click(screen.getByRole('button', { name: 'buy 130' }));
            await act(async () => answer({ order: order({ status: 'filled', side: 'buy' }) }));
            expect(popup().getByRole('textbox', { name: '가격' })).toHaveValue('130.00');
            expect(screen.getByText(/매수했습니다/)).toBeInTheDocument();
        });

        it('손절을 고른 뒤 익절도 분석에서 고른다. 앞에서 고른 것이 지워지지 않는다', async () => {
            const user = renderPage('/trade?symbol=AAPL&view=analysis');
            await user.click(await screen.findByRole('button', { name: 'stop' }));
            await user.click(screen.getByRole('button', { name: 'target' }));
            expect(popup().getByTestId('stop-target')).toHaveTextContent('105.00/120.00');
        });

        it('누른 가격 줄이나 보던 차트가 창에 가려지면 그만큼 뒤 화면을 올린다', async () => {
            const page = document.documentElement;
            vi.stubGlobal('innerHeight', 844);
            // 종목 머리는 105px이고, 창은 480px이라 364부터 덮는다.
            let sheet = 480;
            const height = vi
                .spyOn(HTMLElement.prototype, 'offsetHeight', 'get')
                .mockImplementation(function (this: HTMLElement) {
                    return this.tagName === 'DIALOG' ? sheet : 105;
                });
            let resized = () => {};
            vi.stubGlobal(
                'ResizeObserver',
                class {
                    constructor(callback: () => void) {
                        resized = callback;
                    }
                    observe() {}
                    disconnect() {}
                },
            );
            let line: [number, number] = [700, 750];
            const rect = vi
                .spyOn(Element.prototype, 'getBoundingClientRect')
                .mockImplementation(function (this: Element) {
                    const at = (top: number, bottom: number) => ({ top, bottom }) as DOMRect;
                    if (this.tagName === 'LI') return at(...line);
                    return this.hasAttribute('data-spot') ? at(260, 676) : at(200, 900);
                });
            try {
                const user = renderPage('/trade?symbol=AAPL&view=analysis');
                await screen.findByTestId('analysis');
                page.scrollTop = 1000;
                await user.click(screen.getByRole('button', { name: 'stop' }));
                expect(page.scrollTop).toBe(1000 + (750 - 364) + 8);
                // 칸이 늘어 창이 커지면, 그때까지 보이던 줄만 따라 올린다.
                line = [306, 356];
                sheet = 580;
                resized();
                expect(page.scrollTop).toBe(1394 + (356 - 264) + 8);
                sheet = 600;
                resized();
                expect(page.scrollTop).toBe(1494);
                sheet = 480;
                await user.click(popup().getByRole('button', { name: '닫기' }));
                // 아래 버튼으로 열었으면 보던 내용의 위쪽이 머리 바로 아래로 온다.
                page.scrollTop = 0;
                await user.click(screen.getByRole('button', { name: '매수' }));
                expect(page.scrollTop).toBe(200 - 105 - 8);
                // 창을 띄운 채 처음 보는 탭으로 옮겨도 같다. 차트 탭에서는 시간축 버튼이 아니라 차트를 남긴다.
                page.scrollTop = 0;
                await user.click(screen.getByRole('tab', { name: '차트' }));
                expect(page.scrollTop).toBe(260 - 105 - 8);
                await user.click(popup().getByRole('button', { name: '닫기' }));
                page.scrollTop = 0;
                await user.click(screen.getByRole('tab', { name: '뉴스' }));
                expect(page.scrollTop).toBe(0);
            } finally {
                rect.mockRestore();
                height.mockRestore();
                page.scrollTop = 0;
            }
        });

        it('worst: 창의 머리에서 방향만 바꿔도 부모가 안다. 주문 탭에서 반대로 돌아가 있으면 팔려다 산다', async () => {
            const user = renderPage('/trade?symbol=AAPL');
            await user.click(await screen.findByRole('button', { name: '매수' }));
            await user.click(popup().getByRole('radio', { name: '매도' }));
            await user.click(screen.getByRole('tab', { name: '주문' }));
            noPopup();
            expect(await screen.findByRole('radio', { name: '매도' })).toBeChecked();
        });

        it('호가를 보려고 주문 탭으로 옮기면 적던 방향, 가격, 수량으로 이어 간다', async () => {
            mockedApi.getQuote.mockResolvedValue(quote({ symbol: 'AAPL', price: 110 }));
            const user = renderPage('/trade?symbol=AAPL&view=chart');
            await user.click(await screen.findByRole('button', { name: 'sell 130' }));
            await user.type(quantity(), '2');
            expect(mockedApi.getOrderbook).not.toHaveBeenCalled();
            await user.click(screen.getByRole('tab', { name: '주문' }));
            noPopup();
            expect(screen.getByRole('radio', { name: '매도' })).toBeChecked();
            expect(screen.getByRole('textbox', { name: '가격' })).toHaveValue('130.00');
            expect(screen.getByRole('textbox', { name: '수량' })).toHaveValue('2');
            expect(mockedApi.getOrderbook).toHaveBeenCalled();
        });

        it('worst: 창에서 적던 예약은 주문 탭에서도 그 예약이다. 시장가로 바뀌면 다른 주문이 나간다', async () => {
            const user = renderPage('/trade?symbol=NVDA&view=chart');
            await user.click(await screen.findByRole('button', { name: '매수' }));
            await user.click(popup().getByRole('radio', { name: '지정가' }));
            await user.type(popup().getByRole('textbox', { name: '가격' }), '95');
            await user.type(quantity(), '3');
            await user.click(popup().getByRole('radio', { name: '30일' }));
            const text = 'NVDA 3주 $95.00 지정가 매수';
            expect(screen.getByTestId('order-summary')).toHaveTextContent(text);
            await user.click(screen.getByRole('tab', { name: '주문' }));
            noPopup();
            expect(screen.getByTestId('order-summary')).toHaveTextContent(text);
            expect(screen.getByRole('radio', { name: '30일' })).toBeChecked();
            // 차트를 보고 돌아와도 같다.
            await user.click(screen.getByRole('tab', { name: '차트' }));
            await user.click(screen.getByRole('tab', { name: '주문' }));
            expect(screen.getByTestId('order-summary')).toHaveTextContent(text);
        });
    });

    describe('넓은 화면', () => {
        beforeEach(() => {
            vi.stubGlobal('matchMedia', () => ({
                matches: true,
                addEventListener: () => {},
                removeEventListener: () => {},
            }));
            mockedApi.getQuote.mockResolvedValue(quote({ symbol: 'AAPL', price: 110 }));
        });

        it('차트 옆에 주문칸과 걸어 둔 것이 늘 있다. 주문 탭도, 창도, 아래의 버튼도 없다', async () => {
            renderPage('/trade?symbol=AAPL&view=order');
            expect(await screen.findByTestId('chart')).toBeInTheDocument();
            expect(screen.getByRole('radiogroup', { name: '주문 방식' })).toBeInTheDocument();
            expect(screen.getByRole('tablist', { name: '내 주문' })).toBeInTheDocument();
            expect(screen.queryByRole('tab', { name: '주문' })).not.toBeInTheDocument();
            expect(screen.getAllByRole('button', { name: '매수' })).toHaveLength(1);
        });

        it('차트에서 고른 가격은 옆의 주문칸에 들어간다. 손절은 그 자리에서 걸고 닫는다', async () => {
            const user = renderPage('/trade?symbol=AAPL');
            await waitFor(() => expect(screen.getByTestId('chart')).toHaveTextContent('AAPL:110'));
            await user.click(screen.getByRole('button', { name: 'sell 130' }));
            noPopup();
            expect(screen.getByRole('radio', { name: '매도' })).toBeChecked();
            expect(screen.getByRole('textbox', { name: '가격' })).toHaveValue('130.00');
            const exit = () => screen.queryByRole('region', { name: '손절, 익절' });
            await user.click(screen.getByRole('button', { name: 'stop 90' }));
            expect(exit()).toHaveTextContent('90.00/');
            await user.click(within(exit()!).getByRole('button', { name: '닫기' }));
            expect(exit()).not.toBeInTheDocument();
            await user.click(screen.getByRole('button', { name: 'stop 90' }));
            await user.click(screen.getByRole('button', { name: '걸기' }));
            expect(exit()).not.toBeInTheDocument();
            expect(screen.getByText('걸었습니다.')).toBeInTheDocument();
        });

        describe('worst: 차트에서 고른 것이 매수면 주문칸도 매수다. 반대로 채워지면 두 번 눌러 판다', () => {
            const summary = () => screen.getByTestId('order-summary');
            const start = async () => {
                const user = renderPage('/trade?symbol=AAPL');
                await waitFor(() => expect(summary()).toHaveTextContent('시장가 매수'));
                return user;
            };
            const closeExit = (user: ReturnType<typeof renderPage>) =>
                user.click(
                    within(screen.getByRole('region', { name: '손절, 익절' })).getByRole('button', {
                        name: '닫기',
                    }),
                );
            const pickBuy = async (user: ReturnType<typeof renderPage>) => {
                await user.click(screen.getByRole('button', { name: 'buy 90' }));
                expect(summary()).toHaveTextContent('$90.00 지정가 매수');
                expect(screen.getByRole('radio', { name: '매수' })).toBeChecked();
            };

            it('칸을 매도로 바꾸고 계좌를 바꿨다', async () => {
                const user = await start();
                await user.click(screen.getByRole('radio', { name: '매도' }));
                await user.click(screen.getByRole('radio', { name: '지정가' }));
                await user.click(screen.getByRole('radio', { name: /가상계좌/ }));
                // 적던 매도는 앞 계좌의 것이다. 주문칸도 처음으로 돌아간다.
                await waitFor(() => expect(summary()).toHaveTextContent('시장가 매수'));
                expect(url).toContain('account=paper');
                await pickBuy(user);
            });

            it('칸을 매도로 바꾸고 손절 칸을 열었다 닫았다. 적던 매도도 그대로 남아 있다', async () => {
                const user = await start();
                await user.click(screen.getByRole('radio', { name: '매도' }));
                await user.click(screen.getByRole('radio', { name: '지정가' }));
                await user.click(screen.getByRole('button', { name: 'stop 90' }));
                await closeExit(user);
                expect(summary()).toHaveTextContent('$110.00 지정가 매도');
                await pickBuy(user);
            });

            it('앞에서 낸 매도가 늦게 거절됐다', async () => {
                let refuse = (_err: Error) => {};
                mockedApi.placeOrder.mockReturnValue(new Promise((_, reject) => (refuse = reject)));
                const user = await start();
                await user.click(screen.getByRole('radio', { name: '매도' }));
                await user.click(screen.getByRole('button', { name: '매도' }));
                await user.click(screen.getByRole('button', { name: /^한 번 더 누르면/ }));
                await pickBuy(user);
                await user.type(screen.getByRole('textbox', { name: '수량' }), '4');
                refuse(new ApiError(409, '{"error":"거부"}'));
                expect(await screen.findByText('거부')).toBeInTheDocument();
                // 늦은 거절이 새로 적은 것을 덮지 않는다. 손절 칸을 다녀와도 그대로다.
                await user.click(screen.getByRole('button', { name: 'stop 90' }));
                await closeExit(user);
                expect(summary()).toHaveTextContent('AAPL 4주 $90.00 지정가 매수');
                await user.click(screen.getByRole('button', { name: 'buy 130' }));
                expect(summary()).toHaveTextContent('AAPL 4주 $130.00 돌파 매수');
                expect(screen.getByRole('radio', { name: '매수' })).toBeChecked();
            });
        });

        it('결과는 옆의 주문칸이 보여준다. 대기 목록은 그 아래 목록에서 연다', async () => {
            mockedApi.placeOrder.mockResolvedValue({ order: order() });
            const user = renderPage('/trade?symbol=AAPL');
            await waitFor(() =>
                expect(screen.getByTestId('order-summary')).toHaveTextContent('시장가 매수'),
            );
            await user.click(screen.getByRole('button', { name: '매수' }));
            await user.click(screen.getByRole('button', { name: /^한 번 더 누르면/ }));
            expect(await screen.findAllByText('AAPL 2주 매도 주문을 냈습니다.')).toHaveLength(1);
            await user.click(screen.getByRole('tab', { name: '보유' }));
            await user.click(screen.getByRole('button', { name: '대기 목록' }));
            noPopup();
            expect(screen.getByRole('tab', { name: /^대기/, selected: true })).toBeVisible();
        });
    });

    it('창에서 낸 주문은 창을 닫고 결과를 위에 띄운다. 대기로 걸렸으면 거기서 목록으로 간다', async () => {
        mockedApi.placeOrder.mockResolvedValue({ order: order({ symbol: 'NVDA' }) });
        const user = renderPage('/trade?symbol=NVDA&view=analysis');
        await user.click(await screen.findByRole('button', { name: '매수' }));
        await waitFor(() =>
            expect(popup().getByTestId('order-summary')).toHaveTextContent('시장가 매수'),
        );
        await user.click(popup().getByRole('button', { name: '매수' }));
        await user.click(popup().getByRole('button', { name: /^한 번 더 누르면/ }));
        const result = await screen.findByText('NVDA 2주 매도 주문을 냈습니다.');
        noPopup();
        expect(screen.getByRole('tab', { name: '분석', selected: true })).toBeVisible();
        expect(screen.getByRole('tab', { name: '대기', selected: true })).toBeVisible();
        await user.click(screen.getByRole('button', { name: '대기 목록' }));
        expect(result).not.toBeInTheDocument();
        // 아래 목록까지 내려가지 않는다. 보던 화면 위에 뜬다.
        expect(screen.getByRole('dialog', { name: '대기 주문' })).toBeInTheDocument();
    });

    it('차트와 분석을 보다가 걸어 둔 주문을 한 번에 연다. 닫으면 보던 자리다', async () => {
        const waiting = () => screen.queryByRole('button', { name: /^대기 \d+$/ });
        mockedApi.getManualOrders.mockResolvedValue([
            order({ broker: 'paper', symbol: 'NVDA' }),
            // 예약이 증권사에 걸어 둔 주문은 그 예약 한 줄로만 센다.
            order({ id: 2, conditionId: 1 }),
        ]);
        mockedApi.getConditions.mockResolvedValue([
            reservation({ side: 'sell', condition: 'price_gte', state: 'placed' }),
        ]);
        const user = renderPage('/trade?symbol=AAPL&view=analysis');
        await waitFor(() => expect(waiting()).toHaveTextContent('대기 2'));
        await user.click(waiting()!);
        const list = popup().getAllByRole('listitem');
        expect(list.map((li) => li.textContent)).toEqual([
            expect.stringContaining('매도 NVDA 2주$120.00가상계좌'),
            expect.stringContaining('익절 AAPL 1주$90.00 지정가토스에 주문됨'),
        ]);
        await user.click(popup().getByRole('button', { name: '닫기' }));
        noPopup();
        expect(screen.getByTestId('analysis')).toBeInTheDocument();
        // 줄을 누르면 창을 닫고 그 종목을 연다. 이미 보고 있는 종목이어도 닫힌다.
        await user.click(waiting()!);
        await user.click(popup().getByRole('button', { name: 'AAPL 열기' }));
        noPopup();
        await user.click(waiting()!);
        await user.click(popup().getByRole('button', { name: 'NVDA 열기' }));
        noPopup();
        expect(await screen.findByRole('heading', { name: 'NVDA' })).toBeInTheDocument();
        expect(screen.getByRole('radio', { name: /가상계좌/ })).toBeChecked();
    });

    it('worst: 취소의 답이 오기 전에 목록을 닫았으면, 취소하지 못했다는 말을 위에 띄운다', async () => {
        let refuse = (_err: Error) => {};
        mockedApi.cancelOrder.mockReturnValue(new Promise((_, reject) => (refuse = reject)));
        mockedApi.getManualOrders.mockResolvedValue([order()]);
        const user = renderPage('/trade?symbol=AAPL&view=analysis');
        await user.click(await screen.findByRole('button', { name: '대기 1' }));
        await user.click(popup().getByRole('button', { name: 'AAPL 매도 2주 취소' }));
        await user.click(popup().getByRole('button', { name: '닫기' }));
        refuse(new ApiError(502, '{"error":"취소하지 못했습니다: 처리 불가"}'));
        expect(await screen.findByRole('alert')).toHaveTextContent(
            'AAPL 매도: 취소하지 못했습니다: 처리 불가',
        );
    });

    it('worst: 창을 닫은 뒤 온 성공이 앞의 실패를 덮지 않는다. 실패는 직접 닫을 때까지 남는다', async () => {
        let refuse = (_err: Error) => {};
        let accept = (_value: { order: ManualOrder }) => {};
        const buy = order({ id: 2, symbol: 'KO', side: 'buy', limitPrice: '60' });
        mockedApi.cancelOrder
            .mockReturnValueOnce(new Promise((_, reject) => (refuse = reject)))
            .mockReturnValueOnce(new Promise((resolve) => (accept = resolve)));
        mockedApi.getManualOrders.mockResolvedValue([order(), buy]);
        const user = renderPage('/trade?symbol=AAPL&view=analysis');
        await user.click(await screen.findByRole('button', { name: '대기 2' }));
        await user.click(popup().getByRole('button', { name: 'AAPL 매도 2주 취소' }));
        await user.click(popup().getByRole('button', { name: 'KO 매수 2주 취소' }));
        await user.click(popup().getByRole('button', { name: '닫기' }));
        await act(async () => refuse(new ApiError(502, '{"error":"취소하지 못했습니다"}')));
        const resolvedAt = '2026-12-22T15:01:00Z';
        await act(async () => accept({ order: { ...buy, status: 'canceled', resolvedAt } }));
        expect(screen.getByText('KO 2주 매수 주문($60.00)을 취소했습니다.')).toBeInTheDocument();
        const failed = screen.getByRole('alert');
        expect(failed).toHaveTextContent('AAPL 매도: 취소하지 못했습니다');
        await user.click(within(failed.parentElement!).getByRole('button', { name: '닫기' }));
        expect(screen.queryByRole('alert')).not.toBeInTheDocument();
        expect(screen.getByText('KO 2주 매수 주문($60.00)을 취소했습니다.')).toBeInTheDocument();
    });

    it('예약이 증권사에 걸어 둔 매수가 묶은 현금까지 써서 살 수 있다. 직접 건 주문과 다른 계좌의 것은 아니다', async () => {
        const buy = { side: 'buy', limitPrice: '100', quantity: 6, filledQuantity: 1 } as const;
        mockedApi.getManualOrders.mockResolvedValue([
            order({ ...buy, id: 1, symbol: 'MSFT', conditionId: 7 }),
            order({ ...buy, id: 2, conditionId: null }),
            order({ ...buy, id: 3, conditionId: 8, broker: 'paper' }),
            order({ ...buy, id: 4, conditionId: 9, status: 'canceled', resolvedAt: '2026-12-22' }),
        ]);
        const user = renderPage('/trade?symbol=NVDA');
        await user.click(await screen.findByRole('button', { name: '매수' }));
        // 현금 $1,000에 묶인 5주 × $100을 더한다.
        await waitFor(() => expect(popup().getByText('주문 가능 $1,500.00')).toBeInTheDocument());
        expect(popup().getByRole('button', { name: '최대 7주' })).toBeInTheDocument();
    });

    it('걸어 둔 것이 없으면 대기 버튼도 없다', async () => {
        renderPage('/trade?symbol=NVDA');
        await screen.findByRole('button', { name: '매수' });
        expect(screen.queryByRole('button', { name: /^대기/ })).not.toBeInTheDocument();
    });

    it('수량을 적다가 분석을 보려고 창을 닫아도 수량이 남아 있다. 반대 방향이나 다른 종목에는 옮겨 가지 않는다', async () => {
        const user = renderPage('/trade?symbol=AAPL&view=analysis');
        const quantity = () => popup().getByRole('textbox', { name: '수량' });
        const open = async (side: string) =>
            user.click(await screen.findByRole('button', { name: side }));
        const close = () => user.click(popup().getByRole('button', { name: '닫기' }));
        await open('매수');
        await user.type(quantity(), '3');
        await close();
        await open('매도');
        expect(quantity()).toHaveValue('1');
        await close();
        await open('매수');
        expect(quantity()).toHaveValue('3');
        // 나누는 중에 적은 수량도 적은 것이다.
        await user.click(popup().getByRole('radio', { name: '나눠서' }));
        await user.clear(quantity());
        await user.type(quantity(), '8');
        await close();
        await open('매수');
        expect(popup().getByRole('radio', { name: '한 번에' })).toBeChecked();
        expect(quantity()).toHaveValue('8');
        await close();
        // 보던 종목이 바뀌면 처음부터다.
        await user.click(await screen.findByRole('radio', { name: /가상계좌/ }));
        await open('매수');
        expect(quantity()).toHaveValue('1');
    });

    describe('worst: 나간 주문의 수량은 남기지 않는다. 다음 창이 같은 수량으로 시작하면 두 번 산다', () => {
        const send = async (user: ReturnType<typeof renderPage>) => {
            await user.click(await screen.findByRole('button', { name: '매수' }));
            await user.type(popup().getByRole('textbox', { name: '수량' }), '2');
            await user.click(popup().getByRole('button', { name: '매수' }));
            await user.click(popup().getByRole('button', { name: /^한 번 더 누르면/ }));
        };
        const next = async (user: ReturnType<typeof renderPage>) => {
            await user.click(await screen.findByRole('button', { name: '매수' }));
            return popup().getByRole('textbox', { name: '수량' });
        };

        it('주문이 나갔다', async () => {
            mockedApi.placeOrder.mockResolvedValue({
                order: order({ symbol: 'NVDA', side: 'buy' }),
            });
            const user = renderPage('/trade?symbol=NVDA');
            await send(user);
            await screen.findByText('NVDA 2주 매수 주문을 냈습니다.');
            expect(await next(user)).toHaveValue('1');
        });

        it.each([
            ['서버도 결과를 모른다', { error: '확인 못 함', order: { id: 1 } }, '1'],
            ['나가지 않았다', { error: '확인 못 함' }, '2'],
        ])('서버가 502로 답했다: %s', async (_name, body, left) => {
            mockedApi.placeOrder.mockRejectedValue(new ApiError(502, JSON.stringify(body)));
            const user = renderPage('/trade?symbol=NVDA');
            await send(user);
            await popup().findByRole('alert');
            await user.click(popup().getByRole('button', { name: '닫기' }));
            expect(await next(user)).toHaveValue(left);
        });

        it('답을 받지 못했다. 그 창에서 다시 누르는 것은 같은 주문이라 수량이 그대로지만, 닫고 열면 새 주문이다', async () => {
            mockedApi.placeOrder.mockRejectedValue(new TypeError('Failed to fetch'));
            const user = renderPage('/trade?symbol=NVDA');
            await send(user);
            expect(await popup().findByRole('alert')).toHaveTextContent('답을 받지 못했습니다.');
            expect(popup().getByRole('textbox', { name: '수량' })).toHaveValue('2');
            await user.click(popup().getByRole('button', { name: '닫기' }));
            expect(await next(user)).toHaveValue('1');
        });

        it('주문 탭에서 예약을 걸었다', async () => {
            mockedApi.createCondition.mockResolvedValue({
                order: reservation({ symbol: 'NVDA', state: 'placed' }),
            });
            const user = renderPage('/trade?symbol=NVDA&view=order');
            const type = async (name: string, text: string) =>
                user.type(await screen.findByRole('textbox', { name }), text);
            await type('수량', '2');
            await user.click(screen.getByRole('radio', { name: '지정가' }));
            await type('가격', '190');
            await user.click(screen.getByRole('radio', { name: '30일' }));
            const button = () => screen.getByRole('button', { name: /매수 걸기$/ });
            await user.click(button());
            await user.click(button());
            await waitFor(() => expect(mockedApi.createCondition).toHaveBeenCalledOnce());
            await user.click(screen.getByRole('tab', { name: '차트' }));
            expect(await next(user)).toHaveValue('1');
        });

        it('창에서 주문 탭으로 옮겨 낸 뒤 돌아오면, 이미 낸 주문의 방향과 가격이 채워져 있지 않다', async () => {
            mockedApi.placeOrder.mockResolvedValue({ order: order({ symbol: 'AAPL' }) });
            mockedApi.getQuote.mockResolvedValue(quote({ symbol: 'AAPL', price: 110 }));
            const user = renderPage('/trade?symbol=AAPL&view=chart');
            await user.click(await screen.findByRole('button', { name: 'sell 130' }));
            await user.click(screen.getByRole('tab', { name: '주문' }));
            const summary = () => screen.getByTestId('order-summary');
            expect(summary()).toHaveTextContent('$130.00 지정가 매도');
            await user.click(screen.getByRole('button', { name: '매도' }));
            await user.click(screen.getByRole('button', { name: /^한 번 더 누르면/ }));
            expect(await screen.findByRole('status')).toHaveTextContent('주문을 냈습니다');
            await user.click(screen.getByRole('tab', { name: '차트' }));
            await user.click(screen.getByRole('tab', { name: '주문' }));
            expect(summary()).toHaveTextContent('AAPL 1주 시장가 매수');
        });

        it('거절됐으면 나가지 않은 것이다. 닫았다 열어도 수량이 남아 있다', async () => {
            mockedApi.placeOrder.mockResolvedValue({
                order: order({ symbol: 'NVDA', status: 'rejected', rejectReason: 'no-price' }),
            });
            const user = renderPage('/trade?symbol=NVDA');
            await send(user);
            await popup().findByRole('alert');
            await user.click(popup().getByRole('button', { name: '닫기' }));
            expect(await next(user)).toHaveValue('2');
        });
    });

    describe('답이 오기 전이다', () => {
        const sending = async () => {
            let settle!: { ok: (value: unknown) => void; fail: (err: unknown) => void };
            mockedApi.placeOrder.mockReturnValue(
                new Promise((ok, fail) => (settle = { ok: ok as never, fail })),
            );
            const user = renderPage('/trade?symbol=NVDA');
            await user.click(await screen.findByRole('button', { name: '매수' }));
            await user.type(popup().getByRole('textbox', { name: '수량' }), '5');
            await user.click(popup().getByRole('button', { name: '매수' }));
            await user.click(popup().getByRole('button', { name: /^한 번 더 누르면/ }));
            return { user, settle };
        };
        /** 창을 닫았다. */
        const start = async () => {
            const sent = await sending();
            await sent.user.click(popup().getByRole('button', { name: '닫기' }));
            return sent;
        };

        it('worst: 창의 머리에 있는 매수, 매도까지 잠긴다. 창은 닫을 수 있다', async () => {
            const { settle } = await sending();
            const radios = popup().getAllByRole('radio');
            expect(radios.map((radio) => radio.textContent)).toEqual(
                expect.arrayContaining(['매수', '매도', '시장가', '지정가']),
            );
            for (const radio of radios) expect(radio).toBeDisabled();
            expect(popup().getByRole('button', { name: '닫기' })).toBeEnabled();
            await act(async () => settle.fail(new ApiError(409, '{"error":"거부"}')));
            expect(popup().getByRole('radio', { name: '매도' })).toBeEnabled();
            expect(popup().getByRole('textbox', { name: '수량' })).toHaveValue('5');
        });

        it('worst: 그사이 계좌를 바꿨다. 거절된 수량이 다른 계좌의 창에 들어오지 않는다', async () => {
            const { user, settle } = await sending();
            await user.click(screen.getByRole('radio', { name: /가상계좌/ }));
            await act(async () => settle.fail(new ApiError(409, '{"error":"거부"}')));
            await user.click(screen.getByRole('button', { name: '매수' }));
            expect(popup().getByRole('textbox', { name: '수량' })).toHaveValue('1');
        });

        it('worst: 다시 연 창은 1주로 시작하고, 앞 주문의 답을 기다리는 중이라고 말한다', async () => {
            const { user } = await start();
            await user.click(screen.getByRole('button', { name: '매수' }));
            expect(popup().getByRole('textbox', { name: '수량' })).toHaveValue('1');
            expect(popup().getByRole('status')).toHaveTextContent('앞에서 낸 주문의 답을 기다리고');
        });

        it('worst: 앞 주문의 답이 와도, 그사이 열어 적던 매도 창은 닫히지 않는다', async () => {
            const { user, settle } = await start();
            await user.click(screen.getByRole('button', { name: '매도' }));
            await act(async () =>
                settle.ok({ order: order({ symbol: 'NVDA', status: 'filled', side: 'buy' }) }),
            );
            expect(popup().getByRole('radio', { name: '매도' })).toBeChecked();
            expect(screen.getByText(/매수했습니다/)).toBeInTheDocument();
        });

        it.each([
            ['답을 못 받았다', new TypeError('Failed to fetch'), '답을 받지 못했습니다.'],
            ['거절됐다', new ApiError(409, '{"error":"현금이 부족합니다."}'), '현금이 부족합니다.'],
        ])('worst: 실패도 알린다(%s). 직접 닫을 때까지 남는다', async (_name, err, text) => {
            const { user, settle } = await start();
            vi.useFakeTimers({ shouldAdvanceTime: true, now: Date.now() });
            await act(async () => settle.fail(err));
            expect(screen.getByRole('alert')).toHaveTextContent(text);
            await act(() => vi.advanceTimersByTimeAsync(10_000));
            expect(screen.getByRole('alert')).toHaveTextContent(text);
            await user.click(screen.getByRole('button', { name: '닫기' }));
            expect(screen.queryByRole('alert')).not.toBeInTheDocument();
        });
    });

    describe('대기 목록 창', () => {
        const openList = async (user: ReturnType<typeof renderPage>) => {
            await user.click(await screen.findByRole('button', { name: '매수' }));
            await user.click(popup().getByRole('radio', { name: '지정가' }));
            await user.type(popup().getByRole('textbox', { name: '가격' }), '190');
            await user.click(popup().getByRole('radio', { name: '30일' }));
            await user.click(popup().getByRole('button', { name: '매수 걸기' }));
            await user.click(popup().getByRole('button', { name: /^한 번 더 누르면/ }));
            await user.click(await screen.findByRole('button', { name: '대기 목록' }));
            return screen.getByRole('dialog', { name: '대기 주문' });
        };

        it('worst: 목록을 못 읽었으면 "없습니다"라고 하지 않는다. 답을 못 받은 주문이 나갔는지 보러 온 것이다', async () => {
            const user = renderPage('/trade?symbol=NVDA');
            await screen.findByRole('button', { name: '매수' });
            const down = new TypeError('Failed to fetch');
            mockedApi.createCondition.mockRejectedValue(down);
            mockedApi.getConditions.mockRejectedValue(down);
            mockedApi.getManualOrders.mockRejectedValue(down);
            const list = await openList(user);
            await waitFor(() => expect(list).toHaveTextContent('예약을 불러오지 못했습니다.'));
            expect(list).not.toHaveTextContent('대기 중인 주문이 없습니다.');
        });

        it('아직 읽는 중이면 그렇다고 한다', async () => {
            mockedApi.getConditions.mockReturnValue(new Promise(() => {}));
            mockedApi.createCondition.mockResolvedValue({
                order: reservation({ state: 'placed' }),
            });
            const list = await openList(renderPage('/trade?symbol=NVDA'));
            expect(list).toHaveTextContent('불러오는 중…');
            expect(list).not.toHaveTextContent('없습니다');
        });
    });

    it('탭을 오가도 읽던 자리로 돌아온다. 처음 여는 탭과 다른 종목은 종목 머리부터다', async () => {
        const page = document.documentElement;
        const toTop = vi.fn(() => {
            page.scrollTop = 110;
        });
        const original = Element.prototype.scrollIntoView;
        Element.prototype.scrollIntoView = toTop;
        try {
            const user = renderPage('/trade?symbol=AAPL&view=analysis');
            const tab = (name: string) => screen.getByRole('tab', { name });
            await screen.findByTestId('analysis');
            page.scrollTop = 900;
            await user.click(tab('차트'));
            expect(page.scrollTop).toBe(110);
            await user.click(tab('분석'));
            expect(page.scrollTop).toBe(900);
            // 보고 있는 탭을 다시 누르면 위로 올라간다.
            await user.click(tab('분석'));
            expect(page.scrollTop).toBe(110);
            // 계좌와 검색이 보이는 맨 위에서 옮겼으면, 돌아올 때는 차트가 한 화면에 들어오는 자리다.
            page.scrollTop = 0;
            await user.click(tab('차트'));
            await user.click(tab('분석'));
            expect(page.scrollTop).toBe(110);
            page.scrollTop = 900;
            await user.click(tab('차트'));
            await user.type(screen.getByRole('combobox', { name: '종목 검색' }), 'nvda');
            await user.click(await screen.findByRole('option', { name: /NVDA/ }));
            await user.click(tab('분석'));
            expect(page.scrollTop).toBe(110);
        } finally {
            Element.prototype.scrollIntoView = original;
            page.scrollTop = 0;
        }
    });

    it('결과는 잠시 뒤 사라진다. 바로 닫을 수도 있다', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        const user = renderPage('/trade?symbol=AAPL&view=chart');
        const place = async () => {
            await user.click(await screen.findByRole('button', { name: 'stop 90' }));
            await user.click(popup().getByRole('button', { name: '걸기' }));
        };
        await place();
        expect(screen.getByText('걸었습니다.')).toBeInTheDocument();
        await user.click(screen.getByRole('button', { name: '닫기' }));
        expect(screen.queryByText('걸었습니다.')).not.toBeInTheDocument();
        await place();
        await act(() => vi.advanceTimersByTimeAsync(6_100));
        expect(screen.queryByText('걸었습니다.')).not.toBeInTheDocument();
    });

    it('worst: 거절된 주문은 창을 닫지 않는다. 사유를 보고 고칠 수 있어야 한다', async () => {
        mockedApi.placeOrder.mockResolvedValue({
            order: order({
                symbol: 'NVDA',
                status: 'rejected',
                rejectReason: 'insufficient-buying-power',
                resolvedAt: '2026-12-22T15:00:00Z',
            }),
        });
        const user = renderPage('/trade?symbol=NVDA');
        await user.click(await screen.findByRole('button', { name: '매수' }));
        await waitFor(() =>
            expect(popup().getByTestId('order-summary')).toHaveTextContent('시장가 매수'),
        );
        await user.click(popup().getByRole('button', { name: '매수' }));
        await user.click(popup().getByRole('button', { name: /^한 번 더 누르면/ }));
        expect(await popup().findByRole('alert')).toHaveTextContent('주문 가능 금액이 부족');
    });

    it('창에서 샀으면 알림에서 바로 손절, 익절을 건다', async () => {
        const filled = { status: 'filled', filledQuantity: 2, filledPrice: '200' } as const;
        mockedApi.placeOrder.mockResolvedValue({
            order: order({ symbol: 'AAPL', side: 'buy', ...filled }),
        });
        const user = renderPage('/trade?symbol=AAPL&view=analysis');
        await user.click(await screen.findByRole('button', { name: '매수' }));
        await waitFor(() =>
            expect(popup().getByTestId('order-summary')).toHaveTextContent('시장가 매수'),
        );
        await user.click(popup().getByRole('button', { name: '매수' }));
        await user.click(popup().getByRole('button', { name: /^한 번 더 누르면/ }));
        // 다른 계좌나 종목으로 옮기면 그쪽 주식에 걸게 된다. 돌아오면 다시 걸 수 있다.
        const next = () => screen.queryByRole('button', { name: '손절, 익절 걸기' });
        await waitFor(() => expect(next()).toBeInTheDocument());
        await user.click(screen.getByRole('radio', { name: /가상계좌/ }));
        expect(next()).not.toBeInTheDocument();
        await user.click(screen.getByRole('radio', { name: /토스/ }));
        await user.click(next()!);
        expect(popup().getByTestId('stop-target')).toHaveTextContent('toss:AAPL');
        expect(screen.queryByText(/매수했습니다/)).not.toBeInTheDocument();
    });

    it('처음 산 종목은 보유를 다시 읽는 동안 못 읽었다고 하지 않는다', async () => {
        const filled = { status: 'filled', filledQuantity: 2, filledPrice: '200' } as const;
        mockedApi.placeOrder.mockResolvedValue({
            order: order({ symbol: 'NVDA', side: 'buy', ...filled }),
        });
        const user = renderPage('/trade?symbol=NVDA&view=analysis');
        await user.click(await screen.findByRole('button', { name: '매수' }));
        await waitFor(() =>
            expect(popup().getByTestId('order-summary')).toHaveTextContent('시장가 매수'),
        );
        mockedApi.getAccounts.mockReturnValue(new Promise(() => {}));
        await user.click(popup().getByRole('button', { name: '매수' }));
        await user.click(popup().getByRole('button', { name: /^한 번 더 누르면/ }));
        await user.click(await screen.findByRole('button', { name: '손절, 익절 걸기' }));
        expect(popup().getByRole('alert')).toHaveTextContent('보유 수량을 확인하는 중…');
    });

    it('정규장만 스위치는 차트와 분석이 같이 쓰고, 다음에 열어도 그대로다', async () => {
        const user = renderPage('/trade?symbol=NVDA');
        await user.click(await screen.findByRole('button', { name: /^정규장만 true/ }));
        expect(screen.getByRole('button', { name: /^정규장만 false/ })).toBeInTheDocument();
        expect(mockedApi.getChart).toHaveBeenLastCalledWith(
            'NVDA',
            '1Day',
            true,
            expect.anything(),
        );
        await user.click(screen.getByRole('tab', { name: '분석' }));
        expect(screen.getByTestId('analysis')).toHaveTextContent('시간외 포함');
        expect(localStorage.getItem('trade:regular-only')).toBe('off');
    });

    it('앞 종목에서 고른 가격과 방향이 다음 종목의 주문칸에 남지 않는다', async () => {
        const user = renderPage('/trade?symbol=AAPL&view=chart');
        await user.click(await screen.findByRole('button', { name: 'sell 130' }));
        expect(popup().getByRole('radio', { name: '매도' })).toBeChecked();
        await user.type(screen.getByRole('combobox', { name: '종목 검색' }), 'nvda');
        await user.click(await screen.findByRole('option', { name: /NVDA/ }));
        expect(await screen.findByRole('heading', { name: 'NVDA' })).toBeInTheDocument();
        noPopup();
        await user.click(screen.getByRole('tab', { name: '주문' }));
        expect(screen.getByRole('radio', { name: '매수' })).toBeChecked();
        expect(screen.queryByDisplayValue('130.00')).not.toBeInTheDocument();
    });

    it('대기 목록의 줄을 누르면 그 줄의 계좌에서 그 종목을 연다. 보던 탭은 그대로다', async () => {
        mockedApi.getManualOrders.mockResolvedValue([order({ broker: 'paper', symbol: 'NVDA' })]);
        const user = renderPage('/trade?symbol=AAPL&view=news');
        await user.click(await screen.findByRole('button', { name: 'NVDA 열기' }));
        expect(await screen.findByRole('heading', { name: 'NVDA' })).toBeInTheDocument();
        expect(screen.getByRole('radio', { name: /가상계좌/ })).toBeChecked();
        expect(screen.getByTestId('news')).toHaveTextContent('NVDA');
        expect(mockedApi.placeOrder).not.toHaveBeenCalled();
    });

    it('상태 화면의 "주문 내역"으로 오면 내역이 펴져 있다', async () => {
        renderPage('/trade?list=history');
        expect(await screen.findByRole('tab', { name: '내역', selected: true })).toBeVisible();
    });

    it('내 보유의 손절, 익절 줄을 누르면 걸어 둔 것과 거는 칸이 함께 뜬다. 거기서 취소한다', async () => {
        mockedApi.cancelCondition.mockResolvedValue({ order: {} as never });
        mockedApi.getConditions.mockResolvedValue([
            reservation({ id: 7, side: 'sell', triggerPrice: '90', quantity: 3 }),
            reservation({ id: 8, side: 'buy', triggerPrice: '60' }),
        ]);
        const user = renderPage('/trade?symbol=AAPL');
        await user.click(await screen.findByRole('button', { name: '내 3주: 손절 $90.00 수정' }));
        expect(popup().getByTestId('stop-target')).toHaveTextContent(/분석 \d:\//);
        // 매수 예약은 이 창의 것이 아니다.
        const row = popup().getByRole('listitem');
        expect(row).toHaveTextContent('손절 $90.00 시장가 3주');
        // 거기서 고쳐도 같은 가격칸이다. 평단 $100에서 센다.
        await user.click(within(row).getByRole('button', { name: /수정$/ }));
        expect(within(row).getByText('-$30.00 (-10.0%)')).toBeInTheDocument();
        await user.click(within(row).getByRole('button', { name: /닫기$/ }));
        await user.click(within(row).getByRole('button', { name: /취소$/ }));
        expect(mockedApi.cancelCondition).toHaveBeenCalledWith(7);
    });

    it('worst: 익절의 취소가 아직 확정되지 않았으면 그 창에 살아 있는 주문이 "취소 중"으로 남는다', async () => {
        const target = reservation({
            side: 'sell',
            condition: 'price_gte',
            triggerPrice: '120',
            state: 'placed',
            quantity: 3,
        });
        mockedApi.getConditions.mockResolvedValue([target]);
        mockedApi.getManualOrders.mockResolvedValue([order({ conditionId: 1, quantity: 3 })]);
        const canceled = { ...target, status: 'canceled', state: null };
        mockedApi.cancelCondition.mockImplementation(async () => {
            mockedApi.getConditions.mockResolvedValue([canceled]);
            return { order: canceled, pending: true };
        });
        const user = renderPage('/trade?symbol=AAPL');
        await user.click(await screen.findByRole('button', { name: /익절 \$120\.00/ }));
        await user.click(popup().getByRole('button', { name: 'AAPL 익절 3주 취소' }));
        await waitFor(() =>
            expect(popup().getByRole('listitem')).toHaveTextContent(/^익절.*3주.*취소 중$/),
        );
    });

    it('worst: 하나뿐인 익절을 취소하면 그 목록이 사라진다. 결과는 화면 위에 이어 적는다', async () => {
        const target = reservation({ side: 'sell', condition: 'price_gte', triggerPrice: '120' });
        mockedApi.getConditions.mockResolvedValue([target]);
        mockedApi.cancelCondition.mockImplementation(async () => {
            const ended = {
                ...target,
                status: 'canceled',
                state: null,
                resolvedAt: '2026-12-22T15:01:00Z',
            };
            mockedApi.getConditions.mockResolvedValue([ended]);
            return { order: ended, pending: false };
        });
        const user = renderPage('/trade?symbol=AAPL');
        await user.click(await screen.findByRole('button', { name: /익절 \$120\.00/ }));
        await user.click(popup().getByRole('button', { name: /^AAPL 익절 \d+주 취소$/ }));
        expect(await screen.findByText(/익절 예약\(\$120\.00.*\)을 취소했습니다\./)).toBeVisible();
        await waitFor(() => expect(popup().queryByRole('listitem')).not.toBeInTheDocument());
        expect(screen.getByText(/을 취소했습니다\./)).toBeVisible();
    });

    it('매도는 대기 중인 매도와 봇 몫을 뺀 만큼만 팔 수 있다', async () => {
        mockedApi.getManualOrders.mockResolvedValue([order()]);
        const user = renderPage('/trade?symbol=AAPL');
        await user.click(await screen.findByRole('button', { name: '매도' }));
        expect(await popup().findByRole('button', { name: '최대 1주' })).toBeInTheDocument();
    });

    describe('분석에서 주문으로', () => {
        const openWithClient = async () => {
            const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
            mockedApi.getQuote.mockResolvedValue(quote({ symbol: 'AAPL', price: 110 }));
            render(
                <QueryClientProvider client={client}>
                    <MemoryRouter initialEntries={['/trade?symbol=AAPL&view=analysis']}>
                        <TradePage />
                    </MemoryRouter>
                </QueryClientProvider>,
            );
            await waitFor(() => expect(screen.getByTestId('mine')).toHaveTextContent('현재가 110'));
            await humanUser().click(screen.getByRole('button', { name: 'stop' }));
            return client;
        };
        const open = async (path = '/trade?symbol=AAPL&view=analysis') => {
            mockedApi.getQuote.mockResolvedValue(quote({ symbol: 'AAPL', price: 110 }));
            const user = renderPage(path);
            await waitFor(() => expect(screen.getByTestId('mine')).toHaveTextContent('현재가 110'));
            return user;
        };

        it('분석 탭에 내 평단과 걸어 둔 주문을 같이 넘긴다', async () => {
            mockedApi.getManualOrders.mockResolvedValue([order()]);
            mockedApi.getConditions.mockResolvedValue([
                reservation({ side: 'sell', triggerPrice: '90' }),
            ]);
            await open();
            await waitFor(() =>
                expect(screen.getByTestId('mine')).toHaveTextContent(
                    '현재가 110:평단 100:3주:주문 2:매도 true',
                ),
            );
        });

        it('손절과 익절은 보던 화면 위에 그 가격으로 채운 창이 뜬다. 반대쪽도 거기서 적는다', async () => {
            const user = await open();
            noPopup();
            await user.click(screen.getByRole('button', { name: 'stop' }));
            expect(screen.getByRole('dialog', { name: '손절, 익절' })).toBeVisible();
            expect(popup().getByTestId('stop-target')).toHaveTextContent(
                'toss:AAPL:평단 100:현재가 110:최대 3:분석 2:105.00/',
            );
            await user.click(popup().getByRole('button', { name: '익절도' }));
            expect(popup().getByTestId('stop-target')).toHaveTextContent('105.00/120.00');
            await user.click(popup().getByRole('button', { name: '걸기' }));
            // 걸고 나면 분석을 보던 자리 그대로다.
            noPopup();
            expect(screen.getByText('걸었습니다.')).toBeInTheDocument();
            expect(screen.getByRole('tab', { name: '분석', selected: true })).toBeVisible();
        });

        it('매수는 그 가격의 지정가로 채운 창이 뜬다. 주문 탭에는 그 가격이 들어가지 않는다', async () => {
            const user = await open();
            await user.click(screen.getByRole('button', { name: 'buy' }));
            expect(popup().getByRole('radio', { name: '매수' })).toBeChecked();
            expect(popup().getByRole('radio', { name: '지정가' })).toBeChecked();
            expect(popup().getByRole('textbox', { name: '가격' })).toHaveValue('90.00');
            await user.click(popup().getByRole('button', { name: '닫기' }));
            await user.click(screen.getByRole('tab', { name: '주문' }));
            await waitFor(() =>
                expect(screen.getByRole('radio', { name: '시장가' })).toBeChecked(),
            );
        });

        it('주문 탭에도 분석이 낸 가격이 있다', async () => {
            const user = await open();
            await user.click(screen.getByRole('tab', { name: '주문' }));
            expect(await screen.findByRole('button', { name: '지지 $95.00' })).toBeInTheDocument();
        });

        it.each([
            ['buy 90', '매수', '저가 매수', '90.00'],
            ['buy 130', '매수', '돌파 매수', '130.00'],
            ['sell 130', '매도', '익절', '130.00'],
            ['sell 90', '매도', '손절', '90.00'],
        ])(
            '차트에서 고른 가격(%s, 현재가 110)은 주문 창의 %s, %s이다',
            async (picked, side, does, value) => {
                mockedApi.getQuote.mockResolvedValue(quote({ symbol: 'AAPL', price: 110 }));
                const user = renderPage('/trade?symbol=AAPL&view=chart');
                await waitFor(() =>
                    expect(screen.getByTestId('chart')).toHaveTextContent('AAPL:110'),
                );
                await user.click(screen.getByRole('button', { name: picked }));
                expect(popup().getByRole('radio', { name: side })).toBeChecked();
                expect(popup().getByRole('textbox', { name: '가격' })).toHaveValue(value);
                expect(popup().getByTestId('price-role')).toHaveTextContent(does);
            },
        );

        it('차트에서 고른 손절도 같은 창이다. 팔 주식이 있는지도 넘긴다', async () => {
            const user = renderPage('/trade?symbol=AAPL&view=chart');
            await waitFor(() =>
                expect(screen.getByTestId('chart')).toHaveAttribute('data-can-sell', 'true'),
            );
            await user.click(screen.getByRole('button', { name: 'stop 90' }));
            expect(popup().getByTestId('stop-target')).toHaveTextContent('90.00/');
        });

        it('다 팔렸으면 창을 닫는다. 보유를 못 읽은 동안은 닫지 않고 그렇다고 말한다', async () => {
            const client = await openWithClient();
            const read = async (holdings: Account['holdings'], error: string | null = null) => {
                mockedApi.getAccounts.mockResolvedValue([
                    { ...accounts[0]!, holdings, error },
                    accounts[1]!,
                ]);
                await act(() => client.invalidateQueries({ queryKey: ['accounts'] }));
            };
            await read(null, 'toss 503');
            expect(await popup().findByText('보유 수량을 확인하지 못했습니다.')).toBeVisible();
            // 칸이 없는 동안에도 무슨 창인지는 적혀 있다.
            expect(screen.getByRole('dialog')).toHaveTextContent(/^손절, 익절/);
            await read(accounts[0]!.holdings);
            // 적던 가격은 그대로다.
            expect(await popup().findByTestId('stop-target')).toHaveTextContent('105.00/');
            await read([]);
            await waitFor(noPopup);
        });

        it('종목이나 계좌를 바꾸면 적던 손절, 익절은 사라진다', async () => {
            const user = await open();
            await user.click(screen.getByRole('button', { name: 'stop' }));
            await user.click(screen.getByRole('radio', { name: /가상계좌/ }));
            await user.click(screen.getByRole('radio', { name: /토스/ }));
            expect(screen.getByRole('region', { name: '내 보유' })).toBeInTheDocument();
            expect(screen.queryByTestId('stop-target')).not.toBeInTheDocument();
        });

        it('worst: 보유가 없으면 손절과 익절은 아무것도 열지 않는다', async () => {
            const user = await open('/trade?symbol=AAPL&view=analysis&account=paper');
            expect(screen.getByTestId('mine')).toHaveTextContent('평단 null:0주:주문 0:매도 false');
            await user.click(screen.getByRole('button', { name: 'stop' }));
            expect(screen.queryByTestId('stop-target')).not.toBeInTheDocument();
        });

        it('worst: 차트를 못 읽어도 주문은 낼 수 있다. 분석이 낸 가격만 없다', async () => {
            mockedApi.getChart.mockRejectedValue(new ApiError(502, '{"error":"fmp"}'));
            mockedApi.getQuote.mockResolvedValue(quote({ symbol: 'AAPL', price: 110 }));
            renderPage('/trade?symbol=AAPL&view=order');
            await waitFor(() => expect(screen.getByRole('button', { name: '매수' })).toBeEnabled());
            expect(screen.queryByRole('group', { name: '분석이 낸 가격' })).not.toBeInTheDocument();
        });
    });

    it('주문이 대기로 걸리면 아래 목록이 대기를, 체결되면 내역을 보여준다', async () => {
        mockedApi.placeOrder.mockResolvedValueOnce({ order: order({ symbol: 'NVDA' }) });
        const user = renderPage('/trade?symbol=NVDA&view=order');
        const press = async () => {
            await user.click(await screen.findByRole('button', { name: '매수' }));
            await user.click(screen.getByRole('button', { name: '한 번 더 누르면 토스에서 매수' }));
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

    it('worst: 한 번 읽은 뒤에 끊기면 화면을 지우지 않는다. 적던 주문과 취소 버튼이 남는다', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
        render(
            <QueryClientProvider client={client}>
                <MemoryRouter initialEntries={['/trade?symbol=NVDA&view=order']}>
                    <TradePage />
                </MemoryRouter>
            </QueryClientProvider>,
        );
        await screen.findByRole('radio', { name: /토스/ });
        mockedApi.getAccounts.mockRejectedValue(new Error('offline'));
        await act(() => client.invalidateQueries({ queryKey: ['accounts'] }));
        expect(
            await screen.findByText(/연결이 끊겨 계좌를 다시 읽지 못했습니다/),
        ).toBeInTheDocument();
        expect(screen.getByRole('tab', { name: '주문', selected: true })).toBeVisible();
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
