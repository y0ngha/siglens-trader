import { useEffect, useRef, type ReactNode } from 'react';
import {
    CandlestickSeries,
    ColorType,
    createChart,
    createSeriesMarkers,
    createTextWatermark,
    CrosshairMode,
    HistogramSeries,
    LineSeries,
    LineStyle,
    TrackingModeExitMode,
    type IChartApi,
    type ISeriesApi,
    type UTCTimestamp,
} from 'lightweight-charts';
import type { ChartBar, ChartData, ChartDrawings } from '@/lib/api';
import { usePalette, useTheme, type Palette } from '@/lib/theme';
import { PANE_NAMES, priceText, type PaneName } from '@/lib/trade';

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
    /** 차트를 누르거나, 길게 눌러 끌다 뗀 자리의 가격. `y`는 차트 위에서부터의 거리(px). */
    onPick?: (price: number, y: number) => void;
    /** 차트 아래, 확대 버튼과 같은 줄에 놓을 것. */
    toolbar?: ReactNode;
}

export interface MyLine {
    price: number;
    title: string;
    /** 방금 차트에서 고른 가격. 내 선과 다른 색으로 긋는다. */
    picked?: boolean;
}

const PANE_TITLES: Record<PaneName, string> = { RSI: 'RSI(14)', MACD: 'MACD(12, 26, 9)' };

export const LEVEL_LEGEND = [
    { kind: 'support', label: '지지' },
    { kind: 'resistance', label: '저항' },
    { kind: 'entry', label: 'AI 진입' },
    { kind: 'stop', label: 'AI 손절' },
    { kind: 'target', label: 'AI 목표' },
] as const;
const SHAPES = { bullish: 'arrowUp', bearish: 'arrowDown', neutral: 'circle' } as const;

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
/** 처음에 보여주는 봉 수(최근 석 달). */
const FIRST_BARS = 60;
/** 버튼으로 가장 크게 확대했을 때 남는 봉 수. */
const MIN_BARS = 10;
const ZOOM_STEP = 1.5;
const usd = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** 내 선에서 이만큼 가까운 분석의 선은 이름표를 붙이지 않는다. 이름표가 서로를 밀어 제 가격에서 벗어난다. */
const NEAR_MINE = 0.01;
/**
 * 폰에서는 지지와 저항의 이름표를 가까운 것 하나씩만 붙이고, 내 평단이나 걸어 둔 주문 바로 옆의 것은 뺀다(선은 다 긋는다). 다
 * 붙이면 최근 봉을 가린다.
 */
function isNamedOnPhone(
    level: ChartDrawings['levels'][number],
    all: ChartDrawings['levels'],
    mine: number[],
): boolean {
    if (mine.some((price) => Math.abs(price / level.price - 1) < NEAR_MINE)) return false;
    const prices = all.filter((l) => l.kind === level.kind).map((l) => l.price);
    if (level.kind === 'support') return level.price === Math.max(...prices);
    if (level.kind === 'resistance') return level.price === Math.min(...prices);
    return true;
}

/** 이보다 가까운 봉의 표식은 이름이 서로 겹친다(처음 보여주는 크기에서). */
const LABEL_GAP_BARS = 20;

/**
 * 같은 봉의 같은 쪽 표식은 하나로 합치고, 같은 쪽에 가까이 붙은 표식은 최근 것만 이름을 적는다(앞의 것은 화살표만). 겹쳐 찍힌
 * 글자는 읽을 수 없다.
 */
function readableMarkers(
    markers: ChartDrawings['markers'],
    bars: ChartBar[],
): ChartDrawings['markers'] {
    const merged = new Map<string, ChartDrawings['markers'][number]>();
    for (const m of markers) {
        const key = `${m.time}:${m.position}`;
        const first = merged.get(key);
        merged.set(key, first ? { ...first, label: `${first.label}, ${m.label}` } : m);
    }
    const all = [...merged.values()];
    const at = (m: { time: number }) => bars.findIndex((b) => b.time === m.time);
    return all.map((m) =>
        all.some(
            (later) =>
                later.position === m.position &&
                at(later) > at(m) &&
                at(later) - at(m) < LABEL_GAP_BARS,
        )
            ? { ...m, label: '' }
            : m,
    );
}

