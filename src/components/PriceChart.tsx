import { useEffect, useRef } from 'react';
import {
    CandlestickSeries,
    ColorType,
    createChart,
    HistogramSeries,
    LineSeries,
    type ISeriesApi,
    type UTCTimestamp,
} from 'lightweight-charts';
import type { ChartBar } from '@/lib/api';

/** 이동평균선 색 — 범례(`MA_LEGEND`)와 같은 값. */
const MA_COLORS: Record<string, string> = { '5': '#facc15', '20': '#60a5fa', '200': '#c084fc' };
export const MA_LEGEND = Object.entries(MA_COLORS).map(([period, color]) => ({ period, color }));

interface PriceChartProps {
    bars: ChartBar[];
    ma: Record<string, (number | null)[]>;
    /** 실시간 가격 — 마지막 봉의 종가 자리에 넣는다. */
    livePrice: number | null;
}

const UP = '#22c55e';
const DOWN = '#ef4444';
const usd = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/**
 * 일봉 캔들 + 거래량 + 이동평균선. 끌어서 이동, 핀치·휠로 확대한다.
 *
 * 구성은 siglens의 차트(`widgets/chart`)를 따른다 — 같은 라이브러리, 거래량은 반투명 막대, 축은 한국어 날짜,
 * 가격은 천 단위 구분자. siglens의 지표 pane·작도·타임프레임 전환은 가져오지 않았다(next-intl·테마·저장소에 묶여 있다).
 */
export function PriceChart({ bars, ma, livePrice }: PriceChartProps) {
    const containerRef = useRef<HTMLDivElement>(null);
    const candlesRef = useRef<ISeriesApi<'Candlestick'> | null>(null);

    useEffect(() => {
        if (!containerRef.current) return;
        const chart = createChart(containerRef.current, {
            autoSize: true,
            layout: {
                background: { type: ColorType.Solid, color: 'transparent' },
                textColor: '#a3a3a3',
                fontSize: 11,
            },
            grid: { vertLines: { color: '#1f1f1f' }, horzLines: { color: '#1f1f1f' } },
            rightPriceScale: { borderColor: '#262626', scaleMargins: { top: 0.08, bottom: 0.24 } },
            timeScale: { borderColor: '#262626' },
            // 축 날짜를 브라우저 언어가 아니라 화면 언어로 그린다.
            localization: { locale: 'ko-KR' },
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
        candles.setData(
            bars.map(({ time, open, high, low, close }) => ({
                time: time as UTCTimestamp,
                open,
                high,
                low,
                close,
            })),
        );
        // 거래량은 같은 차트의 아래 5분의 1에 반투명 막대로 깐다.
        const volume = chart.addSeries(HistogramSeries, {
            priceScaleId: '',
            priceFormat: { type: 'volume' },
            priceLineVisible: false,
            lastValueVisible: false,
        });
        volume.priceScale().applyOptions({ scaleMargins: { top: 0.8, bottom: 0 } });
        volume.setData(
            bars.map((b) => ({
                time: b.time as UTCTimestamp,
                value: b.volume,
                color: `${b.close >= b.open ? UP : DOWN}80`,
            })),
        );
        for (const { period, color } of MA_LEGEND) {
            const line = chart.addSeries(LineSeries, {
                color,
                lineWidth: 1,
                priceLineVisible: false,
                lastValueVisible: false,
                crosshairMarkerVisible: false,
            });
            line.setData(
                (ma[period] ?? []).flatMap((value, i) =>
                    value == null || !bars[i]
                        ? []
                        : [{ time: bars[i].time as UTCTimestamp, value }],
                ),
            );
        }
        // 최근 석 달을 먼저 보여준다 — 전체를 한 화면에 넣으면 모바일에서 봉이 실처럼 가늘다.
        chart.timeScale().setVisibleLogicalRange({ from: bars.length - 60, to: bars.length + 2 });
        candlesRef.current = candles;
        return () => {
            candlesRef.current = null;
            // autoSize의 ResizeObserver를 먼저 끊는다 — 지워진 차트에 크기 변경이 들어가지 않게(siglens와 같은 순서).
            chart.applyOptions({ autoSize: false });
            chart.remove();
        };
    }, [bars, ma]);

    useEffect(() => {
        const last = bars[bars.length - 1];
        if (!candlesRef.current || !last || livePrice == null) return;
        candlesRef.current.update({
            time: last.time as UTCTimestamp,
            open: last.open,
            high: Math.max(last.high, livePrice),
            low: Math.min(last.low, livePrice),
            close: livePrice,
        });
    }, [bars, livePrice]);

    return (
        <div ref={containerRef} role="img" aria-label="일봉 차트" className="h-64 w-full sm:h-80" />
    );
}
