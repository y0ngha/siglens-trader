import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { vi, describe, it, expect, beforeEach } from 'vitest';
import { SymbolAnalysis, SymbolChart } from '../SymbolInsight';
import { api, ApiError, type ChartData } from '@/lib/api';
import { memoryStorage } from '@/lib/__tests__/memory-storage';

const lw = vi.hoisted(() => {
    const series = () => ({
        setData: vi.fn(),
        update: vi.fn(),
        priceScale: () => ({ applyOptions: vi.fn() }),
        createPriceLine: vi.fn((options: { price: number }) => ({ priceLine: options.price })),
        removePriceLine: vi.fn(),
    });
    const markers = { detach: vi.fn() };
    const state = {
        /** 가격 창의 시리즈(만든 순서). */
        added: [] as Array<{ kind: string; api: ReturnType<typeof series> }>,
        /** 지표 창의 시리즈: RSI, MACD 히스토그램, MACD, 시그널. */
        oscillators: [] as Array<{ kind: string; api: ReturnType<typeof series> }>,
    };
    const panes = [0, 1, 2].map(() => ({ setStretchFactor: vi.fn(), setVisible: vi.fn() }));
    const chart = {
        addSeries: vi.fn((kind: string, _options?: Record<string, unknown>, pane = 0) => {
            const added = { kind, api: series() };
            (pane === 0 ? state.added : state.oscillators).push(added);
            return added.api;
        }),
        panes: () => panes,
        timeScale: () => ({ setVisibleLogicalRange: chart.setRange }),
        setRange: vi.fn(),
        remove: vi.fn(),
        removeSeries: vi.fn(),
        applyOptions: vi.fn(),
    };
    return {
        state,
        chart,
        panes,
        markers,
        createTextWatermark: vi.fn(),
        createChart: vi.fn(() => chart),
        createSeriesMarkers: vi.fn((_series: unknown, _markers: unknown[]) => markers),
    };
});
vi.mock('lightweight-charts', () => ({
    createChart: lw.createChart,
    createSeriesMarkers: lw.createSeriesMarkers,
    createTextWatermark: lw.createTextWatermark,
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
        api: {
            getChart: vi.fn(),
            triggerAnalysis: vi.fn(),
            getAnalysisStatus: vi.fn(),
        },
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
    timeframe: '1Day',
    bars: [bar(0), bar(1), bar(2)],
    ma: { '5': [null, 100.5, 101.5], '20': [null, null, null], '200': [null, null, 90] },
    oscillators: {
        rsi: [null, 45, 28.4],
        macd: [0.1, 0.2, -0.3],
        signal: [0.1, 0.15, 0.22],
        histogram: [0, 0.05, -0.52],
    },
    indicators: { rsi14: 28.4, macdHistogram: -0.52, bollingerUpper: 110, bollingerLower: null },
    rule: {
        rsi2: 8.3,
        rsiEntry: 10,
        sma5: 104.2,
        sma200: 90,
        aboveTrend: true,
        entrySignal: true,
    },
    basic: null,
    analysis: [],
    drawings: { markers: [], lines: [], levels: [], patterns: [], analyzedAt: null },
    ...over,
});

const analysisRow = (
    over: Partial<ChartData['analysis'][number]> = {},
): ChartData['analysis'][number] => ({
    type: 'technical',
    signal: null,
    summary: null,
    analyzedAt: null,
    events: [],
    upcoming: [],
    market: null,
    details: [],
    ...over,
});

function renderIn(ui: React.ReactElement) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

beforeEach(() => {
    vi.clearAllMocks();
    lw.state.added.length = 0;
    lw.state.oscillators.length = 0;
    vi.stubGlobal('localStorage', memoryStorage());
    mockedApi.getChart.mockResolvedValue(chartData());
    mockedApi.getAnalysisStatus.mockReset().mockResolvedValue({ status: 'idle', error: null });
});

describe('SymbolChart', () => {
    describe('지표 창 (RSI, MACD)', () => {
        const open = async () => {
            renderIn(<SymbolChart symbol="NVDA" livePrice={null} />);
            await screen.findByRole('img', { name: /^가격 차트/ });
            return userEvent.setup();
        };
        const visible = () => lw.panes.slice(1).map((p) => p.setVisible.mock.lastCall?.[0]);

        it('가격 차트 아래에 RSI(과매수, 과매도 선과 함께)와 MACD를 그린다. 값이 없는 봉은 뺀다', async () => {
            await open();
            const [rsi, histogram, macd, signal] = lw.state.oscillators.map((s) => s.api);
            const t = (i: number) => bar(i).time;
            expect(rsi.setData).toHaveBeenLastCalledWith([
                { time: t(1), value: 45 },
                { time: t(2), value: 28.4 },
            ]);
            expect(rsi.createPriceLine.mock.calls.map(([o]) => o.price)).toEqual([70, 30]);
            expect(macd.setData.mock.lastCall![0]).toHaveLength(3);
            expect(signal.setData.mock.lastCall![0][2]).toEqual({ time: t(2), value: 0.22 });
            const colors = histogram.setData.mock.lastCall![0].map(
                (p: { color: string }) => p.color,
            );
            expect(colors[1]).not.toBe(colors[2]);
            expect(lw.createTextWatermark).toHaveBeenCalledTimes(2);
            expect(visible()).toEqual([true, true]);
        });

        it.each([
            ['싼 종목이나 짧은 분봉', [0.0034, -0.02, null], 4],
            ['비싼 종목', [-9.89, 0.2, null], 2],
        ])('MACD의 눈금은 값의 크기에 맞춘다: %s', async (_what, macd, precision) => {
            const { oscillators } = chartData();
            mockedApi.getChart.mockResolvedValue(
                chartData({ oscillators: { ...oscillators, macd } }),
            );
            await open();
            const inMacdPane = lw.chart.addSeries.mock.calls.filter(([, , pane]) => pane === 2);
            expect(inMacdPane).toHaveLength(3);
            for (const [, options] of inMacdPane) {
                expect(options).toMatchObject({ priceFormat: { precision } });
            }
        });

        it('하나씩 접고 편다. 다음에 열어도 그대로다. 작도를 꺼도 고를 수 있다', async () => {
            const user = await open();
            await user.click(screen.getByRole('button', { name: 'MACD' }));
            expect(visible()).toEqual([true, false]);
            expect(screen.getByRole('button', { name: 'MACD' })).toHaveAttribute(
                'aria-pressed',
                'false',
            );
            // 접은 만큼 차트의 높이도 준다.
            const chart = screen.getByRole('img', { name: '가격 차트, RSI' });
            expect(chart.style.getPropertyValue('--panes')).toBe('1');
            cleanup();
            lw.state.oscillators.length = 0;
            const again = await open();
            expect(visible()).toEqual([true, false]);
            await again.click(screen.getByRole('button', { name: 'RSI' }));
            await again.click(screen.getByRole('button', { name: 'MACD' }));
            expect(visible()).toEqual([false, true]);
        });

        it('worst: 저장해 둔 값이 깨졌으면 다 편다', async () => {
            localStorage.setItem('trade:panes', '{oops');
            await open();
            expect(visible()).toEqual([true, true]);
        });
    });

    it('캔들, 거래량, 이동평균선 다섯을 그린다. 값이 없는(null) 구간은 선에서 뺀다', async () => {
        renderIn(<SymbolChart symbol="NVDA" livePrice={null} />);
        expect(screen.getByText('차트를 불러오는 중…')).toBeInTheDocument();
        expect(await screen.findByRole('img', { name: /^가격 차트/ })).toBeInTheDocument();
        expect(mockedApi.getChart).toHaveBeenCalledWith('NVDA', '1Day', expect.anything());

        const [candles, volume, ma5, ma20, ma60, ma120, ma200] = lw.state.added;
        expect(lw.state.added.map((s) => s.kind)).toEqual([
            'candles',
            'volume',
            'line',
            'line',
            'line',
            'line',
            'line',
        ]);
        // 단기, 중기, 중장기, 장기 + 봇 규칙의 200일선. 보내지 않은 기간은 빈 선이다.
        expect(ma60.api.setData).toHaveBeenCalledWith([]);
        expect(ma120.api.setData).toHaveBeenCalledWith([]);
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

    describe('시간축', () => {
        it('일곱 시간축을 고를 수 있고, 누르면 고른 값을 알린다. 지금 것은 선택 표시', async () => {
            const onTimeframe = vi.fn();
            renderIn(
                <SymbolChart
                    symbol="NVDA"
                    livePrice={null}
                    timeframe="1Day"
                    onTimeframe={onTimeframe}
                />,
            );
            const picker = await screen.findByRole('radiogroup', { name: '시간축' });
            expect(Array.from(picker.querySelectorAll('button')).map((b) => b.textContent)).toEqual(
                ['5분', '15분', '30분', '1시간', '4시간', '일', '주'],
            );
            expect(screen.getByRole('radio', { name: '일' })).toHaveAttribute(
                'aria-checked',
                'true',
            );
            await userEvent.setup().click(screen.getByRole('radio', { name: '15분' }));
            expect(onTimeframe).toHaveBeenCalledWith('15Min');
        });

        it('분봉: 그 시간축의 봉을 읽고, 시각 축을 켜고, 실시간 가격을 마지막 봉에 넣지 않는다', async () => {
            mockedApi.getChart.mockResolvedValue(chartData({ timeframe: '1Hour' }));
            renderIn(<SymbolChart symbol="NVDA" livePrice={120} timeframe="1Hour" />);
            expect(await screen.findByRole('img', { name: /^가격 차트/ })).toBeInTheDocument();
            expect(mockedApi.getChart).toHaveBeenCalledWith('NVDA', '1Hour', expect.anything());
            const options = (lw.createChart.mock.calls[0] as unknown[])[1] as {
                timeScale: { timeVisible: boolean; tickMarkFormatter: (t: number) => string };
                localization: { timeFormatter: (t: number) => string };
            };
            expect(options.timeScale.timeVisible).toBe(true);
            // 2026-12-22 15:30 UTC = 12-23 00:30 KST.
            const at = Date.UTC(2026, 11, 22, 15, 30) / 1000;
            expect(options.timeScale.tickMarkFormatter(at)).toMatch(/23.*00:30/);
            expect(options.localization.timeFormatter(at)).toMatch(/23.*00:30/);
            expect(lw.state.added[0]!.api.update).not.toHaveBeenCalled();
            // 분봉의 범례는 "일선"이 아니다.
            expect(screen.getByText(/MA200/)).toBeInTheDocument();
            expect(screen.queryByText(/20일선/)).not.toBeInTheDocument();
        });

        it('주봉: 날짜 축 그대로, 범례는 "주선", 실시간 가격은 넣지 않는다', async () => {
            mockedApi.getChart.mockResolvedValue(chartData({ timeframe: '1Week' }));
            renderIn(<SymbolChart symbol="NVDA" livePrice={999} timeframe="1Week" />);
            expect(await screen.findAllByText(/20주선/)).not.toHaveLength(0);
            expect(screen.getByRole('img', { name: /^가격 차트/ })).toBeInTheDocument();
            const last = lw.state.added[0]!.api.setData.mock.calls.at(-1)![0].at(-1);
            expect(last.close).not.toBe(999);
        });

        it('시간축을 바꾸면 차트를 새로 만든다(봉의 간격이 다르다). 못 읽어도 고르는 버튼은 남는다', async () => {
            const view = renderIn(<SymbolChart symbol="NVDA" livePrice={null} timeframe="1Day" />);
            await screen.findByRole('img', { name: /^가격 차트/ });
            mockedApi.getChart.mockRejectedValue(new ApiError(502, '봉이 없습니다'));
            const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
            view.rerender(
                <QueryClientProvider client={client}>
                    <SymbolChart symbol="NVDA" livePrice={null} timeframe="5Min" />
                </QueryClientProvider>,
            );
            expect(await screen.findByRole('alert')).toHaveTextContent(
                '차트를 불러오지 못했습니다',
            );
            expect(screen.getByRole('radio', { name: '5분' })).toHaveAttribute(
                'aria-checked',
                'true',
            );
        });
    });

    describe('작도', () => {
        const drawings: ChartData['drawings'] = {
            patterns: ['헤드앤숄더', '엘리어트 파동'],
            markers: [
                {
                    time: bar(1).time,
                    label: '망치형',
                    position: 'below',
                    tone: 'bullish',
                    layer: '캔들 패턴',
                },
                {
                    time: bar(2).time,
                    label: '하락 장악형',
                    position: 'above',
                    tone: 'bearish',
                    layer: '캔들 패턴',
                },
                {
                    time: bar(2).time,
                    label: 'N',
                    position: 'above',
                    tone: 'neutral',
                    layer: '헤드앤숄더',
                },
            ],
            lines: [
                {
                    from: { time: bar(0).time, value: 100 },
                    to: { time: bar(2).time, value: 104 },
                    dashed: true,
                    group: 7,
                    layer: '헤드앤숄더',
                },
            ],
            levels: [
                { price: 95, label: '지지', kind: 'support', layer: '지지 / 저항' },
                { price: 93, label: '손절', kind: 'stop', layer: '진입 / 손절 / 목표' },
            ],
            analyzedAt: '2026-12-21T20:45:00.000Z',
        };

        it('선분, 가격선, 캔들 패턴 표식을 차트에 얹는다', async () => {
            mockedApi.getChart.mockResolvedValue(chartData({ drawings }));
            renderIn(<SymbolChart symbol="NVDA" livePrice={null} />);
            await screen.findByRole('button', { name: '작도 끄기' });

            // 캔들·거래량·이동평균 셋 다음이 작도 선이다.
            const candles = lw.state.added[0]!.api;
            const line = lw.state.added[7]!;
            expect(line.kind).toBe('line');
            expect(line.api.setData).toHaveBeenCalledWith([
                { time: bar(0).time, value: 100 },
                { time: bar(2).time, value: 104 },
            ]);
            // 팔레트는 6색 — group 7은 두 번째 색, 점선.
            const inPricePane = lw.chart.addSeries.mock.calls.filter(([, , pane]) => !pane);
            expect(inPricePane[7]![1]).toMatchObject({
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
            expect(screen.getByText(/AI 분석 기준입니다/)).toBeInTheDocument();
            // 선만 보고는 무슨 패턴인지 알 수 없어 이름을 단추로 적는다(그린 순서대로).
            const chips = screen.getByRole('group', { name: '지표와 작도 고르기' });
            expect(Array.from(chips.querySelectorAll('button')).map((b) => b.textContent)).toEqual([
                'RSI',
                'MACD',
                '헤드앤숄더',
                '지지 / 저항',
                '진입 / 손절 / 목표',
                '캔들 패턴',
            ]);
        });

        it('작도를 하나씩 끄고 켠다: 끈 것만 지우고 나머지는 남긴다. 차트는 다시 만들지 않는다', async () => {
            mockedApi.getChart.mockResolvedValue(chartData({ drawings }));
            renderIn(<SymbolChart symbol="NVDA" livePrice={null} />);
            const user = userEvent.setup();
            const chip = await screen.findByRole('button', { name: '헤드앤숄더' });
            expect(chip).toHaveAttribute('aria-pressed', 'true');
            const candles = lw.state.added[0]!.api;
            const lineSeries = () => lw.state.added.slice(7);

            await user.click(chip);
            expect(chip).toHaveAttribute('aria-pressed', 'false');
            // 패턴의 선과 글자(N)가 사라지고 캔들 패턴 표식 둘과 가격선은 남는다.
            expect(lw.chart.removeSeries).toHaveBeenCalledWith(lineSeries()[0]!.api);
            expect(lineSeries()).toHaveLength(1);
            expect(lw.createSeriesMarkers.mock.calls.at(-1)![1]).toHaveLength(2);
            expect(candles.createPriceLine).toHaveBeenLastCalledWith(
                expect.objectContaining({ price: 93 }),
            );

            // 가격선 묶음만 끄면 그 선만 빠진다. 범례도 그린 것만.
            await user.click(screen.getByRole('button', { name: '진입 / 손절 / 목표' }));
            expect(screen.queryByText('손절')).not.toBeInTheDocument();
            expect(screen.getByText('지지')).toBeInTheDocument();

            await user.click(chip);
            expect(chip).toHaveAttribute('aria-pressed', 'true');
            expect(lineSeries()).toHaveLength(2);
            expect(lw.createSeriesMarkers.mock.calls.at(-1)![1]).toHaveLength(3);
            expect(lw.createChart).toHaveBeenCalledTimes(1);
        });

        it('작도를 끄면 작도를 고르는 단추도 숨긴다. 묶음 이름이 없는 작도는 기타', async () => {
            mockedApi.getChart.mockResolvedValue(
                chartData({
                    drawings: {
                        ...drawings,
                        levels: [{ price: 95, label: '지지', kind: 'support' }],
                        markers: [],
                        lines: [],
                    },
                }),
            );
            renderIn(<SymbolChart symbol="NVDA" livePrice={null} />);
            const user = userEvent.setup();
            expect(await screen.findByRole('button', { name: '기타' })).toBeInTheDocument();
            await user.click(screen.getByRole('button', { name: '작도 끄기' }));
            // 지표 창은 작도가 아니다. 그 단추는 남는다.
            const chips = screen.getByRole('group', { name: '지표와 작도 고르기' });
            expect(chips).toHaveTextContent(/^RSIMACD$/);
        });

        it('끄면 작도만 지운다. 차트는 다시 만들지 않는다(보던 위치 유지). 다시 켜면 다시 그린다', async () => {
            mockedApi.getChart.mockResolvedValue(chartData({ drawings }));
            renderIn(<SymbolChart symbol="NVDA" livePrice={null} />);
            const user = userEvent.setup();
            await user.click(await screen.findByRole('button', { name: '작도 끄기' }));

            const candles = lw.state.added[0]!.api;
            expect(lw.chart.removeSeries).toHaveBeenCalledWith(lw.state.added[7]!.api);
            expect(candles.removePriceLine).toHaveBeenCalledTimes(2);
            expect(lw.markers.detach).toHaveBeenCalledTimes(1);
            expect(lw.createChart).toHaveBeenCalledTimes(1);
            expect(screen.queryByText('손절')).not.toBeInTheDocument();

            await user.click(screen.getByRole('button', { name: '작도 켜기' }));
            expect(lw.state.added).toHaveLength(9);
            expect(lw.createChart).toHaveBeenCalledTimes(1);
        });

        it('edge: 그릴 것이 없으면 켜고 끄는 버튼도 없다', async () => {
            renderIn(<SymbolChart symbol="NVDA" livePrice={null} />);
            await screen.findByRole('img', { name: /^가격 차트/ });
            expect(screen.queryByRole('button', { name: /작도/ })).not.toBeInTheDocument();
            expect(lw.state.added).toHaveLength(7);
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
            await screen.findByRole('img', { name: /^가격 차트/ });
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
            await screen.findByRole('img', { name: /^가격 차트/ });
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

        it('대기 주문과 예약의 가격을 사는 쪽, 파는 쪽 색으로 긋는다. 작도를 꺼도 남는다', async () => {
            renderIn(
                <SymbolChart
                    symbol="NVDA"
                    livePrice={null}
                    avgPrice={98.5}
                    orderLines={[
                        { price: 95, side: 'buy', text: '매수' },
                        { price: 120, side: 'sell', text: '매도 예약' },
                    ]}
                />,
            );
            await screen.findByRole('img', { name: /^가격 차트/ });
            const lines = lw.state.added[0]!.api.createPriceLine.mock.calls.map(([l]) => l);
            expect(lines).toEqual([
                expect.objectContaining({ price: 98.5, title: '평단' }),
                expect.objectContaining({ price: 95, title: '매수', color: '#22c55e' }),
                expect.objectContaining({ price: 120, title: '매도 예약', color: '#ef4444' }),
            ]);
        });

        it('edge: 보유가 없으면 긋지 않는다', async () => {
            renderIn(<SymbolChart symbol="NVDA" livePrice={null} />);
            await screen.findByRole('img', { name: /^가격 차트/ });
            expect(lw.state.added[0]!.api.createPriceLine).not.toHaveBeenCalled();
        });
    });

    it('실시간 가격이 마지막 봉의 종가가 되고 고가, 저가를 넓힌다', async () => {
        const view = renderIn(<SymbolChart symbol="NVDA" livePrice={120} />);
        await screen.findByRole('img', { name: /^가격 차트/ });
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
            expect(lw.state.added.at(-7)!.api.update).toHaveBeenLastCalledWith(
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
        await screen.findByRole('img', { name: /^가격 차트/ });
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
        expect(lw.state.added).toHaveLength(7);
    });

    it('edge: 마지막 봉이 오늘 것이 아니면 실시간 가격을 넣지 않는다. 어제 봉을 오늘 가격으로 바꾸면 안 된다', async () => {
        mockedApi.getChart.mockResolvedValue(chartData({ bars: [bar(-1), bar(0), bar(1)] }));
        renderIn(<SymbolChart symbol="NVDA" livePrice={120} />);
        await screen.findByRole('img', { name: /^가격 차트/ });
        expect(lw.state.added[0]!.api.update).not.toHaveBeenCalled();
    });

    it('화면에서 사라지면 차트를 지운다', async () => {
        const view = renderIn(<SymbolChart symbol="NVDA" livePrice={null} />);
        await screen.findByRole('img', { name: /^가격 차트/ });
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
        expect(alert).toHaveTextContent('주문은 낼 수 있습니다');
        expect(lw.createChart).not.toHaveBeenCalled();
    });

    it('worst: 알 수 없는 오류도 화면을 깨뜨리지 않는다', async () => {
        mockedApi.getChart.mockRejectedValue(new Error('network'));
        renderIn(<SymbolChart symbol="NVDA" livePrice={null} />);
        expect(await screen.findByRole('alert')).toHaveTextContent('(network)');
    });
});

describe('SymbolAnalysis', () => {
    it('지표와 봇 규칙의 판독을 보여준다. 신호 구간', async () => {
        renderIn(<SymbolAnalysis symbol="NVDA" />);
        await screen.findByRole('heading', { name: '봇의 매수 조건' });
        expect(screen.getByText('RSI(14)').nextSibling).toHaveTextContent('28.40');
        expect(screen.getByText('MACD 히스토그램').nextSibling).toHaveTextContent('-0.52');
        expect(screen.getByText('볼린저 하단').nextSibling).toHaveTextContent('-');
        expect(screen.getByText(/200일선\(90\.00\)보다 높음/)).toBeInTheDocument();
        expect(screen.getByText(/RSI\(2\) 8\.30/)).toBeInTheDocument();
        expect(screen.getByText(/^조건에 맞습니다/)).toBeInTheDocument();
        expect(screen.getByText(/아직 분석이 없습니다/)).toBeInTheDocument();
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
        expect(await screen.findByText(/200일선\(120\.00\)보다 낮음/)).toBeInTheDocument();
        expect(screen.getByText(/조건에 맞지 않아 봇은 매수하지 않습니다/)).toBeInTheDocument();
    });

    it('edge: 규칙 판독이 없는 종목(최근 상장)', async () => {
        mockedApi.getChart.mockResolvedValue(chartData({ rule: null }));
        renderIn(<SymbolAnalysis symbol="NVDA" />);
        expect(await screen.findByText(/200개보다 적어/)).toBeInTheDocument();
    });

    it('AI 분석: 방향, 요약, 시장 대비 등락. 뉴스와 재무 분석이 있으면 같이 보여준다', async () => {
        mockedApi.getChart.mockResolvedValue(
            chartData({
                analysis: [
                    analysisRow({
                        signal: 'bearish',
                        summary: '단기 과매도',
                        analyzedAt: '2026-12-22T15:00:00Z',
                        market: {
                            label: 'S&P 500 (SPY)',
                            trend: 'bullish',
                            relative: [{ sessions: 20, symbolPct: -17.94, benchmarkPct: 0.6 }],
                        },
                    }),
                    analysisRow({ type: 'news', signal: 'bullish', summary: '신제품 수요' }),
                    analysisRow({ type: 'fundamental', signal: 'neutral' }),
                    // 봇의 기록용 리뷰는 매매 화면의 것이 아니다.
                    analysisRow({ type: 'entry_review', summary: '봇 리뷰' }),
                ],
            }),
        );
        renderIn(<SymbolAnalysis symbol="NVDA" />);
        expect(await screen.findByText('약세')).toBeInTheDocument();
        expect(screen.getByText('단기 과매도')).toBeInTheDocument();
        expect(screen.getByText(/시장 S&P 500 \(SPY\) 상승 추세/)).toBeInTheDocument();
        expect(screen.getByText('최근 20일: NVDA -17.9%, 시장 +0.6%')).toBeInTheDocument();
        expect(screen.getByText('뉴스').parentElement).toHaveTextContent('뉴스강세');
        expect(screen.getByText('신제품 수요')).toBeInTheDocument();
        expect(screen.getByText('실적과 재무').parentElement).toHaveTextContent('중립');
        expect(screen.queryByText('봇 리뷰')).not.toBeInTheDocument();
    });

    it('시장의 추세를 모르거나 처음 보는 값이면 있는 대로 보여준다', async () => {
        const market = { label: 'SPY', relative: [] };
        mockedApi.getChart.mockResolvedValue(
            chartData({ analysis: [analysisRow({ market: { ...market, trend: null } })] }),
        );
        const view = renderIn(<SymbolAnalysis symbol="NVDA" />);
        expect(await screen.findByText(/^시장 SPY$/)).toBeInTheDocument();
        view.unmount();
        mockedApi.getChart.mockResolvedValue(
            chartData({ analysis: [analysisRow({ market: { ...market, trend: 'volatile' } })] }),
        );
        renderIn(<SymbolAnalysis symbol="NVDA" />);
        expect(await screen.findByText(/^시장 SPY volatile$/)).toBeInTheDocument();
    });

    it('시간축은 여기서도 고를 수 있다', async () => {
        const onTimeframe = vi.fn();
        renderIn(<SymbolAnalysis symbol="NVDA" onTimeframe={onTimeframe} />);
        await userEvent.setup().click(await screen.findByRole('radio', { name: '4시간' }));
        expect(onTimeframe).toHaveBeenCalledWith('4Hour');
    });

    describe('기본 분석 (AI 없이)', () => {
        const basic = (over: Partial<NonNullable<ChartData['basic']>> = {}) => ({
            trend: 'uptrend' as const,
            ma: { '5': 151.2, '20': 148, '60': 140.5, '120': null },
            maStack: 'bullish' as const,
            structure: {
                swingStructure: 'HH_HL' as const,
                regime: 'trending' as const,
                adx: 31.4,
            },
            volume: { ratio: 1.84, mfi: 62.5, cmf: 0.12 },
            levels: {
                support: [
                    { price: 148, label: 'MA20' },
                    { price: 140.5, label: 'POC' },
                ],
                resistance: [{ price: 155.25, label: 'Pivot R1' }],
            },
            signals: [
                {
                    type: 'golden_cross',
                    label: '골든크로스(50/200)',
                    direction: 'bullish' as const,
                    phase: 'confirmed' as const,
                    time: Date.UTC(2026, 11, 18) / 1000,
                },
                {
                    type: 'rsi_bearish_divergence',
                    label: 'RSI 하락 다이버전스',
                    direction: 'bearish' as const,
                    phase: 'expected' as const,
                    time: Date.UTC(2026, 11, 21) / 1000,
                },
            ],
            ...over,
        });

        it('추세, 배열, 고점과 저점, 장세, 이동평균 넷, 거래량, 가까운 지지와 저항, 최근 신호를 보여준다. 확정 전 신호는 "조짐"', async () => {
            mockedApi.getChart.mockResolvedValue(chartData({ basic: basic() }));
            renderIn(<SymbolAnalysis symbol="NVDA" />);
            expect(await screen.findByText('기본 분석')).toBeInTheDocument();
            expect(screen.getByText('상승')).toBeInTheDocument();
            expect(screen.getByText('평균의 1.8배')).toBeInTheDocument();
            for (const name of ['단기(5)', '중기(20)', '중장기(60)', '장기(120)']) {
                expect(screen.getByText(name)).toBeInTheDocument();
            }
            expect(screen.getByText('151.20')).toBeInTheDocument();
            expect(screen.getByText('정배열')).toBeInTheDocument();
            expect(screen.getByText('높아지는 중')).toBeInTheDocument();
            expect(screen.getByText('추세장 (ADX 31)')).toBeInTheDocument();
            expect(screen.getByText('62.50')).toBeInTheDocument();
            expect(screen.getByText('0.12')).toBeInTheDocument();
            expect(screen.getByText('$148.00 (MA20), $140.50 (POC)')).toBeInTheDocument();
            expect(screen.getByText('$155.25 (Pivot R1)')).toBeInTheDocument();
            const signals = screen.getByRole('list', { name: '최근 신호' });
            expect(signals).toHaveTextContent('골든크로스(50/200)');
            expect(signals).toHaveTextContent('RSI 하락 다이버전스 조짐');
            expect(signals).toHaveTextContent('12. 18.');
        });

        it('edge: 신호가 없고 값을 모르면 빈칸(-)으로 둔다', async () => {
            mockedApi.getChart.mockResolvedValue(
                chartData({
                    basic: basic({
                        trend: 'sideways',
                        maStack: null,
                        structure: { swingStructure: 'mixed', regime: 'ranging', adx: null },
                        volume: { ratio: null, mfi: null, cmf: null },
                        levels: { support: [], resistance: [] },
                        signals: [],
                    }),
                }),
            );
            renderIn(<SymbolAnalysis symbol="NVDA" />);
            expect(await screen.findByText('횡보')).toBeInTheDocument();
            expect(screen.getByText('최근 신호가 없습니다.')).toBeInTheDocument();
            expect(screen.getByText('박스권')).toBeInTheDocument();
            expect(screen.getByText('뚜렷하지 않음')).toBeInTheDocument();
            const support = screen.getByText('가까운 지지').parentElement!;
            expect(support).toHaveTextContent('가까운 지지-');
        });

        it('기본 분석이 없으면(계산 실패) 그 칸만 뺀다', async () => {
            renderIn(<SymbolAnalysis symbol="NVDA" />);
            await screen.findByText(/RSI\(14\)/);
            expect(screen.queryByText('기본 분석')).not.toBeInTheDocument();
        });
    });

    it('분봉에서는 봇 규칙을 보여주지 않는다(일봉 규칙이다). AI 분석도 그 시간축으로 돌린다', async () => {
        mockedApi.getChart.mockResolvedValue(
            chartData({
                timeframe: '1Hour',
                rule: null,
                analysis: [analysisRow({ signal: 'bullish', summary: '1시간봉 요약' })],
            }),
        );
        mockedApi.triggerAnalysis.mockResolvedValue({ status: 'fresh' });
        renderIn(<SymbolAnalysis symbol="NVDA" timeframe="1Hour" />);
        expect(await screen.findByText('1시간봉 요약')).toBeInTheDocument();
        expect(screen.getByRole('radio', { name: '1시간' })).toBeChecked();
        expect(mockedApi.getChart).toHaveBeenCalledWith('NVDA', '1Hour', expect.anything());
        expect(screen.queryByText(/봇의 매수 조건/)).not.toBeInTheDocument();
        await userEvent.setup().click(screen.getByRole('button', { name: '분석 받기' }));
        expect(mockedApi.triggerAnalysis).toHaveBeenCalledWith({
            symbol: 'NVDA',
            type: 'technical',
            timeframe: '1Hour',
            force: false,
        });
    });

    it('AI 분석의 패턴, 캔들, 전략 해석은 접어 두고 누르면 펼친다', async () => {
        mockedApi.getChart.mockResolvedValue(
            chartData({
                analysis: [
                    {
                        ...analysisRow({ signal: 'bullish', summary: '요약' }),
                        details: [
                            {
                                kind: 'pattern',
                                name: '이중 바닥',
                                trend: 'bullish',
                                summary: '넥라인 돌파',
                            },
                            { kind: 'candle', name: '망치형', trend: null, summary: '반전 조짐' },
                            {
                                kind: 'strategy',
                                name: '엘리어트 파동',
                                trend: 'bearish',
                                summary: '5파',
                            },
                        ],
                    },
                ],
            }),
        );
        renderIn(<SymbolAnalysis symbol="NVDA" />);
        const name = await screen.findByText('이중 바닥');
        expect(name.closest('details')).not.toHaveAttribute('open');
        expect(screen.getByText('패턴')).toBeInTheDocument();
        expect(screen.getByText('캔들')).toBeInTheDocument();
        expect(screen.getByText('전략')).toBeInTheDocument();
        expect(screen.getByText('넥라인 돌파')).toBeInTheDocument();
    });

    it('불러오는 중과 실패를 말한다. 시간축과 분석 버튼은 남는다', async () => {
        mockedApi.getChart.mockRejectedValue(new Error('x'));
        renderIn(<SymbolAnalysis symbol="NVDA" />);
        expect(screen.getByText('분석을 불러오는 중…')).toBeInTheDocument();
        expect(await screen.findByRole('alert')).toHaveTextContent('분석을 불러오지 못했습니다.');
        expect(screen.getByRole('button', { name: '분석 받기' })).toBeEnabled();
        expect(screen.getByRole('radiogroup', { name: '시간축' })).toBeInTheDocument();
    });

    describe('AI 분석 받기', () => {
        const button = () => screen.findByRole('button', { name: '분석 받기' });
        const request = (force: boolean) => ({
            symbol: 'NVDA',
            type: 'technical',
            timeframe: '1Day',
            force,
        });

        it('분석을 시작하고, 끝나면 차트를 다시 읽는다(작도가 얹힌다)', async () => {
            const user = userEvent.setup();
            mockedApi.triggerAnalysis.mockResolvedValue({ status: 'running' });
            mockedApi.getAnalysisStatus.mockResolvedValue({ status: 'idle', error: null });
            renderIn(<SymbolAnalysis symbol="NVDA" />);
            await user.click(await button());
            expect(mockedApi.triggerAnalysis).toHaveBeenCalledWith(request(false));
            await waitFor(() => expect(mockedApi.getChart).toHaveBeenCalledTimes(2));
            expect(mockedApi.getAnalysisStatus).toHaveBeenCalledWith(
                'NVDA',
                'technical',
                '1Day',
                expect.anything(),
            );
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
            expect(await screen.findByRole('status')).toHaveTextContent(
                '분석하지 못했습니다: usage limit',
            );
        });

        it('실패 뒤 다시 누르면 앞선 실패를 새 실행의 결과로 읽지 않는다', async () => {
            const user = userEvent.setup();
            mockedApi.triggerAnalysis.mockResolvedValue({ status: 'running' });
            mockedApi.getAnalysisStatus.mockResolvedValue({ status: 'idle', error: 'boom' });
            renderIn(<SymbolAnalysis symbol="NVDA" />);
            await waitFor(() => expect(mockedApi.getAnalysisStatus).toHaveBeenCalledTimes(1));
            // 전에 실패한 기록은 누르기 전에는 말하지 않는다.
            expect(screen.queryByRole('status')).not.toBeInTheDocument();
            await user.click(await button());
            expect(await screen.findByRole('status')).toHaveTextContent(
                '분석하지 못했습니다: boom',
            );

            mockedApi.getAnalysisStatus.mockResolvedValue({ status: 'running', error: null });
            await user.click(await button());
            expect(await screen.findByRole('button', { name: '분석 중…' })).toBeDisabled();
            await waitFor(() => expect(mockedApi.getAnalysisStatus).toHaveBeenCalledTimes(3));
            expect(screen.queryByRole('status')).not.toBeInTheDocument();
            expect(screen.getByRole('button', { name: '분석 중…' })).toBeDisabled();
        });

        it('다른 화면을 보고 돌아왔는데 아직 돌고 있으면 이어서 기다리고, 끝나면 차트를 다시 읽는다', async () => {
            mockedApi.getAnalysisStatus.mockResolvedValue({ status: 'running', error: null });
            renderIn(<SymbolAnalysis symbol="NVDA" />);
            expect(await screen.findByRole('button', { name: '분석 중…' })).toBeDisabled();
            expect(mockedApi.triggerAnalysis).not.toHaveBeenCalled();
            const read = mockedApi.getChart.mock.calls.length;
            mockedApi.getAnalysisStatus.mockResolvedValue({ status: 'idle', error: null });
            await waitFor(
                () => expect(screen.getByRole('button', { name: '분석 받기' })).toBeEnabled(),
                { timeout: 5000 },
            );
            await waitFor(() => expect(mockedApi.getChart).toHaveBeenCalledTimes(read + 1));
        });

        it('방금 받은 분석이 있으면 돌리지 않고 차트만 다시 읽는다. 한 번 더 누르면 재분석한다', async () => {
            const user = userEvent.setup();
            mockedApi.triggerAnalysis.mockResolvedValueOnce({ status: 'fresh' });
            renderIn(<SymbolAnalysis symbol="NVDA" />);
            await user.click(await button());
            expect(mockedApi.triggerAnalysis).toHaveBeenLastCalledWith(request(false));
            expect(await screen.findByRole('status')).toHaveTextContent(
                '30분 안에 받은 분석이 있습니다. 새로 받으려면 한 번 더 누르세요.',
            );
            // 화면을 열 때 물은 한 번뿐이다. 돌지 않는 분석을 기다리지 않는다.
            expect(mockedApi.getAnalysisStatus).toHaveBeenCalledTimes(1);
            await waitFor(() => expect(mockedApi.getChart).toHaveBeenCalledTimes(2));

            mockedApi.triggerAnalysis.mockResolvedValueOnce({ status: 'running' });
            mockedApi.getAnalysisStatus.mockResolvedValue({ status: 'idle', error: null });
            await user.click(await screen.findByRole('button', { name: '새로 받기' }));
            expect(mockedApi.triggerAnalysis).toHaveBeenLastCalledWith(request(true));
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
