import {
    classifyMaStack,
    classifyTrend,
    computeIndicatorStateRuns,
    computeMarketReference,
    computeRelativeVolume,
    detectSignals,
    US_EQUITY_SESSION,
    type Bar,
    type IndicatorResult,
    type MaStackDirection,
    type ReferenceLevel,
    type SignalDirection,
    type SignalPhase,
    type SignalType,
    type StateRun,
    type Timeframe,
    type TrendState,
    type TrendStructure,
} from '@y0ngha/siglens-core';
import type { ChartMarker } from './chart-drawings.js';

/**
 * AI 없이 봉만으로 읽는 기본 분석. **계산은 전부 siglens-core다**: 추세 `classifyTrend`, 이동평균 배열
 * `classifyMaStack`, 거래량 `computeRelativeVolume`, 구조와 가격대 `computeMarketReference`, 신호 `detectSignals`,
 * 상태가 며칠째인지 `computeIndicatorStateRuns`.
 * 여기서는 화면이 쓸 모양으로 고르고 이름만 붙인다. 새 판독이 필요하면 core에 더한다. AI 분석은 이 위에 패턴
 * 해석과 가격 레벨을 더한다.
 */

/** 화면에 적는 신호 이름. `Record<SignalType, …>`이라 core가 신호를 늘리면 컴파일이 여기를 가리킨다. */
export const SIGNAL_LABELS: Record<SignalType, string> = {
    rsi_oversold: 'RSI 과매도',
    rsi_overbought: 'RSI 과매수',
    golden_cross: '골든크로스(50/200)',
    death_cross: '데드크로스(50/200)',
    short_ma_bullish_cross: '단기 골든크로스(20/50)',
    short_ma_bearish_cross: '단기 데드크로스(20/50)',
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
    cmf_bullish_flip: 'CMF 매집 전환',
    cmf_bearish_flip: 'CMF 분산 전환',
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
    short_ma_bullish_cross: '단기 골든',
    short_ma_bearish_cross: '단기 데드',
    rsi_bullish_divergence: '상승 다이버전스',
    rsi_bearish_divergence: '하락 다이버전스',
};

/** 단기, 중기, 중장기, 장기 이동평균. */
export const BASIC_MA_PERIODS = [5, 20, 60, 120] as const;

export interface BasicSignal {
    type: SignalType;
    label: string;
    direction: SignalDirection;
    /** `expected`는 아직 확정되지 않은 조짐이다. */
    phase: SignalPhase;
    /** 신호가 난 봉의 시각(초). */
    time: number;
}

/** 가까운 가격대 한 줄(siglens-core의 참고 레벨: 이동평균, 피벗, 매물대, 피보나치 등). */
export interface BasicLevel {
    price: number;
    /** 무엇의 가격인가(`MA200`, `최대 매물대`, `피보나치 61.8%` 등). */
    label: string;
}

/** core가 영어로 붙인 가격대 이름 → 화면 말. 여기 없는 이름(`MA200`, `EMA20`, `VWAP`)은 그대로 쓴다. */
const LEVEL_NAMES: ReadonlyArray<readonly [RegExp, string]> = [
    [/^Fib ABC ext /, '피보나치 파동 확장 '],
    [/^Fib ext /, '피보나치 확장 '],
    [/^Fib /, '피보나치 '],
    [/^POC$/, '최대 매물대'],
    [/^VAH$/, '매물대 상단'],
    [/^VAL$/, '매물대 하단'],
    [/^Swing high$/, '전고점'],
    [/^Swing low$/, '전저점'],
    [/^Round .*/, '라운드 피겨'],
    [/^Pivot PP$/, '피벗 중심'],
    [/^Pivot /, '피벗 '],
    [/^Camarilla /, '카마릴라 '],
    [/^Kumo A$/, '일목 선행스팬 1'],
    [/^Kumo B$/, '일목 선행스팬 2'],
    [/^(BB|Keltner) upper$/, '$1 상단'],
    [/^(BB|Keltner) lower$/, '$1 하단'],
    [/^Donchian high$/, '돈치안 상단'],
    [/^Donchian low$/, '돈치안 하단'],
    [/^Supertrend$/, '슈퍼트렌드'],
    [/^AVWAP \(swing high\)$/, '고점 기준 VWAP'],
    [/^AVWAP \(swing low\)$/, '저점 기준 VWAP'],
];
export function levelName(label: string): string {
    const hit = LEVEL_NAMES.find(([pattern]) => pattern.test(label));
    if (!hit) return label;
    return label
        .replace(hit[0], hit[1])
        .replace(/^BB /, '볼린저 ')
        .replace(/^Keltner /, '켈트너 ');
}

