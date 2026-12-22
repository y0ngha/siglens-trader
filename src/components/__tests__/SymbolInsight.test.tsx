import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { vi, describe, it, expect, beforeEach } from 'vitest';
import { SymbolAnalysis, SymbolChart } from '../SymbolInsight';
import { api, ApiError, type ChartData } from '@/lib/api';

const lw = vi.hoisted(() => {
    const series = () => ({
        setData: vi.fn(),
        update: vi.fn(),
        priceScale: () => ({ applyOptions: vi.fn() }),
        createPriceLine: vi.fn((options: { price: number }) => ({ priceLine: options.price })),
        removePriceLine: vi.fn(),
    });
    const markers = { detach: vi.fn() };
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
        removeSeries: vi.fn(),
        applyOptions: vi.fn(),
    };
    return {
        state,
        chart,
        markers,
        createChart: vi.fn(() => chart),
        createSeriesMarkers: vi.fn((_series: unknown, _markers: unknown[]) => markers),
    };
});
vi.mock('lightweight-charts', () => ({
    createChart: lw.createChart,
    createSeriesMarkers: lw.createSeriesMarkers,
    LineStyle: { Solid: 0, Dashed: 2 },
    CandlestickSeries: 'candles',
    HistogramSeries: 'volume',
    LineSeries: 'line',
    ColorType: { Solid: 'solid' },
}));
vi.mock('@/lib/api', async (orig) => {
    const real = await orig<typeof import('@/lib/api')>();
    return {
        ...real,
        api: { getChart: vi.fn(), triggerAnalysis: vi.fn(), getAnalysisStatus: vi.fn() },
    };
});
const mockedApi = vi.mocked(api);

/** 오늘(ET)의 일봉 시각 — 마지막 봉(bar(2))이 오늘 봉이다. */
const TODAY =
    Date.parse(
        `${new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date())}T00:00:00Z`,
    ) / 1000;
