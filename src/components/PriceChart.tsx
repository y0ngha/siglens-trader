import { useEffect, useRef } from 'react';
import {
    CandlestickSeries,
    ColorType,
    createChart,
    createSeriesMarkers,
    createTextWatermark,
    HistogramSeries,
    LineSeries,
    LineStyle,
    type IChartApi,
    type ISeriesApi,
    type UTCTimestamp,
} from 'lightweight-charts';
import type { ChartBar, ChartData, ChartDrawings } from '@/lib/api';
import { PANE_NAMES, type PaneName } from '@/lib/trade';

/** 이동평균선 색 — 범례(`MA_LEGEND`)와 같은 값. */
const MA_COLORS: Record<string, string> = {
    '5': '#facc15',
    '20': '#60a5fa',
    '60': '#34d399',
    '120': '#fb923c',
    '200': '#c084fc',
};
export const MA_LEGEND = Object.entries(MA_COLORS).map(([period, color]) => ({ period, color }));

interface PriceChartProps {
    bars: ChartBar[];
    ma: Record<string, (number | null)[]>;
    oscillators: ChartData['oscillators'];
    /** 차트 아래에 펼칠 지표 창. */
    panes: PaneName[];
    /** 분봉인가. 시간축에 시각을 보여 준다(한국 시간). */
    intraday?: boolean;
    /** 실시간 가격 — 마지막 봉의 종가 자리에 넣는다. */
    livePrice: number | null;
    /** 작도. null이면 그리지 않는다(끄기). */
    drawings: ChartDrawings | null;
    /** 내 평단과 대기 주문의 가격. 점선으로 긋고, 작도를 꺼도 남는다. */
    myLines: MyLine[];
}

export interface MyLine {
    price: number;
    title: string;
    color: string;
}

const PANE_TITLES: Record<PaneName, string> = { RSI: 'RSI(14)', MACD: 'MACD(12, 26, 9)' };

/** 평단선 색 — 범례와 같은 값. 작도의 어느 색과도 겹치지 않게 흰색. */
export const AVG_PRICE_COLOR = '#fafafa';
/** 대기 주문선 색 — 매수, 매도 버튼과 같은 색. */
export const ORDER_COLORS = { buy: '#22c55e', sell: '#ef4444' } as const;

/** 작도 선의 색 — 작도(패턴) 하나에 한 색. siglens의 패턴 팔레트와 같은 값. */
const DRAWING_PALETTE = ['#22d3ee', '#f59e0b', '#f472b6', '#a3e635', '#a78bfa', '#fde047'];
/** 가격선 색 — 범례(`LEVEL_LEGEND`)와 같은 값. */
const LEVEL_COLORS: Record<ChartDrawings['levels'][number]['kind'], string> = {
    support: '#22c55e',
    resistance: '#ef4444',
    entry: '#60a5fa',
    stop: '#f97316',
    target: '#2dd4bf',
    pattern: '#a3a3a3',
};
export const LEVEL_LEGEND = [
    { kind: 'support', label: '지지' },
    { kind: 'resistance', label: '저항' },
    { kind: 'entry', label: '진입' },
    { kind: 'stop', label: '손절' },
    { kind: 'target', label: '목표' },
].map((l) => ({ ...l, color: LEVEL_COLORS[l.kind as keyof typeof LEVEL_COLORS] }));
const TONE = {
    bullish: { shape: 'arrowUp', color: '#22c55e' },
    bearish: { shape: 'arrowDown', color: '#ef4444' },
    neutral: { shape: 'circle', color: '#94a3b8' },
} as const;

/** ET 거래일 `YYYY-MM-DD` — 일봉 시각(그 날짜의 UTC 자정)과 견준다. */
const ET_DATE = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' });
const KST_TICK = new Intl.DateTimeFormat('ko-KR', {
    timeZone: 'Asia/Seoul',
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
});
const KST_FULL = KST_TICK;
/** 이보다 좁으면 폰 화면으로 본다. */
const NARROW_PX = 480;
const UP = '#22c55e';
const DOWN = '#ef4444';
const usd = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/**
 * 일봉 캔들 + 거래량 + 이동평균선 + 작도. 끌어서 이동, 핀치·휠로 확대한다.
 *
 * 구성은 siglens의 차트(`widgets/chart`)를 따른다 — 같은 라이브러리, 거래량은 반투명 막대, 축은 한국어 날짜,
 * 가격은 천 단위 구분자, 작도는 캔들 패턴 표식 + 패턴·추세선의 선분 + 가격선, 아래 창은 RSI와 MACD.
 */