/**
 * 일봉 캔들 + 거래량 + 이동평균선 + 작도. 끌어서 이동, 핀치·휠로 확대한다.
 *
 * 구성은 siglens의 차트(`widgets/chart`)를 따른다 — 같은 라이브러리, 거래량은 반투명 막대, 축은 한국어 날짜,
 * 가격은 천 단위 구분자, 작도는 캔들 패턴 표식 + 패턴·추세선의 선분 + 가격선, 아래 창은 RSI와 MACD.
 */
export function PriceChart(props: PriceChartProps) {
    // 색은 차트를 만들 때 정해진다. 모드를 바꾸면 새로 만든다.
    const theme = useTheme();
    return <Chart key={theme} colors={usePalette()} {...props} />;
}

function Chart({
    colors,
    bars,
    ma,
    oscillators,
    panes,
    intraday = false,
    livePrice,
    drawings,
    myLines,
    onPick,
    toolbar,
}: PriceChartProps & { colors: Palette }) {
    // 차트는 한 번만 만들어 두므로, 누른 가격은 그때그때의 콜백으로 넘긴다.
    const onPickRef = useRef(onPick);
    useEffect(() => {
        onPickRef.current = onPick;
    }, [onPick]);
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
                textColor: colors.text,
                fontSize: 11,
                // 창 사이의 줄은 끌리지 않는다. 폰에서 페이지를 내리려다 창 크기가 바뀐다.
                panes: { separatorColor: colors.line, enableResize: false },
            },
            grid: { vertLines: { color: colors.grid }, horzLines: { color: colors.grid } },
            // 십자선은 손가락이 있는 가격을 가리킨다. 기본값은 그 봉의 종가에 달라붙어, 고른 가격과 다른 값을 적는다.
            crosshair: { mode: CrosshairMode.Normal },
            rightPriceScale: {
                borderColor: colors.line,
                scaleMargins: { top: 0.08, bottom: 0.24 },
            },
            timeScale: {
                borderColor: colors.line,
                // 분봉은 날짜만으로는 봉을 구분할 수 없다. 축과 십자선의 시각은 한국 시간으로 적는다.
                ...(intraday && {
                    timeVisible: true,
                    tickMarkFormatter: (time: number) => KST_TICK.format(time * 1000),
                }),
            },
            // 차트 위를 세로로 쓸면 페이지가 내려가야 한다 — 차트가 그 손짓을 먹으면 모바일에서 주문칸까지 못 내려간다.
            // 가로 끌기(이동)와 핀치(확대)는 그대로다.
            handleScroll: { vertTouchDrag: false },
            // 길게 누르면 십자선이 손가락을 따라오고, 떼면 그 가격을 고른 것이다. 십자선은 남기지 않는다.
            trackingMode: { exitMode: TrackingModeExitMode.OnTouchEnd },
            // 축 날짜를 브라우저 언어가 아니라 화면 언어로 그린다.
            localization: {
                locale: 'ko-KR',
                ...(intraday && {
                    timeFormatter: (time: number) => KST_FULL.format(time * 1000),
                }),
            },
        });
        const candles = chart.addSeries(CandlestickSeries, {
            upColor: colors.up,
            downColor: colors.down,
            borderVisible: false,
            wickUpColor: colors.up,
            wickDownColor: colors.down,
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
        maRef.current = Object.entries(colors.ma).map(([period, color]) => ({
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
        const rsi = oscillator(1, colors.ma[200], {
            priceFormat: { type: 'price', precision: 1, minMove: 0.1 },
            autoscaleInfoProvider: () => ({ priceRange: { minValue: 0, maxValue: 100 } }),
        });
        for (const price of [70, 30]) {
            rsi.createPriceLine({
                price,
                color: colors.guide,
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
            macd: oscillator(2, colors.ma[20], { priceFormat }),
            signal: oscillator(2, colors.ma[120], { priceFormat, lastValueVisible: false }),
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
                lines: [{ text: PANE_TITLES[PANE_NAMES[i - 1]], color: colors.text, fontSize: 10 }],
            });
        });
        const pickAt = (y: number) => {
            const price = candles.coordinateToPrice(y);
            if (price != null && price > 0) onPickRef.current?.(Number(priceText(price)), y);
        };
        // 가격 창(맨 위)에서만 고른다. RSI와 MACD 창의 높이는 가격이 아니다.
        chart.subscribeClick(({ point, paneIndex }) => {
            if (point && paneIndex === 0) pickAt(point.y);
        });
        // 손가락으로 끄는 동안의 마지막 자리. 떼는 순간 차트가 십자선을 지우므로 그보다 먼저(capture) 읽는다.
        let heldAt: number | null = null;
        chart.subscribeCrosshairMove(({ point, paneIndex }) => {
            heldAt = point && paneIndex === 0 ? point.y : null;
        });
        const container = containerRef.current;
        const onTouchStart = () => {
            heldAt = null;
        };
        const onTouchEnd = () => {
            if (heldAt != null) pickAt(heldAt);
        };
        container.addEventListener('touchstart', onTouchStart, { capture: true, passive: true });
        container.addEventListener('touchend', onTouchEnd, { capture: true });
        candlesRef.current = candles;
        volumeRef.current = volume;
        chartRef.current = chart;
        return () => {
            container.removeEventListener('touchstart', onTouchStart, { capture: true });
            container.removeEventListener('touchend', onTouchEnd, { capture: true });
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
                color: `${b.close >= b.open ? colors.up : colors.down}80`,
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
                color: `${p.value >= 0 ? colors.up : colors.down}80`,
            })),
        );
        if (!rangeSetRef.current) {
            // 처음 한 번만 — 그 뒤는 보던 자리를 둔다.
            showFirstRange();
            rangeSetRef.current = true;
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps -- showFirstRange는 ref와 bars만 읽는다
    }, [bars, ma, oscillators]);

    /** 최근 석 달을 보여준다 — 전체를 한 화면에 넣으면 모바일에서 봉이 실처럼 가늘다. */
    function showFirstRange() {
        // 오른쪽 여백은 최근 봉이 가격선의 꼬리표(지지, 매수 예약 등)에 가리지 않게. 폰에서는 봉이 좁아 더 비운다.
        const right = (containerRef.current?.clientWidth ?? 0) < NARROW_PX ? 16 : 6;
        chartRef.current
            ?.timeScale()
            .setVisibleLogicalRange({ from: bars.length - FIRST_BARS, to: bars.length + right });
    }

    /** 버튼 확대와 축소. 최근 봉(지난 구간을 보고 있으면 화면의 오른쪽 끝)을 붙잡고 좁히거나 넓힌다. */
    const zoom = (factor: number) => {
        const scale = chartRef.current?.timeScale();
        const range = scale?.getVisibleLogicalRange();
        if (!scale || !range) return;
        const anchor = Math.min(range.to, bars.length - 1);
        const left = Math.min(
            Math.max((anchor - range.from) * factor, MIN_BARS),
            Math.max(anchor, MIN_BARS),
        );
        const scaled = left / Math.max(anchor - range.from, 1);
        scale.setVisibleLogicalRange({
            from: anchor - left,
            to: anchor + (range.to - anchor) * scaled,
        });
    };

    useEffect(() => {
        chartRef.current
            ?.panes()
            .slice(1)
            .forEach((pane, i) => pane.setVisible(panes.includes(PANE_NAMES[i])));
    }, [panes]);

    const mineKey = JSON.stringify(myLines.filter((l) => !l.picked).map((l) => l.price));
    // 작도는 차트와 따로 얹는다 — 켜고 끌 때 차트를 다시 만들면 보던 확대·위치가 풀린다.
    useEffect(() => {
        const chart = chartRef.current;
        const candles = candlesRef.current;
        if (!chart || !candles || !drawings) return;
        const lines = drawings.lines.map((line) => {
            const series = chart.addSeries(LineSeries, {
                color: colors.drawings[line.group % colors.drawings.length],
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
        const narrow = (containerRef.current?.clientWidth ?? 0) < NARROW_PX;
        const levels = drawings.levels.map((level) => {
            const named =
                !narrow || isNamedOnPhone(level, drawings.levels, JSON.parse(mineKey) as number[]);
            return candles.createPriceLine({
                price: level.price,
                color: colors.level[level.kind],
                lineWidth: 1,
                lineStyle: LineStyle.Dashed,
                axisLabelVisible: named,
                title: named ? level.label : '',
            });
        });
        const markers = createSeriesMarkers(
            candles,
            readableMarkers(drawings.markers, bars).map((m) => ({
                time: m.time as UTCTimestamp,
                position: m.position === 'below' ? ('belowBar' as const) : ('aboveBar' as const),
                shape: SHAPES[m.tone],
                color: { bullish: colors.up, bearish: colors.down, neutral: colors.neutral }[
                    m.tone
                ],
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
    }, [drawings, bars, colors, mineKey]);

    // 내 평단과 대기 주문은 작도와 따로 둔다 — 작도를 꺼도 남는다.
    useEffect(() => {
        const chart = chartRef.current;
        const candles = candlesRef.current;
        if (!chart || !candles) return;
        const lines = myLines.map(({ price, title, picked }) =>
            candles.createPriceLine({
                price,
                title,
                color: picked ? colors.picked : colors.mine,
                lineWidth: 1,
                lineStyle: LineStyle.Dashed,
                axisLabelVisible: true,
            }),
        );
        return () => {
            if (chartRef.current !== chart) return;
            for (const line of lines) candles.removePriceLine(line);
        };
    }, [myLines, colors]);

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
        <div>
            {/* 창을 펴면 차트가 그만큼 길어진다. 가격 차트의 높이는 줄지 않는다. */}
            <div
                ref={containerRef}
                role="img"
                data-spot
                aria-label={['가격 차트', ...panes].join(', ')}
                style={{ '--panes': panes.length } as React.CSSProperties}
                className="h-[calc(18rem+var(--panes)*4rem)] w-full sm:h-[calc(20rem+var(--panes)*5rem)]"
            />
            <div className="mt-1.5 flex items-center justify-between gap-2">
                {toolbar}
                {/* 두 손가락 확대가 어려운 한 손용. 차트 위에 두면 가격을 고르려던 손가락이 이 버튼에 닿는다. */}
                <div
                    className="border-line-strong divide-line-strong ml-auto flex shrink-0 divide-x rounded border"
                    role="group"
                    aria-label="차트 확대"
                >
                    {(
                        [
                            ['축소', '−', () => zoom(ZOOM_STEP)],
                            ['확대', '+', () => zoom(1 / ZOOM_STEP)],
                            ['처음 크기로', '처음', showFirstRange],
                        ] as const
                    ).map(([name, text, onClick]) => (
                        <button
                            key={name}
                            type="button"
                            aria-label={name}
                            onClick={onClick}
                            className={`active:bg-fill-strong min-h-11 min-w-11 px-2 text-neutral-300 ${text.length > 1 ? 'text-xs' : 'text-lg'}`}
                        >
                            {text}
                        </button>
                    ))}
                </div>
            </div>
        </div>
    );
}