const bar = (i: number) => ({
    time: TODAY + (i - 2) * 86_400,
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
    drawings: { markers: [], lines: [], levels: [], patterns: [], analyzedAt: null },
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
    it('캔들, 거래량, 이동평균선 셋을 그린다. 값이 없는(null) 구간은 선에서 뺀다', async () => {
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

    describe('작도', () => {
        const drawings: ChartData['drawings'] = {
            patterns: ['헤드앤숄더', '엘리어트 파동'],
            markers: [
                { time: bar(1).time, label: '망치형', position: 'below', tone: 'bullish' },
                { time: bar(2).time, label: '하락 장악형', position: 'above', tone: 'bearish' },
                { time: bar(2).time, label: 'N', position: 'above', tone: 'neutral' },
            ],
            lines: [
                {
                    from: { time: bar(0).time, value: 100 },
                    to: { time: bar(2).time, value: 104 },
                    dashed: true,
                    group: 7,
                },
            ],
            levels: [
                { price: 95, label: '지지', kind: 'support' },
                { price: 93, label: '손절', kind: 'stop' },
            ],
            analyzedAt: '2026-12-21T20:45:00.000Z',
        };

        it('선분, 가격선, 캔들 패턴 표식을 차트에 얹는다', async () => {
            mockedApi.getChart.mockResolvedValue(chartData({ drawings }));
            renderIn(<SymbolChart symbol="NVDA" livePrice={null} />);
            await screen.findByRole('button', { name: '작도 끄기' });

            // 캔들·거래량·이동평균 셋 다음이 작도 선이다.
            const candles = lw.state.added[0]!.api;
            const line = lw.state.added[5]!;
            expect(line.kind).toBe('line');
            expect(line.api.setData).toHaveBeenCalledWith([
                { time: bar(0).time, value: 100 },
                { time: bar(2).time, value: 104 },
            ]);
            // 팔레트는 6색 — group 7은 두 번째 색, 점선.
            expect(lw.chart.addSeries.mock.calls[5]![1]).toMatchObject({
                color: '#f59e0b',
                lineStyle: 2,
            });
            expect(candles.createPriceLine.mock.calls.map(([o]) => o)).toEqual([
                expect.objectContaining({ price: 95, title: '지지', color: '#22c55e' }),
                expect.objectContaining({ price: 93, title: '손절', color: '#f97316' }),
            ]);
            expect(lw.createSeriesMarkers).toHaveBeenLastCalledWith(candles, [
                expect.objectContaining({ position: 'belowBar', shape: 'arrowUp', text: '망치형' }),
                expect.objectContaining({ position: 'aboveBar', shape: 'arrowDown' }),
                expect.objectContaining({ position: 'aboveBar', shape: 'circle', text: 'N' }),
            ]);
            // 범례는 그린 종류만, 분석 날짜와 함께.
            expect(screen.getByText('지지')).toBeInTheDocument();
            expect(screen.getByText('손절')).toBeInTheDocument();
            expect(screen.queryByText('목표')).not.toBeInTheDocument();
            expect(screen.getByText(/AI 분석의 것입니다/)).toBeInTheDocument();
            // 선만 보고는 무슨 패턴인지 알 수 없어 이름을 같이 적는다.
            expect(
                screen.getByText(/그려진 작도: 헤드앤숄더, 엘리어트 파동\./),
            ).toBeInTheDocument();
        });

        it('끄면 작도만 지운다. 차트는 다시 만들지 않는다(보던 위치 유지). 다시 켜면 다시 그린다', async () => {
            mockedApi.getChart.mockResolvedValue(chartData({ drawings }));
            renderIn(<SymbolChart symbol="NVDA" livePrice={null} />);
            const user = userEvent.setup();
            await user.click(await screen.findByRole('button', { name: '작도 끄기' }));

            const candles = lw.state.added[0]!.api;
            expect(lw.chart.removeSeries).toHaveBeenCalledWith(lw.state.added[5]!.api);
            expect(candles.removePriceLine).toHaveBeenCalledTimes(2);
            expect(lw.markers.detach).toHaveBeenCalledTimes(1);
            expect(lw.createChart).toHaveBeenCalledTimes(1);
            expect(screen.queryByText('손절')).not.toBeInTheDocument();

            await user.click(screen.getByRole('button', { name: '작도 켜기' }));
            expect(lw.state.added).toHaveLength(7);
            expect(lw.createChart).toHaveBeenCalledTimes(1);
        });

        it('edge: 그릴 것이 없으면 켜고 끄는 버튼도 없다', async () => {
            renderIn(<SymbolChart symbol="NVDA" livePrice={null} />);
            await screen.findByRole('img', { name: '일봉 차트' });
            expect(screen.queryByRole('button', { name: /작도/ })).not.toBeInTheDocument();
            expect(lw.state.added).toHaveLength(5);
        });

        it('worst: 화면을 떠날 때 이미 지워진 차트의 작도를 다시 지우지 않는다', async () => {
            mockedApi.getChart.mockResolvedValue(chartData({ drawings }));
            const view = renderIn(<SymbolChart symbol="NVDA" livePrice={null} />);
            await screen.findByRole('button', { name: '작도 끄기' });
            view.unmount();
            expect(lw.chart.remove).toHaveBeenCalledTimes(1);
            expect(lw.chart.removeSeries).not.toHaveBeenCalled();
            expect(lw.markers.detach).not.toHaveBeenCalled();
        });
    });

    describe('내 평단', () => {
        it('평단을 점선 가격선으로 긋는다. 작도와 무관하게', async () => {
            renderIn(<SymbolChart symbol="NVDA" livePrice={null} avgPrice={98.5} />);
            await screen.findByRole('img', { name: '일봉 차트' });
            const candles = lw.state.added[0]!.api;
            expect(candles.createPriceLine).toHaveBeenCalledTimes(1);
            expect(candles.createPriceLine).toHaveBeenCalledWith(
                expect.objectContaining({ price: 98.5, title: '평단', lineStyle: 2 }),
            );
            expect(screen.getByText(/내 평단 \$98\.50/)).toBeInTheDocument();
        });

        it('평단이 바뀌면(계좌 전환) 옛 선을 지우고 새로 긋는다. 차트는 그대로', async () => {
            const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
            const ui = (avg: number | null) => (
                <QueryClientProvider client={client}>
                    <SymbolChart symbol="NVDA" livePrice={null} avgPrice={avg} />
                </QueryClientProvider>
            );
            const view = render(ui(98.5));
            await screen.findByRole('img', { name: '일봉 차트' });
            const candles = lw.state.added[0]!.api;

            view.rerender(ui(120));
            expect(candles.removePriceLine).toHaveBeenCalledWith({ priceLine: 98.5 });
            expect(candles.createPriceLine).toHaveBeenLastCalledWith(
                expect.objectContaining({ price: 120 }),
            );

            view.rerender(ui(null));
            expect(candles.removePriceLine).toHaveBeenLastCalledWith({ priceLine: 120 });
            expect(candles.createPriceLine).toHaveBeenCalledTimes(2);
            expect(screen.queryByText(/내 평단/)).not.toBeInTheDocument();
            expect(lw.createChart).toHaveBeenCalledTimes(1);
        });

        it('edge: 보유가 없으면 긋지 않는다', async () => {
            renderIn(<SymbolChart symbol="NVDA" livePrice={null} />);
            await screen.findByRole('img', { name: '일봉 차트' });
            expect(lw.state.added[0]!.api.createPriceLine).not.toHaveBeenCalled();
        });
    });

    it('실시간 가격이 마지막 봉의 종가가 되고 고가, 저가를 넓힌다', async () => {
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

    it('봉이 갱신돼도(장중 1분마다) 차트를 다시 만들지 않는다. 데이터만 바꾸고 보던 위치를 둔다', async () => {
        const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
        render(
            <QueryClientProvider client={client}>
                <SymbolChart symbol="NVDA" livePrice={null} />
            </QueryClientProvider>,
        );
        await screen.findByRole('img', { name: '일봉 차트' });
        const candles = lw.state.added[0]!.api;
        expect(candles.setData).toHaveBeenCalledTimes(1);

        const next = { ...bar(2), close: 150, high: 151 };
        mockedApi.getChart.mockResolvedValue(chartData({ bars: [bar(0), bar(1), next] }));
        await client.invalidateQueries();
        await waitFor(() => expect(candles.setData).toHaveBeenCalledTimes(2));
        expect(candles.setData).toHaveBeenLastCalledWith(
            expect.arrayContaining([expect.objectContaining({ close: 150 })]),
        );
        expect(lw.createChart).toHaveBeenCalledTimes(1);
        expect(lw.chart.setRange).toHaveBeenCalledTimes(1);
        expect(lw.state.added).toHaveLength(5);
    });

    it('edge: 마지막 봉이 오늘 것이 아니면 실시간 가격을 넣지 않는다. 어제 봉을 오늘 가격으로 바꾸면 안 된다', async () => {
        mockedApi.getChart.mockResolvedValue(chartData({ bars: [bar(-1), bar(0), bar(1)] }));
        renderIn(<SymbolChart symbol="NVDA" livePrice={120} />);
        await screen.findByRole('img', { name: '일봉 차트' });
        expect(lw.state.added[0]!.api.update).not.toHaveBeenCalled();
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
    it('지표와 봇 규칙의 판독을 보여준다. 신호 구간', async () => {
        renderIn(<SymbolAnalysis symbol="NVDA" />);
        expect(await screen.findByRole('heading', { name: 'NVDA 분석' })).toBeInTheDocument();
        expect(screen.getByText('RSI(14)').nextSibling).toHaveTextContent('28.40');
        expect(screen.getByText('MACD 히스토그램').nextSibling).toHaveTextContent('-0.52');
        expect(screen.getByText('볼린저 하단').nextSibling).toHaveTextContent('-');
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

    it('저장된 AI 분석: 유형, 신호, 요약, 날짜', async () => {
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

    describe('AI 분석 받기', () => {
        const button = () => screen.findByRole('button', { name: 'AI 분석 받기' });

        it('분석을 시작하고, 끝나면 차트를 다시 읽는다(작도가 얹힌다)', async () => {
            const user = userEvent.setup();
            mockedApi.triggerAnalysis.mockResolvedValue({ status: 'running' });
            mockedApi.getAnalysisStatus.mockResolvedValue({ status: 'idle', error: null });
            renderIn(<SymbolAnalysis symbol="NVDA" />);
            await user.click(await button());
            expect(mockedApi.triggerAnalysis).toHaveBeenCalledWith('NVDA', false);
            await waitFor(() => expect(mockedApi.getChart).toHaveBeenCalledTimes(2));
            expect(mockedApi.getAnalysisStatus).toHaveBeenCalledWith('NVDA', expect.anything());
            expect(await button()).toBeEnabled();
            expect(screen.queryByRole('status')).not.toBeInTheDocument();
        });

        it('도는 동안은 버튼이 잠기고 "분석 중…"이다', async () => {
            const user = userEvent.setup();
            mockedApi.triggerAnalysis.mockResolvedValue({ status: 'running' });
            mockedApi.getAnalysisStatus.mockResolvedValue({ status: 'running', error: null });
            renderIn(<SymbolAnalysis symbol="NVDA" />);
            await user.click(await button());
            expect(await screen.findByRole('button', { name: '분석 중…' })).toBeDisabled();
            await waitFor(() => expect(mockedApi.getAnalysisStatus).toHaveBeenCalled());
            expect(mockedApi.getChart).toHaveBeenCalledTimes(1);
        });

        it('분석이 실패하면 사유를 보여준다', async () => {
            const user = userEvent.setup();
            mockedApi.triggerAnalysis.mockResolvedValue({ status: 'running' });
            mockedApi.getAnalysisStatus.mockResolvedValue({ status: 'idle', error: 'usage limit' });
            renderIn(<SymbolAnalysis symbol="NVDA" />);
            await user.click(await button());
            expect(await screen.findByRole('status')).toHaveTextContent('분석 실패: usage limit');
        });

        it('실패 뒤 다시 누르면 앞선 실패를 새 실행의 결과로 읽지 않는다', async () => {
            const user = userEvent.setup();
            mockedApi.triggerAnalysis.mockResolvedValue({ status: 'running' });
            mockedApi.getAnalysisStatus.mockResolvedValueOnce({ status: 'idle', error: 'boom' });
            renderIn(<SymbolAnalysis symbol="NVDA" />);
            await user.click(await button());
            expect(await screen.findByRole('status')).toHaveTextContent('분석 실패: boom');

            mockedApi.getAnalysisStatus.mockResolvedValue({ status: 'running', error: null });
            await user.click(await button());
            expect(await screen.findByRole('button', { name: '분석 중…' })).toBeDisabled();
            await waitFor(() => expect(mockedApi.getAnalysisStatus).toHaveBeenCalledTimes(2));
            expect(screen.queryByRole('status')).not.toBeInTheDocument();
            expect(screen.getByRole('button', { name: '분석 중…' })).toBeDisabled();
        });

        it('방금 받은 분석이 있으면 돌리지 않고 차트만 다시 읽는다. 한 번 더 누르면 재분석한다', async () => {
            const user = userEvent.setup();
            mockedApi.triggerAnalysis.mockResolvedValueOnce({ status: 'fresh' });
            renderIn(<SymbolAnalysis symbol="NVDA" />);
            await user.click(await button());
            expect(mockedApi.triggerAnalysis).toHaveBeenLastCalledWith('NVDA', false);
            expect(await screen.findByRole('status')).toHaveTextContent(
                '방금 받은 분석이 있습니다. 다시 돌리려면 한 번 더 누르세요.',
            );
            expect(mockedApi.getAnalysisStatus).not.toHaveBeenCalled();
            await waitFor(() => expect(mockedApi.getChart).toHaveBeenCalledTimes(2));

            mockedApi.triggerAnalysis.mockResolvedValueOnce({ status: 'running' });
            mockedApi.getAnalysisStatus.mockResolvedValue({ status: 'idle', error: null });
            await user.click(await screen.findByRole('button', { name: '다시 분석' }));
            expect(mockedApi.triggerAnalysis).toHaveBeenLastCalledWith('NVDA', true);
            await waitFor(() => expect(mockedApi.getChart).toHaveBeenCalledTimes(3));
            // 재분석이 끝나면 평소 버튼으로 돌아온다 — 다음 누름은 다시 가드를 거친다.
            expect(await button()).toBeEnabled();
        });

        it('시작이 거부되면 서버의 사유를, 그 밖의 실패는 그대로 보여준다', async () => {
            const user = userEvent.setup();
            mockedApi.triggerAnalysis.mockRejectedValueOnce(
                new ApiError(429, JSON.stringify({ error: '다른 분석이 돌고 있습니다.' })),
            );
            renderIn(<SymbolAnalysis symbol="NVDA" />);
            await user.click(await button());
            expect(await screen.findByRole('status')).toHaveTextContent(
                '다른 분석이 돌고 있습니다.',
            );
            mockedApi.triggerAnalysis.mockRejectedValueOnce(new Error('network'));
            await user.click(await button());
            expect(await screen.findByRole('status')).toHaveTextContent('network');
        });
    });
});
