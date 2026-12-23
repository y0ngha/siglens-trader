import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useState } from 'react';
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
        // 차트 위에서 10px 내려갈 때마다 1달러 싸진다.
        coordinateToPrice: (y: number) => 110 - y / 10,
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
        timeScale: () => ({
            setVisibleLogicalRange: chart.setRange,
            getVisibleLogicalRange: () => chart.range,
        }),
        range: null as { from: number; to: number } | null,
        setRange: vi.fn((range: { from: number; to: number }) => {
            chart.range = range;
        }),
        subscribeClick: vi.fn(),
        subscribeCrosshairMove: vi.fn(),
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
    CrosshairMode: { Normal: 0 },
    TrackingModeExitMode: { OnTouchEnd: 0 },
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
/** 상태가 이어진 구간. 마지막이 지금이다. */
const runs = (...parts: Array<[string, number]>) => parts.map(([state, bars]) => ({ state, bars }));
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
    indicators: {
        rsi14: 28.4,
        macdHistogram: -0.52,
        bollingerUpper: 110,
        bollingerLower: 90,
    },
    flows: {
        ma: { '5': runs(['below', 6], ['above', 3]), '20': runs(['above', 9], ['below', 2]) },
        trend: runs(['sideways', 8], ['uptrend', 12]),
        maStack: runs(['mixed', 5], ['bullish', 20]),
        macd: runs(['above', 7], ['below', 4]),
        rsi: runs(['neutral', 11], ['oversold', 2]),
        bollinger: runs(['below_lower', 1], ['upper_half', 5]),
        cmf: runs(['below', 12], ['above', 5]),
        mfi: runs(['outflow', 3], ['inflow', 7]),
    },
    rule: {
        rsi2: 8.3,
        rsiEntry: 10,
        sma5: 104.2,
        sma200: 90,
        aboveTrend: true,
        entrySignal: true,
    },
    basic: null,
    levels: [],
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
    return render(ui, {
        wrapper: ({ children }) => (
            <QueryClientProvider client={client}>{children}</QueryClientProvider>
        ),
    });
}

beforeEach(() => {
    vi.clearAllMocks();
    lw.state.added.length = 0;
    lw.state.oscillators.length = 0;
    vi.stubGlobal('localStorage', memoryStorage());
    mockedApi.getChart.mockResolvedValue(chartData());
    mockedApi.getAnalysisStatus.mockReset().mockResolvedValue({ status: 'idle', error: null });
});

type ChartPoint = { point?: { x: number; y: number }; paneIndex?: number };
/** 차트 라이브러리가 부르는 콜백을 대신 부른다. */
const chartEvent = (kind: 'subscribeClick' | 'subscribeCrosshairMove', at: ChartPoint) =>
    act(() => {
        (lw.chart[kind].mock.calls.at(-1)![0] as (p: ChartPoint) => void)(at);
    });
const at = (y: number, paneIndex = 0): ChartPoint => ({ point: { x: 50, y }, paneIndex });