export function PriceChart({
    bars,
    ma,
    oscillators,
    panes,
    intraday = false,
    livePrice,
    drawings,
    myLines,
}: PriceChartProps) {
    const containerRef = useRef<HTMLDivElement>(null);
    const chartRef = useRef<IChartApi | null>(null);
    const candlesRef = useRef<ISeriesApi<'Candlestick'> | null>(null);
    const volumeRef = useRef<ISeriesApi<'Histogram'> | null>(null);
    const maRef = useRef<Array<{ period: string; series: ISeriesApi<'Line'> }>>([]);
    const oscillatorRef = useRef<Record<
        keyof ChartData['oscillators'],
        ISeriesApi<'Line'> | ISeriesApi<'Histogram'>
    > | null>(null);
    const rangeSetRef = useRef(false);

    // 차트는 한 번만 만든다(종목이 바뀌면 부모가 `key`로 새로 만든다). 봉이 갱신될 때마다 다시 만들면 —
    // 장중에는 오늘 봉이 1분마다 바뀐다 — 보던 확대·위치가 그때마다 풀린다.
    useEffect(() => {
        if (!containerRef.current) return;
        const chart = createChart(containerRef.current, {
            autoSize: true,
            layout: {
                background: { type: ColorType.Solid, color: 'transparent' },
                textColor: '#a3a3a3',
                fontSize: 11,
                // 창 사이의 줄은 끌리지 않는다. 폰에서 페이지를 내리려다 창 크기가 바뀐다.
                panes: { separatorColor: '#262626', enableResize: false },
            },
            grid: { vertLines: { color: '#1f1f1f' }, horzLines: { color: '#1f1f1f' } },
            rightPriceScale: { borderColor: '#262626', scaleMargins: { top: 0.08, bottom: 0.24 } },
            timeScale: {
                borderColor: '#262626',
                // 분봉은 날짜만으로는 봉을 구분할 수 없다. 축과 십자선의 시각은 한국 시간으로 적는다.
                ...(intraday && {
                    timeVisible: true,
                    tickMarkFormatter: (time: number) => KST_TICK.format(time * 1000),
                }),
            },
            // 차트 위를 세로로 쓸면 페이지가 내려가야 한다 — 차트가 그 손짓을 먹으면 모바일에서 주문칸까지 못 내려간다.
            // 가로 끌기(이동)와 핀치(확대)는 그대로다.
            handleScroll: { vertTouchDrag: false },
            // 축 날짜를 브라우저 언어가 아니라 화면 언어로 그린다.
            localization: {
                locale: 'ko-KR',
                ...(intraday && {
                    timeFormatter: (time: number) => KST_FULL.format(time * 1000),
                }),
            },
        });
        const candles = chart.addSeries(CandlestickSeries, {
            upColor: UP,
            downColor: DOWN,
            borderVisible: false,
            wickUpColor: UP,
            wickDownColor: DOWN,
            // 기본 형식은 천 단위 구분자를 넣지 않는다(1234.50 → 1,234.50).
            priceFormat: { type: 'custom', minMove: 0.01, formatter: (p: number) => usd.format(p) },
        });
        // 거래량은 같은 차트의 아래 5분의 1에 반투명 막대로 깐다.
        const volume = chart.addSeries(HistogramSeries, {
            priceScaleId: '',
            priceFormat: { type: 'volume' },
            priceLineVisible: false,
            lastValueVisible: false,
        });
        volume.priceScale().applyOptions({ scaleMargins: { top: 0.8, bottom: 0 } });
        maRef.current = MA_LEGEND.map(({ period, color }) => ({
            period,
            series: chart.addSeries(LineSeries, {
                color,
                lineWidth: 1,
                priceLineVisible: false,
                lastValueVisible: false,
                crosshairMarkerVisible: false,
            }),
        }));
        // 지표 창은 처음에 다 만들어 두고 숨겼다 편다. 켤 때마다 새로 만들면 보던 확대와 위치가 흔들린다.
        const oscillator = (pane: number, color: string, options = {}) =>
            chart.addSeries(
                LineSeries,
                {
                    color,
                    lineWidth: 1,
                    priceLineVisible: false,
                    crosshairMarkerVisible: false,
                    ...options,
                },
                pane,
            );
        const rsi = oscillator(1, '#c084fc', {
            priceFormat: { type: 'price', precision: 1, minMove: 0.1 },
            autoscaleInfoProvider: () => ({ priceRange: { minValue: 0, maxValue: 100 } }),
        });
        for (const price of [70, 30]) {
            rsi.createPriceLine({
                price,
                color: '#525252',
                lineWidth: 1,
                lineStyle: LineStyle.Dashed,
                axisLabelVisible: false,
                title: '',
            });
        }
        // 싼 종목이나 짧은 분봉의 MACD는 소수 셋째 자리 아래로 움직인다. 두 자리로 적으면 눈금이 모두 0.00이다.
        const small = oscillators.macd.every((v) => Math.abs(v ?? 0) < 1);
        const priceFormat = {
            type: 'price' as const,
            precision: small ? 4 : 2,
            minMove: small ? 0.0001 : 0.01,
        };
        const histogram = chart.addSeries(
            HistogramSeries,
            { priceLineVisible: false, lastValueVisible: false, priceFormat },
            2,
        );
        oscillatorRef.current = {
            rsi,
            histogram,
            macd: oscillator(2, '#60a5fa', { priceFormat }),
            signal: oscillator(2, '#fb923c', { priceFormat, lastValueVisible: false }),
        };
        for (const series of [rsi, histogram]) {
            series.priceScale().applyOptions({ scaleMargins: { top: 0.1, bottom: 0.1 } });
        }
        chart.panes().forEach((pane, i) => {
            pane.setStretchFactor(i === 0 ? 4 : 1);
            if (i === 0) return;
            createTextWatermark(pane, {
                horzAlign: 'left',
                vertAlign: 'top',
                lines: [{ text: PANE_TITLES[PANE_NAMES[i - 1]], color: '#a3a3a3', fontSize: 10 }],
            });
        });
        candlesRef.current = candles;
        volumeRef.current = volume;
        chartRef.current = chart;
        return () => {
            candlesRef.current = null;
            volumeRef.current = null;
            maRef.current = [];
            oscillatorRef.current = null;
            chartRef.current = null;
            rangeSetRef.current = false;
            // autoSize의 ResizeObserver를 먼저 끊는다 — 지워진 차트에 크기 변경이 들어가지 않게(siglens와 같은 순서).
            chart.applyOptions({ autoSize: false });
            chart.remove();
        };
        // 차트는 한 번만 만든다. 시간축이 바뀌면 부모가 key로 새로 만든다(intraday는 그 차트의 수명 동안 같다).
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    useEffect(() => {
        const chart = chartRef.current;
        if (!chart || !candlesRef.current || !volumeRef.current) return;
        candlesRef.current.setData(
            bars.map(({ time, open, high, low, close }) => ({
                time: time as UTCTimestamp,
                open,
                high,
                low,
                close,
            })),
        );
        volumeRef.current.setData(
            bars.map((b) => ({
                time: b.time as UTCTimestamp,
                value: b.volume,
                color: `${b.close >= b.open ? UP : DOWN}80`,
            })),
        );
        const points = (values: (number | null)[]) =>
            values.flatMap((value, i) =>
                value == null || !bars[i] ? [] : [{ time: bars[i].time as UTCTimestamp, value }],
            );
        for (const { period, series } of maRef.current) series.setData(points(ma[period] ?? []));
        for (const name of ['rsi', 'macd', 'signal'] as const) {
            oscillatorRef.current?.[name].setData(points(oscillators[name]));
        }
        oscillatorRef.current?.histogram.setData(
            points(oscillators.histogram).map((p) => ({
                ...p,
                color: `${p.value >= 0 ? UP : DOWN}80`,
            })),
        );
        if (!rangeSetRef.current) {
            // 최근 석 달을 먼저 보여준다 — 전체를 한 화면에 넣으면 모바일에서 봉이 실처럼 가늘다.
            // 오른쪽 여백은 최근 봉이 가격선의 꼬리표(지지, 매수 예약 등)에 가리지 않게. 폰에서는 봉이 좁아 더 비운다.
            // 처음 한 번만 — 그 뒤는 보던 자리를 둔다.
            const right = (containerRef.current?.clientWidth ?? 0) < NARROW_PX ? 16 : 6;
            chart
                .timeScale()
                .setVisibleLogicalRange({ from: bars.length - 60, to: bars.length + right });
            rangeSetRef.current = true;
        }
    }, [bars, ma, oscillators]);

    useEffect(() => {
        chartRef.current
            ?.panes()
            .slice(1)
            .forEach((pane, i) => pane.setVisible(panes.includes(PANE_NAMES[i])));
    }, [panes]);

    // 작도는 차트와 따로 얹는다 — 켜고 끌 때 차트를 다시 만들면 보던 확대·위치가 풀린다.
    useEffect(() => {
        const chart = chartRef.current;
        const candles = candlesRef.current;
        if (!chart || !candles || !drawings) return;
        const lines = drawings.lines.map((line) => {
            const series = chart.addSeries(LineSeries, {
                color: DRAWING_PALETTE[line.group % DRAWING_PALETTE.length],
                lineWidth: 2,
                lineStyle: line.dashed ? LineStyle.Dashed : LineStyle.Solid,
                priceLineVisible: false,
                lastValueVisible: false,
                crosshairMarkerVisible: false,
            });
            series.setData(
                [line.from, line.to].map((p) => ({ time: p.time as UTCTimestamp, value: p.value })),
            );
            return series;
        });
        const levels = drawings.levels.map((level) =>
            candles.createPriceLine({
                price: level.price,
                color: LEVEL_COLORS[level.kind],
                lineWidth: 1,
                lineStyle: LineStyle.Dashed,
                axisLabelVisible: true,
                title: level.label,
            }),
        );
        const markers = createSeriesMarkers(
            candles,
            drawings.markers.map((m) => ({
                time: m.time as UTCTimestamp,
                position: m.position === 'below' ? ('belowBar' as const) : ('aboveBar' as const),
                shape: TONE[m.tone].shape,
                color: TONE[m.tone].color,
                text: m.label,
            })),
        );
        return () => {
            // 차트가 먼저 지워졌으면(봉이 바뀜) 같이 사라졌다 — 지워진 차트를 건드리지 않는다.
            if (chartRef.current !== chart) return;
            markers.detach();
            for (const level of levels) candles.removePriceLine(level);
            for (const series of lines) chart.removeSeries(series);
        };
    }, [drawings]);

    // 내 평단과 대기 주문은 작도와 따로 둔다 — 작도를 꺼도 남는다.
    useEffect(() => {
        const chart = chartRef.current;
        const candles = candlesRef.current;
        if (!chart || !candles) return;
        const lines = myLines.map((line) =>
            candles.createPriceLine({
                ...line,
                lineWidth: 1,
                lineStyle: LineStyle.Dashed,
                axisLabelVisible: true,
            }),
        );
        return () => {
            if (chartRef.current !== chart) return;
            for (const line of lines) candles.removePriceLine(line);
        };
    }, [myLines]);

    useEffect(() => {
        const last = bars[bars.length - 1];
        if (!candlesRef.current || !last || livePrice == null) return;
        // 마지막 봉이 오늘(ET) 것일 때만 — 오늘 봉이 아직 없는데 넣으면 어제 봉이 오늘 가격으로 바뀐다.
        if (new Date(last.time * 1000).toISOString().slice(0, 10) !== ET_DATE.format(new Date())) {
            return;
        }
        candlesRef.current.update({
            time: last.time as UTCTimestamp,
            open: last.open,
            high: Math.max(last.high, livePrice),
            low: Math.min(last.low, livePrice),
            close: livePrice,
        });
    }, [bars, livePrice]);

    return (
        // 창을 펴면 차트가 그만큼 길어진다. 가격 차트의 높이는 줄지 않는다.
        <div
            ref={containerRef}
            role="img"
            aria-label={['가격 차트', ...panes].join(', ')}
            style={{ '--panes': panes.length } as React.CSSProperties}
            className="h-[calc(16rem+var(--panes)*4rem)] w-full sm:h-[calc(20rem+var(--panes)*5rem)]"
        />
    );
}
