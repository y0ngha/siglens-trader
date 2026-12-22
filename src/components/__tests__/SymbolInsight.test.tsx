import { render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { vi, describe, it, expect, beforeEach } from 'vitest';
import { SymbolAnalysis, SymbolChart } from '../SymbolInsight';
import { api, ApiError, type ChartData } from '@/lib/api';

const lw = vi.hoisted(() => {
    const series = () => ({
        setData: vi.fn(),
        update: vi.fn(),
        priceScale: () => ({ applyOptions: vi.fn() }),
    });
    const state = { added: [] as Array<{ kind: string; api: ReturnType<typeof series> }> };
    const chart = {
        addSeries: vi.fn((kind: string, _options?: Record<string, unknown>) => {
            const added = { kind, api: series() };
            state.added.push(added);
            return added.api;
        }),
        timeScale: () => ({ setVisibleLogicalRange: chart.setRange }),
        setRange: vi.fn(),
        remove: vi.fn(),
        applyOptions: vi.fn(),
    };
    return { state, chart, createChart: vi.fn(() => chart) };
});
vi.mock('lightweight-charts', () => ({
    createChart: lw.createChart,
    CandlestickSeries: 'candles',
    HistogramSeries: 'volume',
    LineSeries: 'line',
    ColorType: { Solid: 'solid' },
}));
vi.mock('@/lib/api', async (orig) => {
    const real = await orig<typeof import('@/lib/api')>();
    return { ...real, api: { getChart: vi.fn() } };
});
const mockedApi = vi.mocked(api);

const bar = (i: number) => ({
    time: 1_700_000_000 + i * 86_400,
    open: 100 + i,
    high: 102 + i,
    low: 99 + i,
    close: 101 + i,
    volume: 1000,
});
const chartData = (over: Partial<ChartData> = {}): ChartData => ({
    symbol: 'NVDA',
    bars: [bar(0), bar(1), bar(2)],
    ma: { '5': [null, 100.5, 101.5], '20': [null, null, null], '200': [null, null, 90] },
    indicators: { rsi14: 28.4, macdHistogram: -0.52, bollingerUpper: 110, bollingerLower: null },
    rule: {
        rsi2: 8.3,
        rsiEntry: 10,
        sma5: 104.2,
        sma200: 90,
        aboveTrend: true,
        entrySignal: true,
    },
    analysis: [],
    ...over,
});

function renderIn(ui: React.ReactElement) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

beforeEach(() => {
    vi.clearAllMocks();
    lw.state.added.length = 0;
    mockedApi.getChart.mockResolvedValue(chartData());
});

describe('SymbolChart', () => {
    it('캔들·거래량·이동평균선 셋을 그린다 — 값이 없는(null) 구간은 선에서 뺀다', async () => {
        renderIn(<SymbolChart symbol="NVDA" livePrice={null} />);
        expect(screen.getByText('차트를 불러오는 중…')).toBeInTheDocument();
        expect(await screen.findByRole('img', { name: '일봉 차트' })).toBeInTheDocument();
        expect(mockedApi.getChart).toHaveBeenCalledWith('NVDA', expect.anything());

        const [candles, volume, ma5, ma20, ma200] = lw.state.added;
        expect(lw.state.added.map((s) => s.kind)).toEqual([
            'candles',
            'volume',
            'line',
            'line',
            'line',
        ]);
        const ohlc = ({ volume: _volume, ...rest }: ReturnType<typeof bar>) => rest;
        expect(candles.api.setData).toHaveBeenCalledWith([bar(0), bar(1), bar(2)].map(ohlc));
        // 거래량 막대는 그날 오른 봉이면 초록, 내린 봉이면 빨강(반투명).
        expect(volume.api.setData).toHaveBeenCalledWith(
            [bar(0), bar(1), bar(2)].map((b) => ({
                time: b.time,
                value: 1000,
                color: '#22c55e80',
            })),
        );
        // 가격축은 천 단위 구분자를 쓴다.
        const priceFormat = lw.chart.addSeries.mock.calls[0]![1]!.priceFormat as {
            formatter: (price: number) => string;
        };
        expect(priceFormat.formatter(1234.5)).toBe('1,234.50');
        expect(ma5.api.setData).toHaveBeenCalledWith([
            { time: bar(1).time, value: 100.5 },
            { time: bar(2).time, value: 101.5 },
        ]);
        expect(ma20.api.setData).toHaveBeenCalledWith([]);
        expect(ma200.api.setData).toHaveBeenCalledWith([{ time: bar(2).time, value: 90 }]);
        expect(screen.getByText(/200일선/)).toBeInTheDocument();
    });

    it('실시간 가격이 마지막 봉의 종가가 되고 고가·저가를 넓힌다', async () => {
        const view = renderIn(<SymbolChart symbol="NVDA" livePrice={120} />);
        await screen.findByRole('img', { name: '일봉 차트' });
        const candles = lw.state.added[0].api;
        await waitFor(() =>
            expect(candles.update).toHaveBeenLastCalledWith({
                time: bar(2).time,
                open: 102,
                high: 120,
                low: 101,
                close: 120,
            }),
        );

        const client = new QueryClient();
        view.rerender(
            <QueryClientProvider client={client}>
                <SymbolChart symbol="NVDA" livePrice={95} />
            </QueryClientProvider>,
        );
        await waitFor(() =>
            expect(lw.state.added.at(-5)!.api.update).toHaveBeenLastCalledWith(
                expect.objectContaining({ high: 104, low: 95, close: 95 }),
            ),
        );
    });

    it('화면에서 사라지면 차트를 지운다', async () => {
        const view = renderIn(<SymbolChart symbol="NVDA" livePrice={null} />);
        await screen.findByRole('img', { name: '일봉 차트' });
        view.unmount();
        expect(lw.chart.remove).toHaveBeenCalled();
    });

    it('worst: 차트를 못 읽으면 사유를 알리고 주문은 막지 않는다고 말한다', async () => {
        mockedApi.getChart.mockRejectedValue(
            new ApiError(502, JSON.stringify({ error: '일봉 조회 실패: FMP 429' })),
        );
        renderIn(<SymbolChart symbol="NVDA" livePrice={null} />);
        const alert = await screen.findByRole('alert');
        expect(alert).toHaveTextContent('일봉 조회 실패: FMP 429');
        expect(alert).toHaveTextContent('주문은 그대로 낼 수 있습니다');
        expect(lw.createChart).not.toHaveBeenCalled();
    });

    it('worst: 알 수 없는 오류도 화면을 깨뜨리지 않는다', async () => {
        mockedApi.getChart.mockRejectedValue(new Error('network'));
        renderIn(<SymbolChart symbol="NVDA" livePrice={null} />);
        expect(await screen.findByRole('alert')).toHaveTextContent('오류');
    });
});

describe('SymbolAnalysis', () => {
    it('지표와 봇 규칙의 판독을 보여준다 — 신호 구간', async () => {
        renderIn(<SymbolAnalysis symbol="NVDA" />);
        expect(await screen.findByRole('heading', { name: 'NVDA 분석' })).toBeInTheDocument();
        expect(screen.getByText('RSI(14)').nextSibling).toHaveTextContent('28.40');
        expect(screen.getByText('MACD 히스토그램').nextSibling).toHaveTextContent('-0.52');
        expect(screen.getByText('볼린저 하단').nextSibling).toHaveTextContent('—');
        expect(screen.getByText(/200일선\(90\.00\) 위/)).toBeInTheDocument();
        expect(screen.getByText(/RSI\(2\) 8\.30/)).toBeInTheDocument();
        expect(screen.getByText(/종목 조건 충족/)).toBeInTheDocument();
        expect(screen.getByText(/저장된 AI 분석이 없습니다/)).toBeInTheDocument();
    });

    it('신호가 아니면 봇이 사지 않는다고 말한다', async () => {
        mockedApi.getChart.mockResolvedValue(
            chartData({
                rule: {
                    rsi2: 64,
                    rsiEntry: 10,
                    sma5: 104.2,
                    sma200: 120,
                    aboveTrend: false,
                    entrySignal: false,
                },
            }),
        );
        renderIn(<SymbolAnalysis symbol="NVDA" />);
        expect(await screen.findByText(/200일선\(120\.00\) 아래/)).toBeInTheDocument();
        expect(screen.getByText(/종목 조건 미충족/)).toBeInTheDocument();
    });

    it('edge: 규칙 판독이 없는 종목(최근 상장)', async () => {
        mockedApi.getChart.mockResolvedValue(chartData({ rule: null }));
        renderIn(<SymbolAnalysis symbol="NVDA" />);
        expect(await screen.findByText(/200개 미만/)).toBeInTheDocument();
    });

    it('저장된 AI 분석: 유형·신호·요약·날짜', async () => {
        mockedApi.getChart.mockResolvedValue(
            chartData({
                analysis: [
                    {
                        type: 'technical',
                        signal: 'bearish',
                        summary: '단기 과매도',
                        analyzedAt: '2026-12-22T15:00:00Z',
                    },
                    { type: 'news', signal: null, summary: null, analyzedAt: null },
                ],
            }),
        );
        renderIn(<SymbolAnalysis symbol="NVDA" />);
        expect(await screen.findByText('기술적 (일봉)')).toBeInTheDocument();
        expect(screen.getByText('약세')).toBeInTheDocument();
        expect(screen.getByText('단기 과매도')).toBeInTheDocument();
        expect(screen.getByText('뉴스')).toBeInTheDocument();
    });

    it('차트를 못 읽었으면 아무것도 그리지 않는다', async () => {
        mockedApi.getChart.mockRejectedValue(new Error('x'));
        const { container } = renderIn(<SymbolAnalysis symbol="NVDA" />);
        await waitFor(() => expect(mockedApi.getChart).toHaveBeenCalled());
        expect(container).toBeEmptyDOMElement();
    });
});