describe('SymbolChart', () => {
    describe('차트에서 고른 가격으로 주문', () => {
        const box = () => screen.queryByRole('group', { name: '고른 가격' });
        const open = async (over: Partial<Parameters<typeof SymbolChart>[0]> = {}) => {
            const onPick = vi.fn();
            const view = renderIn(
                <SymbolChart symbol="NVDA" livePrice={103} canSell onPick={onPick} {...over} />,
            );
            await screen.findByRole('img', { name: /가격 차트/ });
            return { onPick, view, user: userEvent.setup() };
        };
        const buttons = () =>
            within(box()!)
                .getAllByRole('button')
                .map((b) => b.textContent);

        it('현재가 아래를 누르면 매수와 손절, 위를 누르면 매수 예약과 매도와 익절', async () => {
            const { onPick, user } = await open();
            expect(box()).not.toBeInTheDocument();
            chartEvent('subscribeClick', at(120)); // 98달러
            expect(box()).toHaveTextContent('$98.00-4.9%');
            // 같은 가격이라도 주문의 종류가 다르다.
            expect(buttons()).toEqual(['매수 지정가', '손절 30일 예약', '✕']);
            // 고른 가격에 선을 긋는다.
            const candles = lw.state.added[0]!.api;
            expect(candles.createPriceLine).toHaveBeenCalledWith(
                expect.objectContaining({ price: 98, title: '' }),
            );
            await user.click(within(box()!).getByRole('button', { name: /^손절/ }));
            expect(onPick).toHaveBeenLastCalledWith('stop', 98);
            // 누르면 닫힌다.
            expect(box()).not.toBeInTheDocument();

            chartEvent('subscribeClick', at(20)); // 108달러
            expect(buttons()).toEqual(['매수 예약', '매도 지정가', '익절 30일 예약', '✕']);
            await user.click(within(box()!).getByRole('button', { name: /^매도/ }));
            expect(onPick).toHaveBeenLastCalledWith('sell', 108);
        });

        it('길게 눌러 끌다 손을 떼면 그 자리의 가격을 고른다', async () => {
            await open();
            const chart = screen.getByRole('img', { name: /가격 차트/ });
            fireEvent.touchStart(chart);
            chartEvent('subscribeCrosshairMove', at(60));
            chartEvent('subscribeCrosshairMove', at(75));
            expect(box()).not.toBeInTheDocument();
            fireEvent.touchEnd(chart);
            expect(box()).toHaveTextContent('$102.50');
        });

        it('그냥 쓸어 넘기거나 짧게 닿은 것은 고른 것이 아니다', async () => {
            await open();
            const chart = screen.getByRole('img', { name: /가격 차트/ });
            // 지난번에 끌던 자리가 남아 있어도 새로 닿으면 잊는다.
            chartEvent('subscribeCrosshairMove', at(60));
            fireEvent.touchStart(chart);
            fireEvent.touchEnd(chart);
            chartEvent('subscribeCrosshairMove', {});
            fireEvent.touchEnd(chart);
            expect(box()).not.toBeInTheDocument();
        });

        it('RSI와 MACD 창, 0 이하의 가격, 빈 자리는 고르지 않는다', async () => {
            await open();
            chartEvent('subscribeClick', at(20, 1));
            chartEvent('subscribeClick', at(1100)); // 0달러
            chartEvent('subscribeClick', {});
            expect(box()).not.toBeInTheDocument();
        });

        it('팔 주식이 없으면 매수만 할 수 있다. 닫을 수 있다', async () => {
            const { user } = await open({ canSell: false });
            chartEvent('subscribeClick', at(120));
            expect(buttons()).toEqual(['매수 지정가', '✕']);
            await user.click(within(box()!).getByRole('button', { name: '닫기' }));
            expect(box()).not.toBeInTheDocument();
        });

        it('시세를 못 읽었으면 마지막 봉의 종가로 위와 아래를 가른다', async () => {
            await open({ livePrice: null }); // 종가 103
            chartEvent('subscribeClick', at(60)); // 104달러
            expect(buttons()).toContain('매수 예약');
        });

        it('고른 선을 가리지 않게 위에 띄우고, 자리가 없으면 아래에 띄운다', async () => {
            await open();
            chartEvent('subscribeClick', at(120));
            expect(box()!.style.top).toBe('64px');
            chartEvent('subscribeClick', at(20));
            expect(box()!.style.top).toBe('28px');
        });

        it('시간축을 바꾸면 고른 가격은 사라진다. 다른 차트의 자리다', async () => {
            const { view } = await open();
            chartEvent('subscribeClick', at(120));
            mockedApi.getChart.mockResolvedValue(chartData({ timeframe: '1Hour' }));
            const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
            view.rerender(
                <QueryClientProvider client={client}>
                    <SymbolChart symbol="NVDA" timeframe="1Hour" livePrice={103} onPick={vi.fn()} />
                </QueryClientProvider>,
            );
            await screen.findByRole('img', { name: /가격 차트/ });
            expect(box()).not.toBeInTheDocument();
        });

        it('받는 곳이 없으면 고를 수 없고 안내도 하지 않는다', async () => {
            await open({ onPick: undefined });
            chartEvent('subscribeClick', at(120));
            expect(box()).not.toBeInTheDocument();
            expect(screen.queryByText(/그 가격으로 주문/)).not.toBeInTheDocument();
        });
    });

    describe('확대와 축소 버튼', () => {
        const press = async (name: string) =>
            userEvent.setup().click(screen.getByRole('button', { name }));
        const many = () =>
            mockedApi.getChart.mockResolvedValue(
                chartData({ bars: Array.from({ length: 130 }, (_, i) => bar(i - 127)) }),
            );
        const open = async () => {
            many();
            renderIn(<SymbolChart symbol="NVDA" livePrice={null} />);
            await screen.findByRole('group', { name: '차트 확대' });
        };

        it('차트 위에 겹쳐 놓지 않는다. 가격을 고르려던 손가락이 닿는다', async () => {
            await open();
            const buttons = screen.getByRole('group', { name: '차트 확대' });
            expect(buttons).not.toHaveClass('absolute');
            const chart = screen.getByRole('img', { name: /^가격 차트/ });
            expect(chart.compareDocumentPosition(buttons)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
            // 지표를 켜고 끄는 버튼과 한 줄이다.
            expect(buttons.parentElement).toContainElement(
                screen.getByRole('group', { name: '지표' }),
            );
        });

        it('최근 봉을 붙잡고 좁히거나 넓힌다. "처음"은 처음 크기로 되돌린다', async () => {
            await open();
            const first = { from: 70, to: 146 };
            expect(lw.chart.range).toEqual(first);
            await press('확대');
            // 최근 봉(129)에서 왼쪽 59칸, 오른쪽 17칸을 같은 비율로 줄인다.
            expect(lw.chart.range!.from).toBeCloseTo(129 - 59 / 1.5, 6);
            expect(lw.chart.range!.to).toBeCloseTo(129 + 17 / 1.5, 6);
            await press('축소');
            expect(lw.chart.range!.from).toBeCloseTo(70, 6);
            await press('확대');
            await press('처음 크기로');
            expect(lw.chart.range).toEqual(first);
        });

        it('지난 구간을 보고 있으면 화면의 오른쪽 끝을 붙잡는다', async () => {
            await open();
            lw.chart.range = { from: 20, to: 80 };
            await press('확대');
            expect(lw.chart.range).toEqual({ from: 40, to: 80 });
        });

        it('edge: 봉 10개까지만 확대하고, 가진 봉보다 넓게는 축소하지 않는다', async () => {
            await open();
            for (let i = 0; i < 12; i++) await press('확대');
            expect(129 - lw.chart.range!.from).toBeCloseTo(10, 6);
            for (let i = 0; i < 12; i++) await press('축소');
            expect(lw.chart.range!.from).toBeCloseTo(0, 6);
        });

        it('worst: 차트가 아직 보이는 구간을 모르면 아무 일도 하지 않는다', async () => {
            await open();
            lw.chart.range = null;
            const calls = lw.chart.setRange.mock.calls.length;
            await press('확대');
            expect(lw.chart.setRange).toHaveBeenCalledTimes(calls);
        });
    });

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
        expect(mockedApi.getChart).toHaveBeenCalledWith('NVDA', '1Day', false, expect.anything());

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
                color: '#138a4580',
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
            expect(mockedApi.getChart).toHaveBeenCalledWith(
                'NVDA',
                '1Hour',
                false,
                expect.anything(),
            );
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
                color: '#c27803',
                lineStyle: 2,
            });
            expect(candles.createPriceLine.mock.calls.map(([o]) => o)).toEqual([
                expect.objectContaining({ price: 95, title: '지지', color: '#0f7a3d' }),
                expect.objectContaining({ price: 93, title: '손절', color: '#b84a0a' }),
            ]);
            expect(lw.createSeriesMarkers).toHaveBeenLastCalledWith(candles, [
                expect.objectContaining({ position: 'belowBar', shape: 'arrowUp', text: '망치형' }),
                // 같은 봉의 같은 쪽은 하나로 합친다. 겹쳐 찍힌 글자는 읽을 수 없다.
                expect.objectContaining({
                    position: 'aboveBar',
                    shape: 'arrowDown',
                    text: '하락 장악형, N',
                }),
            ]);
            // 범례는 그린 종류만, 분석 날짜와 함께.
            expect(screen.getByText('지지')).toBeInTheDocument();
            // 내가 건 손절로 읽히지 않게 AI의 것이라고 적는다.
            expect(screen.getByText('AI 손절')).toBeInTheDocument();
            expect(screen.queryByText('AI 목표')).not.toBeInTheDocument();
            expect(screen.getByText(/^\(AI 분석 \d+\. \d+\./)).toBeInTheDocument();
            // 선만 보고는 무슨 패턴인지 알 수 없어 이름을 단추로 적는다(그린 순서대로).
            const names = (group: string) =>
                within(screen.getByRole('group', { name: group }))
                    .getAllByRole('button')
                    .map((b) => b.textContent);
            expect(names('지표')).toEqual(['RSI', 'MACD']);
            expect(names('작도')).toEqual([
                '모두 끄기',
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
            const labels = () =>
                (lw.createSeriesMarkers.mock.calls.at(-1)![1] as Array<{ text: string }>).map(
                    (m) => m.text,
                );
            expect(lw.chart.removeSeries).toHaveBeenCalledWith(lineSeries()[0]!.api);
            expect(lineSeries()).toHaveLength(1);
            expect(labels()).toEqual(['망치형', '하락 장악형']);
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
            expect(labels()).toEqual(['망치형', '하락 장악형, N']);
            expect(lw.createChart).toHaveBeenCalledTimes(1);
        });

        it('선마다 견본과 이름: 이동평균 한 줄, 그 아래 점선으로 그은 가격. 작도를 끄면 내 평단만 남는다', async () => {
            mockedApi.getChart.mockResolvedValue(chartData({ drawings }));
            renderIn(<SymbolChart symbol="NVDA" livePrice={null} avgPrice={98.5} />);
            const user = userEvent.setup();
            const off = await screen.findByRole('button', { name: '작도 끄기' });
            const legend = within(screen.getByRole('group', { name: '선 이름' }));
            const [averages, prices] = legend
                .getAllByRole('list')
                .map((list) => within(list).getAllByRole('listitem'));
            const text = (items: HTMLElement[]) => items.map((li) => li.textContent);
            expect(text(averages!)).toEqual(['5일선', '20일선', '60일선', '120일선', '200일선']);
            expect(text(prices!)).toEqual(['내 평단 $98.50', '지지', 'AI 손절']);
            // 글자로 그린 점선은 아이폰에서 보이지 않는다. 견본은 막대다.
            for (const item of [...averages!, ...prices!]) {
                expect(item.querySelector('[aria-hidden="true"]')).toHaveClass('h-[3px]');
            }
            await user.click(off);
            expect(text(legend.getAllByRole('listitem')).slice(5)).toEqual(['내 평단 $98.50']);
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
            expect(screen.getByRole('group', { name: '작도' })).toHaveTextContent(
                /^작도 모두 켜기$/,
            );
            // 지표 창은 작도가 아니다. 그 단추는 남는다.
            expect(screen.getByRole('group', { name: '지표' })).toHaveTextContent(/^지표RSIMACD$/);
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

    describe('정규장만 보기', () => {
        it('끄면 시간외까지 그린 차트를 새로 읽는다. 오늘의 일봉은 지금 거래되는 가격을 따른다', async () => {
            const chart = (regularOnly: boolean, onRegularOnly = vi.fn()) => (
                <SymbolChart
                    symbol="NVDA"
                    regularOnly={regularOnly}
                    onRegularOnly={onRegularOnly}
                    livePrice={120}
                    regularPrice={103}
                />
            );
            const onRegularOnly = vi.fn();
            const view = renderIn(chart(true, onRegularOnly));
            await screen.findByRole('img', { name: /^가격 차트/ });
            const lastClose = () =>
                lw.state.added.filter((a) => a.kind === 'candles').at(-1)!.api.update.mock
                    .lastCall?.[0].close;
            // 정규장만 보면 시간외 가격을 오늘 봉에 넣지 않는다.
            await waitFor(() => expect(lastClose()).toBe(103));
            await userEvent.setup().click(screen.getByRole('button', { name: /^정규장만/ }));
            expect(onRegularOnly).toHaveBeenCalledWith(false);
            view.unmount();
            renderIn(chart(false));
            await screen.findByRole('img', { name: /^가격 차트/ });
            expect(mockedApi.getChart).toHaveBeenLastCalledWith(
                'NVDA',
                '1Day',
                true,
                expect.anything(),
            );
            await waitFor(() => expect(lastClose()).toBe(120));
        });
    });

    it('폰에서는 지지와 저항의 이름표를 가까운 것 하나씩만 붙인다. 선은 다 긋는다', async () => {
        const level = (
            price: number,
            kind: 'support' | 'resistance' | 'target',
            label: string,
        ) => ({
            price,
            kind,
            label,
        });
        mockedApi.getChart.mockResolvedValue(
            chartData({
                drawings: {
                    ...chartData().drawings,
                    levels: [
                        level(98, 'support', '지지'),
                        level(95, 'support', '지지'),
                        level(110, 'resistance', '저항'),
                        level(115, 'resistance', '저항'),
                        level(120, 'target', '목표'),
                    ],
                },
            }),
        );
        const titles = async (width: number, avgPrice: number | null = null) => {
            lw.state.added.length = 0;
            const spy = vi
                .spyOn(HTMLElement.prototype, 'clientWidth', 'get')
                .mockReturnValue(width);
            const view = renderIn(
                <SymbolChart symbol="NVDA" livePrice={null} avgPrice={avgPrice} />,
            );
            await screen.findByRole('button', { name: '작도 끄기' });
            const lines = lw.state.added[0]!.api.createPriceLine.mock.calls.map(([o]) => o);
            view.unmount();
            spy.mockRestore();
            return lines.map((l) => [l.price, (l as { title?: string }).title]);
        };
        expect(await titles(393)).toEqual([
            [98, '지지'],
            [95, ''],
            [110, '저항'],
            [115, ''],
            [120, '목표'],
        ]);
        // 내 평단 바로 옆의 이름표는 뺀다. 서로를 밀어 제 가격에서 벗어난다.
        expect((await titles(393, 119.5)).slice(-2)).toEqual([
            [120, ''],
            [119.5, '평단'],
        ]);
        expect((await titles(900)).every(([, title]) => title !== '')).toBe(true);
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

        it('대기 주문과 예약의 가격도 평단처럼 글자색 선이다. 지지의 초록, 저항의 빨강과 섞이지 않는다', async () => {
            renderIn(
                <SymbolChart
                    symbol="NVDA"
                    livePrice={null}
                    avgPrice={98.5}
                    orderLines={[
                        { price: 95, side: 'buy', text: '매수', quantity: 1 },
                        { price: 120, side: 'sell', text: '매도 예약', quantity: 1 },
                    ]}
                />,
            );
            await screen.findByRole('img', { name: /^가격 차트/ });
            const lines = lw.state.added[0]!.api.createPriceLine.mock.calls.map(([l]) => l);
            expect(lines).toEqual([
                expect.objectContaining({ price: 98.5, title: '평단' }),
                expect.objectContaining({ price: 95, title: '매수', color: '#191b1f' }),
                expect.objectContaining({ price: 120, title: '매도 예약', color: '#191b1f' }),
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

    it('worst: 차트를 못 읽으면 사유를 알린다', async () => {
        mockedApi.getChart.mockRejectedValue(
            new ApiError(502, JSON.stringify({ error: '일봉 조회 실패: FMP 429' })),
        );
        renderIn(<SymbolChart symbol="NVDA" livePrice={null} />);
        const alert = await screen.findByRole('alert');
        expect(alert).toHaveTextContent('일봉 조회 실패: FMP 429');
        expect(lw.createChart).not.toHaveBeenCalled();
    });

    it('worst: 알 수 없는 오류도 화면을 깨뜨리지 않는다', async () => {
        mockedApi.getChart.mockRejectedValue(new Error('network'));
        renderIn(<SymbolChart symbol="NVDA" livePrice={null} />);
        expect(await screen.findByRole('alert')).toHaveTextContent('(network)');
    });
});

/** 판독 한 줄: 이름, 상태, 며칠째, 숫자, 이전 상태가 붙는다("RSI과매도2일째28.4이전 중립 11일"). */
const tile = (name: string) => screen.getByText(name, { selector: 'dt' }).parentElement;

describe('SymbolAnalysis', () => {
    it('지표는 말이 먼저고 숫자가 뒤다. 봇 규칙의 판독도 보여준다', async () => {
        renderIn(<SymbolAnalysis symbol="NVDA" />);
        await screen.findByRole('heading', { name: '봇의 매수 조건' });
        expect(tile('RSI')).toHaveTextContent(/^RSI과매도2일째28\.4이전 중립 11일$/);
        expect(tile('MACD')).toHaveTextContent(/^MACD약세4일째-0\.52이전 강세 7일$/);
        expect(tile('볼린저')).toHaveTextContent(
            /^볼린저중심선 위5일째90\.00 ~ 110\.00이전 하단 이탈 1일$/,
        );
        // 띠는 색으로만 읽히지 않는다.
        expect(
            screen.getByRole('img', { name: 'RSI의 흐름: 중립 11일, 과매도 2일' }),
        ).toBeVisible();
        expect(screen.getByText(/200일선\(90\.00\)보다 높음/)).toBeInTheDocument();
        expect(screen.getByText(/RSI\(2\) 8\.30/)).toBeInTheDocument();
        expect(screen.getByText(/^종목 조건에 맞습니다/)).toBeInTheDocument();
    });

    it('조건에 맞지 않으면 어느 것이 맞지 않는지만 적는다', async () => {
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
        expect(screen.getByText(/10보다 낮아야 함/)).toBeInTheDocument();
        expect(screen.queryByText(/조건에 맞습니다/)).not.toBeInTheDocument();
    });

    it('감시 종목이 아니면 조건이 맞아도 봇은 사지 않는다고, 지수 ETF면 다른 규칙이라고 말한다', async () => {
        const rule = chartData().rule!;
        const show = async (over: Partial<NonNullable<ChartData['rule']>>) => {
            mockedApi.getChart.mockResolvedValue(chartData({ rule: { ...rule, ...over } }));
            const view = renderIn(<SymbolAnalysis symbol="NVDA" />);
            const heading = await screen.findByRole('heading', { name: '봇의 매수 조건' });
            const text = heading.closest('section')!.textContent;
            view.unmount();
            return text;
        };
        expect(await show({ watched: false })).toContain('봇의 감시 종목이 아닙니다.');
        // 못 읽었으면 아니라고 하지 않는다.
        expect(await show({ watched: null })).toContain('조건에 맞습니다.');
        const index = await show({ byIndex: true });
        expect(index).toContain('지수 규칙으로 매매합니다.');
        // RSI(2) 규칙의 판독 숫자는 보여주지 않는다.
        expect(index).not.toContain('보다 낮아야 함');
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
        const summary = await screen.findByText('단기 과매도');
        expect(summary.previousSibling).toHaveTextContent(/^약세/);
        await userEvent.setup().click(screen.getByRole('button', { name: '더 보기' }));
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
        const user = userEvent.setup();
        const view = renderIn(<SymbolAnalysis symbol="NVDA" />);
        await user.click(await screen.findByRole('button', { name: '더 보기' }));
        expect(screen.getByText(/^시장 SPY$/)).toBeInTheDocument();
        view.unmount();
        mockedApi.getChart.mockResolvedValue(
            chartData({ analysis: [analysisRow({ market: { ...market, trend: 'volatile' } })] }),
        );
        renderIn(<SymbolAnalysis symbol="NVDA" />);
        await user.click(await screen.findByRole('button', { name: '더 보기' }));
        expect(screen.getByText(/^시장 SPY volatile$/)).toBeInTheDocument();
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

        it('이동평균 넷, 추세와 배열, 고점과 저점, 매집과 자금 흐름, 거래량을 말로 보여준다', async () => {
            mockedApi.getChart.mockResolvedValue(
                chartData({ basic: basic({ ma: { '5': 100.2, '20': 105, '120': null } }) }),
            );
            renderIn(<SymbolAnalysis symbol="NVDA" />);
            await waitFor(() =>
                expect(tile('단기')).toHaveTextContent(/^단기강세3일째5일선 100\.20이전 약세 6일$/),
            );
            expect(tile('중기')).toHaveTextContent(/^중기약세2일째20일선 105\.00이전 강세 9일$/);
            // 봉이 모자라 모르는 기간은 이력도 숫자도 없다.
            expect(tile('장기')).toHaveTextContent(/^장기-$/);
            expect(tile('방향')).toHaveTextContent(/^방향상승12일째ADX 31이전 횡보 8일$/);
            expect(tile('이평 배열')).toHaveTextContent(/^이평 배열정배열20일째이전 혼조 5일$/);
            expect(tile('고점, 저점')).toHaveTextContent(/높아지는 중$/);
            expect(tile('매집, 분산')).toHaveTextContent(
                /^매집, 분산매집 중5일째CMF 0\.12이전 분산 12일$/,
            );
            expect(tile('자금 흐름')).toHaveTextContent(
                /^자금 흐름유입 중7일째MFI 62\.5이전 유출 3일$/,
            );
            expect(screen.getByText('최근 60일')).toBeInTheDocument();
            expect(tile('거래량')).toHaveTextContent(/^거래량많음끝난 봉, 평균의 1\.8배$/);
            // 방향은 색으로도 읽힌다.
            expect(screen.getByText('매집 중')).toHaveClass('text-green-400');
            expect(screen.getByText('과매도')).toHaveClass('text-yellow-400');
        });

        it('최근 신호: 강세와 약세를 먼저 적는다. 확정 전이면 "조짐"', async () => {
            mockedApi.getChart.mockResolvedValue(chartData({ basic: basic() }));
            renderIn(<SymbolAnalysis symbol="NVDA" />);
            const signals = await screen.findByRole('list', { name: '최근 신호' });
            const rows = within(signals).getAllByRole('listitem');
            expect(rows[0]).toHaveTextContent('강세골든크로스(50/200)12. 18.');
            expect(rows[1]).toHaveTextContent('약세 조짐RSI 하락 다이버전스12. 21.');
        });

        it('분봉의 신호는 시각까지 적는다. 같은 날의 신호를 날짜로는 가를 수 없다', async () => {
            mockedApi.getChart.mockResolvedValue(
                chartData({ timeframe: '5Min', rule: null, basic: basic() }),
            );
            renderIn(<SymbolAnalysis symbol="NVDA" timeframe="5Min" />);
            const signals = await screen.findByRole('list', { name: '최근 신호' });
            expect(signals).toHaveTextContent(/12\. 18\. \d{2}:\d{2}/);
            expect(tile('단기')).toHaveTextContent('3봉째MA5');
            expect(screen.getByText('최근 60봉')).toBeInTheDocument();
        });

        it('edge: 신호가 없으면 그렇게 말하고, 모르는 값은 "-"다', async () => {
            mockedApi.getChart.mockResolvedValue(
                chartData({
                    flows: {
                        ...chartData().flows,
                        trend: runs(['sideways', 3]),
                        maStack: [],
                        cmf: [],
                        mfi: [],
                    },
                    basic: basic({
                        trend: 'sideways',
                        maStack: null,
                        structure: { swingStructure: 'mixed', regime: 'ranging', adx: null },
                        volume: { ratio: null, mfi: null, cmf: null },
                        signals: [],
                    }),
                }),
            );
            renderIn(<SymbolAnalysis symbol="NVDA" />);
            expect(await screen.findByText('최근 신호가 없습니다.')).toBeInTheDocument();
            expect(tile('방향')).toHaveTextContent(/^방향횡보3일째$/);
            for (const name of ['이평 배열', '매집, 분산', '자금 흐름', '거래량']) {
                expect(tile(name)).toHaveTextContent(new RegExp(`^${name}-$`));
            }
        });

        it('worst: 기본 분석의 계산이 실패해도 지표와 가격표는 남는다', async () => {
            mockedApi.getChart.mockResolvedValue(
                chartData({ levels: [{ price: 98, kind: 'support', note: 'MA20' }] }),
            );
            renderIn(<SymbolAnalysis symbol="NVDA" />);
            await waitFor(() => expect(tile('RSI')).toHaveTextContent('과매도'));
            expect(screen.queryByText('방향', { selector: 'dt' })).not.toBeInTheDocument();
            expect(screen.queryByText('최근 신호')).not.toBeInTheDocument();
            expect(screen.getByRole('list', { name: '지지와 저항' })).toHaveTextContent('$98.00');
        });
    });

    describe('정규장만 보기', () => {
        const toggle = () => screen.getByRole('button', { name: /^정규장만/ });
        function Switchable({ start = true }: { start?: boolean }) {
            const [on, setOn] = useState(start);
            return <SymbolAnalysis symbol="NVDA" regularOnly={on} onRegularOnly={setOn} />;
        }

        it('켜져 있으면 정규장만 읽는다. 끄면 기본 분석도 AI 분석도 시간외까지 본다', async () => {
            mockedApi.getChart.mockImplementation(async (_s, _t, extended) =>
                chartData({ extended }),
            );
            mockedApi.triggerAnalysis.mockResolvedValue({ status: 'fresh' });
            renderIn(<Switchable />);
            await screen.findByRole('heading', { name: '기본 분석' });
            expect(toggle()).toHaveAttribute('aria-pressed', 'true');
            expect(toggle()).toHaveTextContent('정규장만 ON');
            const user = userEvent.setup();
            await user.click(toggle());
            expect(toggle()).toHaveTextContent('정규장만 OFF');
            await waitFor(() =>
                expect(mockedApi.getChart).toHaveBeenLastCalledWith(
                    'NVDA',
                    '1Day',
                    true,
                    expect.anything(),
                ),
            );
            await user.click(await screen.findByRole('button', { name: '분석 받기' }));
            expect(mockedApi.triggerAnalysis).toHaveBeenCalledWith(
                expect.objectContaining({ extended: true }),
            );
            expect(mockedApi.getAnalysisStatus).toHaveBeenLastCalledWith(
                'NVDA',
                'technical',
                '1Day',
                true,
                expect.anything(),
            );
        });

        it('정규장 밖이면 지금 가격이 아니라 어느 종가로 읽었는지 적는다', async () => {
            mockedApi.getChart.mockResolvedValue(chartData());
            const { rerender } = renderIn(
                <SymbolAnalysis symbol="NVDA" livePrice={137.36} regularPrice={134.93} />,
            );
            expect(await screen.findByText('정규장 종가 $134.93')).toBeInTheDocument();
            rerender(<SymbolAnalysis symbol="NVDA" livePrice={134.93} regularPrice={134.93} />);
            expect(screen.queryByText(/정규장 종가/)).not.toBeInTheDocument();
            // 시간외까지 봤으면 그 종가로 읽은 것이 아니다.
            rerender(
                <SymbolAnalysis
                    symbol="NVDA"
                    livePrice={137.36}
                    regularPrice={134.93}
                    regularOnly={false}
                />,
            );
            expect(screen.queryByText(/정규장 종가/)).not.toBeInTheDocument();
        });

        it('스위치 반대쪽으로 받아 둔 분석이 있으면 어디 있는지 말하고, 누르면 그쪽으로 간다', async () => {
            mockedApi.getChart.mockImplementation(async (_s, _t, extended) =>
                chartData({ extended, analysis: [], otherAnalysis: extended }),
            );
            renderIn(<Switchable start={false} />);
            const user = userEvent.setup();
            await user.click(
                await screen.findByRole('button', { name: '정규장만 ON으로 받은 분석 보기' }),
            );
            expect(toggle()).toHaveTextContent('정규장만 ON');
            await waitFor(() =>
                expect(
                    screen.queryByRole('button', { name: /받은 분석 보기/ }),
                ).not.toBeInTheDocument(),
            );
        });

        it('worst: 시간외를 읽지 못해 정규장만으로 답했으면 반대쪽을 가리키지 않는다. 가 봐도 없다', async () => {
            // 서버가 말하는 "반대쪽"은 시간외까지 본 분석이고, 스위치는 이미 그쪽(OFF)이다.
            mockedApi.getChart.mockResolvedValue(
                chartData({ extended: false, analysis: [], otherAnalysis: true }),
            );
            renderIn(<SymbolAnalysis symbol="NVDA" regularOnly={false} />);
            expect(await screen.findByText(/시간외 시세를 읽지 못해/)).toBeInTheDocument();
            expect(
                screen.queryByRole('button', { name: /받은 분석 보기/ }),
            ).not.toBeInTheDocument();
        });

        it('차트 탭에서도 시간축 바로 아래에 있고, 불러오는 동안에도 남는다', () => {
            mockedApi.getChart.mockReturnValue(new Promise(() => {}));
            renderIn(<SymbolChart symbol="NVDA" livePrice={null} />);
            expect(toggle()).toBeInTheDocument();
            expect(screen.getByText('차트를 불러오는 중…')).toBeInTheDocument();
        });

        it('worst: 시간외를 읽지 못했으면 정규장만 봤다고 말한다', async () => {
            mockedApi.getChart.mockResolvedValue(chartData({ extended: false }));
            renderIn(<Switchable start={false} />);
            expect(await screen.findByRole('alert')).toHaveTextContent(
                '시간외 시세를 읽지 못해 정규장만 봤습니다.',
            );
        });
    });

    describe('지지와 저항', () => {
        const levels: ChartData['levels'] = [
            { price: 98, kind: 'support', note: '매물대 하단' },
            { price: 110, kind: 'resistance', note: '피벗 R2' },
        ];
        const mine = { avgPrice: 100, quantity: 10, orders: [], canSell: true };

        it('현재가는 머리의 시세를 따르고, 누른 줄의 가격을 위로 넘긴다', async () => {
            mockedApi.getChart.mockResolvedValue(chartData({ levels }));
            const onPick = vi.fn();
            const user = userEvent.setup();
            renderIn(
                <SymbolAnalysis symbol="NVDA" livePrice={104.5} mine={mine} onPick={onPick} />,
            );
            const ladder = await screen.findByRole('list', { name: '지지와 저항' });
            expect(ladder).toHaveTextContent('현재가$104.50');
            expect(ladder).toHaveTextContent('내 평단$100.00');
            await user.click(within(ladder).getByRole('button', { name: /손절/ }));
            await user.click(within(ladder).getByRole('button', { name: /익절/ }));
            expect(onPick.mock.calls).toEqual([
                ['stop', 98],
                ['target', 110],
            ]);
            // 바로 주문하는 칸이라 긴 기본 분석보다 먼저다.
            const names = screen.getAllByRole('heading', { level: 3 }).map((h) => h.textContent);
            expect(names.slice(0, 3)).toEqual(['AI 분석', '지지와 저항', '기본 분석']);
        });

        it('시세를 못 읽었으면 마지막 봉의 종가로 가른다. 넘길 곳이 없어도 던지지 않는다', async () => {
            mockedApi.getChart.mockResolvedValue(chartData({ levels }));
            renderIn(<SymbolAnalysis symbol="NVDA" />);
            const ladder = await screen.findByRole('list', { name: '지지와 저항' });
            expect(ladder).toHaveTextContent('현재가$103.00');
            for (const buy of within(ladder).getAllByRole('button', { name: /매수/ })) {
                await userEvent.setup().click(buy);
            }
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
        expect(mockedApi.getChart).toHaveBeenCalledWith('NVDA', '1Hour', false, expect.anything());
        expect(screen.queryByText(/봇의 매수 조건/)).not.toBeInTheDocument();
        await userEvent.setup().click(screen.getByRole('button', { name: '분석 받기' }));
        expect(mockedApi.triggerAnalysis).toHaveBeenCalledWith({
            symbol: 'NVDA',
            type: 'technical',
            timeframe: '1Hour',
            extended: false,
            force: false,
        });
    });

    it('AI 분석은 앞부분만 보이고, 펼치면 전문과 패턴, 캔들, 전략의 해석이 나온다', async () => {
        const text = '첫 문단입니다.\n\n둘째 문단입니다.';
        mockedApi.getChart.mockResolvedValue(
            chartData({
                analysis: [
                    {
                        ...analysisRow({ signal: 'bullish', summary: text }),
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
        // 접혀 있을 때는 빈 줄 없이 잇고, 안에 무엇이 있는지 버튼에 적는다.
        const summary = await screen.findByText('첫 문단입니다. 둘째 문단입니다.');
        expect(summary).toHaveClass('line-clamp-3');
        expect(screen.queryByText('이중 바닥')).not.toBeInTheDocument();
        const more = screen.getByRole('button', { name: '더 보기 (패턴 1, 캔들 1, 전략 1)' });
        expect(more).toHaveAttribute('aria-expanded', 'false');
        const user = userEvent.setup();
        await user.click(more);
        expect(summary).not.toHaveClass('line-clamp-3');
        expect(summary.textContent).toBe(text);
        const name = screen.getByText('이중 바닥');
        expect(name.closest('details')).not.toHaveAttribute('open');
        expect(screen.getByText('패턴')).toBeInTheDocument();
        expect(screen.getByText('캔들')).toBeInTheDocument();
        expect(screen.getByText('전략')).toBeInTheDocument();
        expect(screen.getByText('넥라인 돌파')).toBeInTheDocument();
        await user.click(screen.getByRole('button', { name: '접기' }));
        expect(screen.queryByText('이중 바닥')).not.toBeInTheDocument();
    });

    it('요약이 짧고 더 볼 것이 없으면 "더 보기"를 두지 않는다. 길면 둔다', async () => {
        const withSummary = (summary: string) =>
            mockedApi.getChart.mockResolvedValue(
                chartData({ analysis: [analysisRow({ summary })] }),
            );
        withSummary('짧은 요약');
        const view = renderIn(<SymbolAnalysis symbol="NVDA" />);
        await screen.findByText('짧은 요약');
        expect(screen.queryByRole('button', { name: /더 보기/ })).not.toBeInTheDocument();
        view.unmount();
        withSummary('가'.repeat(120));
        renderIn(<SymbolAnalysis symbol="NVDA" />);
        expect(await screen.findByRole('button', { name: '더 보기' })).toBeInTheDocument();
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
            extended: false,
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
                false,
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
                '30분 안에 받은 분석이 있습니다.',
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
