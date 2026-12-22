import {
    classifyTrend,
    detectSignals,
    isEtRegularSessionOpen,
    type Bar,
    type IndicatorResult,
    type SignalDirection,
    type SignalPhase,
    type SignalType,
    type TrendState,
} from '@y0ngha/siglens-core';
import { etDateOf } from '../../lib/analysis/daily-bars.js';
import type { ChartMarker } from './chart-drawings.js';

/**
 * AI 없이 봉만으로 읽는 기본 분석: 추세, 이동평균 배열, 거래량, 신호(크로스, 다이버전스, 과매수/과매도 등).
 * 계산은 전부 siglens-core다(`classifyTrend`, `detectSignals`, `calculateIndicators`). 여기서는 화면이 쓸
 * 모양으로 고르고 이름만 붙인다. AI 분석은 이 위에 패턴 해석과 가격 레벨을 더한다.
 */

/** 화면에 적는 신호 이름. `Record<SignalType, …>`이라 core가 신호를 늘리면 컴파일이 여기를 가리킨다. */
export const SIGNAL_LABELS: Record<SignalType, string> = {
    rsi_oversold: 'RSI 과매도',
    rsi_overbought: 'RSI 과매수',
    golden_cross: '골든크로스(20/50)',
    death_cross: '데드크로스(20/50)',
    macd_bullish_cross: 'MACD 상향 교차',
    macd_bearish_cross: 'MACD 하향 교차',
    bollinger_lower_bounce: '볼린저 하단 반등',
    bollinger_upper_breakout: '볼린저 상단 돌파',
    bollinger_percentb_oversold: '볼린저 %B 과매도',
    bollinger_percentb_overbought: '볼린저 %B 과매수',
    supertrend_bullish_flip: '슈퍼트렌드 상승 전환',
    supertrend_bearish_flip: '슈퍼트렌드 하락 전환',
    parabolic_sar_flip: '파라볼릭 SAR 상승 전환',
    parabolic_sar_bearish_flip: '파라볼릭 SAR 하락 전환',
    ichimoku_cloud_breakout: '일목 구름 상향 돌파',
    ichimoku_cloud_breakdown: '일목 구름 하향 이탈',
    cci_bullish_cross: 'CCI 상향 교차',
    cci_bearish_cross: 'CCI 하향 교차',
    dmi_bullish_cross: 'DMI 상향 교차',
    dmi_bearish_cross: 'DMI 하향 교차',
    cmf_bullish_flip: 'CMF 매수 우위 전환',
    cmf_bearish_flip: 'CMF 매도 우위 전환',
    mfi_oversold_bounce: 'MFI 과매도 반등',
    mfi_overbought_reversal: 'MFI 과매수 반락',
    keltner_upper_breakout: '켈트너 상단 돌파',
    keltner_lower_breakout: '켈트너 하단 이탈',
    squeeze_momentum_bullish: '스퀴즈 모멘텀 상승',
    squeeze_momentum_bearish: '스퀴즈 모멘텀 하락',
    new_52w_high: '52주 신고가',
    new_52w_low: '52주 신저가',
    gap_up: '갭 상승',
    gap_down: '갭 하락',
    rsi_bullish_divergence: 'RSI 상승 다이버전스',
    rsi_bearish_divergence: 'RSI 하락 다이버전스',
    macd_histogram_bullish_convergence: 'MACD 히스토그램 상승 수렴',
    macd_histogram_bearish_convergence: 'MACD 히스토그램 하락 수렴',
    bollinger_squeeze_bullish: '볼린저 스퀴즈(상승 쪽)',
    bollinger_squeeze_bearish: '볼린저 스퀴즈(하락 쪽)',
    support_proximity_bullish: '지지선 근접',
    resistance_proximity_bearish: '저항선 근접',
};

/** 차트에 표식으로 찍는 신호: 화면을 덮지 않게 크로스와 다이버전스만. */
const MARKER_LABELS: Partial<Record<SignalType, string>> = {
    golden_cross: '골든',
    death_cross: '데드',
    rsi_bullish_divergence: '상승 다이버전스',
    rsi_bearish_divergence: '하락 다이버전스',
};