export interface BasicAnalysis {
    trend: TrendState;
    /** 기간별 마지막 값. 봉이 모자라면 null. */
    ma: Record<string, number | null>;
    /** 5 > 20 > 60 > 120이면 정배열(`bullish`), 반대면 역배열, 그 밖은 혼조. 값이 둘 미만이면 null. */
    maStack: MaStackDirection | null;
    /** core의 추세 구조(중기 구간): 고점 / 저점 흐름, 추세장인지 횡보장인지, ADX(봉이 모자라면 null). */
    structure: Pick<TrendStructure, 'swingStructure' | 'regime' | 'adx'>;
    /**
     * 거래량. `ratio`: 마지막으로 **끝난** 봉 ÷ 그 앞 20봉 평균(장중에 차고 있는 봉은 덜 찬 값이라 쓰지 않는다).
     * `mfi`(0 ~ 100), `cmf`(−1 ~ 1)는 core 지표의 마지막 값.
     */
    volume: { ratio: number | null; mfi: number | null; cmf: number | null };
    /** 지금 가격에서 가까운 지지 / 저항(중기 구간, 각 3개까지). 가격에 붙어 있는 레벨은 뺀다. */
    levels: { support: BasicLevel[]; resistance: BasicLevel[] };
    signals: BasicSignal[];
}

const MAX_BASIC_LEVELS = 3;
const finite = (n: number | null | undefined): n is number =>
    typeof n === 'number' && Number.isFinite(n);
const lastOf = (series: (number | null)[] | undefined) => {
    const value = series?.at(-1);
    return finite(value) ? value : null;
};

/** 봉과 그 봉에서 계산한 지표. */
export interface ReadBars {
    bars: Bar[];
    indicators: IndicatorResult;
}

/**
 * `regular`는 시간외 봉이 섞인 `bars`를 읽을 때 정규장만의 봉이다. 거래량으로 읽는 것(거래량 비율, 매집, 자금 흐름)은 그것으로 본다: 시간외의
 * 거래량은 정규장과 견줄 수 없고, 데이장의 봉은 거래량을 모른다.
 */
export function basicAnalysis(
    bars: Bar[],
    indicators: IndicatorResult,
    timeframe: Timeframe = '1Day',
    now = new Date(),
    regular: ReadBars = { bars, indicators },
): BasicAnalysis {
    const last = bars.length - 1;
    const ma = Object.fromEntries(
        BASIC_MA_PERIODS.map((p) => {
            const value = indicators.ma[p]?.[last];
            return [String(p), finite(value) ? value : null];
        }),
    );
    const clock = { session: US_EQUITY_SESSION, now };
    const reference = computeMarketReference(bars, indicators, timeframe, { clock }).medium;
    const near = (levels: ReferenceLevel[] | undefined): BasicLevel[] =>
        (levels ?? [])
            .filter((l) => !l.atPrice && finite(l.price))
            .slice(0, MAX_BASIC_LEVELS)
            .map((l) => ({ price: l.price, label: levelName(l.label) }));
    return {
        trend: classifyTrend(bars, indicators),
        ma,
        maStack: classifyMaStack(indicators, BASIC_MA_PERIODS),
        structure: {
            swingStructure: reference.structure.swingStructure,
            regime: reference.structure.regime,
            adx: finite(reference.structure.adx) ? reference.structure.adx : null,
        },
        volume: {
            ratio: computeRelativeVolume(regular.bars, timeframe, clock),
            mfi: lastOf(regular.indicators.mfi),
            cmf: lastOf(regular.indicators.cmf),
        },
        levels: {
            support: near(reference.levels.support),
            resistance: near(reference.levels.resistance),
        },
        signals: (regular.bars === bars
            ? signalsOf(regular)
            : [
                  ...signalsOf({ bars, indicators }).filter((s) => !VOLUME_SIGNALS.has(s.type)),
                  ...signalsOf(regular).filter((s) => VOLUME_SIGNALS.has(s.type)),
              ]
        ).sort((a, b) => b.time - a.time),
    };
}