/** 단기, 중기, 중장기, 장기 이동평균. */
export const BASIC_MA_PERIODS = [5, 20, 60, 120] as const;
const VOLUME_AVG_BARS = 20;

export interface BasicSignal {
    type: SignalType;
    label: string;
    direction: SignalDirection;
    /** `expected`는 아직 확정되지 않은 조짐이다. */
    phase: SignalPhase;
    /** 신호가 난 봉의 시각(초). */
    time: number;
}

export interface BasicAnalysis {
    trend: TrendState;
    /** 기간별 마지막 값. 봉이 모자라면 null. */
    ma: Record<string, number | null>;
    /** 5 > 20 > 60 > 120이면 정배열(`bullish`), 반대면 역배열. 값이 하나라도 없으면 null. */
    maAlignment: 'bullish' | 'bearish' | 'mixed' | null;
    /** 마지막으로 **끝난** 봉의 거래량 ÷ 그 앞 20봉 평균. 장중에 차고 있는 봉은 덜 찬 값이라 쓰지 않는다. */
    volumeRatio: number | null;
    signals: BasicSignal[];
}

const finite = (n: number | null | undefined): n is number =>
    typeof n === 'number' && Number.isFinite(n);

function alignment(values: (number | null)[]): BasicAnalysis['maAlignment'] {
    if (!values.every(finite)) return null;
    const v = values as number[];
    if (v.every((x, i) => i === 0 || v[i - 1] > x)) return 'bullish';
    if (v.every((x, i) => i === 0 || v[i - 1] < x)) return 'bearish';
    return 'mixed';
}

function volumeRatio(bars: Bar[], daily: boolean, now: Date): number | null {
    let last = bars.length - 1;
    // 장중이면 마지막 봉은 아직 차는 중이다(일봉은 오늘 봉일 때만). 그 앞의 끝난 봉으로 본다.
    if (
        last >= 0 &&
        isEtRegularSessionOpen(now) &&
        // 일봉의 시각은 그 거래일의 UTC 자정이다. ET로 바꾸면 전날이 되므로 UTC 날짜를 그대로 견준다.
        (!daily || new Date(bars[last].time * 1000).toISOString().slice(0, 10) === etDateOf(now))
    ) {
        last -= 1;
    }
    if (last < VOLUME_AVG_BARS) return null;
    const window = bars.slice(last - VOLUME_AVG_BARS, last);
    const avg = window.reduce((sum, b) => sum + b.volume, 0) / VOLUME_AVG_BARS;
    return avg > 0 && finite(bars[last].volume) ? bars[last].volume / avg : null;
}

export function basicAnalysis(
    bars: Bar[],
    indicators: IndicatorResult,
    /** 일봉인가. 분봉은 장중이면 마지막 봉이 늘 차는 중이다. */
    daily = true,
    now = new Date(),
): BasicAnalysis {
    const last = bars.length - 1;
    const ma = Object.fromEntries(
        BASIC_MA_PERIODS.map((p) => {
            const value = indicators.ma[p]?.[last];
            return [String(p), finite(value) ? value : null];
        }),
    );
    return {
        trend: classifyTrend(bars, indicators),
        ma,
        maAlignment: alignment(BASIC_MA_PERIODS.map((p) => ma[String(p)])),
        volumeRatio: volumeRatio(bars, daily, now),
        signals: detectSignals(bars, indicators)
            .filter((s) => bars[s.detectedAt] !== undefined)
            .map((s) => ({
                type: s.type,
                label: SIGNAL_LABELS[s.type] ?? s.type,
                direction: s.direction,
                phase: s.phase,
                time: bars[s.detectedAt].time,
            }))
            .sort((a, b) => b.time - a.time),
    };
}

/** 크로스와 다이버전스를 차트 표식으로. */
export function signalMarkers(signals: BasicSignal[]): ChartMarker[] {
    return signals.flatMap((s) => {
        const label = MARKER_LABELS[s.type];
        if (!label) return [];
        return [
            {
                time: s.time,
                label,
                position: s.direction === 'bullish' ? ('below' as const) : ('above' as const),
                tone: s.direction,
            },
        ];
    });
}