/** 거래량으로 내는 신호. 거래량 판독과 같은 봉에서 찾아야 목록과 판독이 어긋나지 않는다. */
const VOLUME_SIGNALS: ReadonlySet<SignalType> = new Set([
    'cmf_bullish_flip',
    'cmf_bearish_flip',
    'mfi_oversold_bounce',
    'mfi_overbought_reversal',
]);
const signalsOf = ({ bars, indicators }: ReadBars): BasicSignal[] =>
    detectSignals(bars, indicators)
        .filter((s) => bars[s.detectedAt] !== undefined)
        .map((s) => ({
            type: s.type,
            label: SIGNAL_LABELS[s.type] ?? s.type,
            direction: s.direction,
            phase: s.phase,
            time: bars[s.detectedAt].time,
        }));

/** 화면이 띠로 그리는 봉 수(일봉이면 약 석 달). */
export const FLOW_BARS = 60;

/** 같은 상태가 이어진 구간. `atLeast`면 받아 온 봉의 맨 앞에서 시작한 것이라 실제로는 더 길 수 있다. */
export interface FlowRun {
    state: string;
    bars: number;
    atLeast?: true;
}

/** 띠에 그릴 만큼만, 적어도 지금과 바로 앞의 구간은 남긴다. 오래된 것부터. */
function recentRuns(runs: readonly StateRun<string>[]): FlowRun[] {
    const kept: FlowRun[] = [];
    let covered = 0;
    for (let i = runs.length - 1; i >= 0 && (covered < FLOW_BARS || kept.length < 2); i--) {
        covered += runs[i].bars;
        kept.unshift({ ...runs[i], ...(i === 0 && { atLeast: true as const }) });
    }
    return kept;
}

/**
 * 지표마다 지금 상태가 며칠째인지와 그 앞의 상태(마지막이 지금). 상태는 core의 이름 그대로 보내고 화면이 말로 바꾼다.
 * 값이 없으면(봉이 모자라면) 빈 배열이다.
 */
export function indicatorFlows(
    bars: Bar[],
    indicators: IndicatorResult,
    regular: ReadBars = { bars, indicators },
) {
    const runsOf = (r: ReadBars) =>
        computeIndicatorStateRuns(r.bars, r.indicators, BASIC_MA_PERIODS);
    const runs = runsOf({ bars, indicators });
    const volume = regular.bars === bars ? runs : runsOf(regular);
    return {
        ma: Object.fromEntries(
            BASIC_MA_PERIODS.map((p) => [String(p), recentRuns(runs.priceVsMa[p])]),
        ),
        trend: recentRuns(runs.trend),
        maStack: recentRuns(runs.maStack),
        macd: recentRuns(runs.macdHistogram),
        rsi: recentRuns(runs.rsi),
        bollinger: recentRuns(runs.bollinger),
        cmf: recentRuns(volume.cmf),
        mfi: recentRuns(volume.mfi),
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
