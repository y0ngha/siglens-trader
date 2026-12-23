import {
    detectCandlePatternEntries,
    getCandlePatternLabel,
    getDetectionBars,
    getMultiCandlePatternLabel,
    getMultiPatternTrend,
    getSinglePatternTrend,
    OVERLAY_LEVEL_LABELS,
    selectLastCandlePatternEntries,
    type Bar,
} from '@y0ngha/siglens-core';
import { isFinitePositive } from '../../lib/validation.js';
import { plain } from './analysis-summary.js';

/**
 * 차트 작도 — 캔들에 얹는 표식·선·가격선. 구성은 siglens의 차트와 같다:
 * 캔들 패턴은 siglens-core가 봉에서 바로 찾고(LLM 없음), 차트 패턴·추세선·피보나치 같은 선과 지지·저항·진입·
 * 손절·목표 가격은 저장된 AI 기술적 분석(`chartOverlays`·`keyLevels`·`actionRecommendation`)에서 온다.
 */
export interface ChartMarker {
    time: number;
    label: string;
    position: 'above' | 'below';
    /** 화면이 모양·색을 고른다: bullish ▲ 초록, bearish ▼ 빨강, neutral ● 회색. */
    tone: 'bullish' | 'bearish' | 'neutral';
    /** 화면에서 따로 켜고 끄는 묶음의 이름(패턴 이름, 피보나치, 캔들 패턴, 지지 / 저항 등). */
    layer?: string;
}
export interface ChartLine {
    from: { time: number; value: number };
    to: { time: number; value: number };
    dashed: boolean;
    /** 같은 작도(패턴 하나)의 선은 같은 번호 — 화면이 번호로 색을 고른다. */
    group: number;
    layer?: string;
}
export type ChartLevelKind = 'support' | 'resistance' | 'entry' | 'stop' | 'target' | 'pattern';
export interface ChartLevel {
    price: number;
    label: string;
    kind: ChartLevelKind;
    layer?: string;
    /** 이 가격이 나온 근거(기본 분석이면 매물대, 이동평균 같은 출처, AI 분석이면 AI가 적은 이유). */
    note?: string;
}
export interface AnalysisDrawings {
    markers: ChartMarker[];
    lines: ChartLine[];
    levels: ChartLevel[];
    /** 차트에 그려진 작도의 이름(헤드앤숄더, 엘리어트 파동, 피보나치 등). 선만 보고는 무슨 패턴인지 알 수 없다. */
    patterns: string[];
}

/** 켜고 끄는 묶음의 이름. 작도(패턴, 피보나치 등)는 제 이름이 묶음이다. */
export const LAYER_CANDLE = '캔들 패턴';
export const LAYER_SIGNAL = '신호';
export const LAYER_KEY_LEVELS = '지지 / 저항';
/** AI 분석이 없을 때 긋는 siglens-core의 참고 가격대. */
export const LAYER_BASIC_LEVELS = '기본 지지 / 저항';
export const LAYER_TRADE_PLAN = '진입 / 손절 / 목표';
const LAYER_OTHER = '기타 작도';

/** 패턴이 아닌 작도의 이름. 패턴은 AI가 낸 이름(`patternSummaries`)을 쓴다. */
const OVERLAY_NAMES: Record<string, string> = {
    fibonacci: '피보나치',
    elliott: '엘리어트 파동',
    divergence: '다이버전스',
    trendline: '추세선',
};

export interface ChartDrawings extends AnalysisDrawings {
    /** 선·가격선의 출처인 AI 기술적 분석의 시각. 저장된 분석이 없으면 null(캔들 패턴만 있다). */
    analyzedAt: Date | null;
}

/** 가격선이 차트를 덮지 않게 — 지지·저항은 종류별로 이만큼만. */
const MAX_KEY_LEVELS = 3;
/**
 * 패턴의 가격선(피보나치 되돌림·확장 등)은 지금 가격에 가까운 것부터 이만큼만. 실제 분석 한 건이 11개를 냈고
 * (그중 둘은 가격의 1/3 아래였다) 가격축 이름표가 서로를 덮었다.
 */
const MAX_PATTERN_LEVELS = 4;

const record = (v: unknown): Record<string, unknown> =>
    v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const text = (v: unknown): string => (typeof v === 'string' ? v : '');

/** 최근 캔들 패턴(다봉 하나 + 단봉 하나까지) — siglens `useCandlePatternMarkers`와 같은 선택. */
export function candlePatternMarkers(bars: Bar[]): ChartMarker[] {
    const detection = getDetectionBars(bars);
    return selectLastCandlePatternEntries(detectCandlePatternEntries(bars)).flatMap((entry) => {
        const bar = detection[entry.barIndex];
        if (!bar) return [];
        const [label, tone] =
            entry.patternType === 'multi'
                ? [
                      getMultiCandlePatternLabel(entry.multiPattern),
                      getMultiPatternTrend(entry.multiPattern),
                  ]
                : [
                      getCandlePatternLabel(entry.singlePattern),
                      getSinglePatternTrend(entry.singlePattern),
                  ];
        // 상승 패턴은 봉 아래, 그 밖은 봉 위(siglens와 같은 자리).
        return [{ time: bar.time, label, tone, position: tone === 'bullish' ? 'below' : 'above' }];
    });
}

/** core가 작도의 가격선에 붙이는 이름 → 화면 말. 그 밖(피보나치 비율 등)은 그대로 쓴다. */
function levelLabel(label: string): string {
    if (label === OVERLAY_LEVEL_LABELS.breakout) return '돌파선';
    if (label === OVERLAY_LEVEL_LABELS.invalidation) return '무효화';
    if (label === OVERLAY_LEVEL_LABELS.wave5Cap) return '5파 상한';
    // 엘리어트의 목표에는 비율이 붙는다: "target 161.8%".
    return label.replace(/^target\b/, '목표가');
}

const roundPrice = (price: number) => Number(price.toFixed(price >= 1 ? 2 : 4));

/**
 * 저장된 AI 기술적 분석 한 건 → 작도. AI가 낸 JSON이라 모양을 믿지 않는다: 숫자가 아니거나 0 이하인 가격,
 * 차트에 없는 봉을 가리키는 점은 버린다(선 하나가 틀리면 그 선만 빠진다).
 */
export function analysisDrawings(
    result: unknown,
    barTimes: ReadonlySet<number>,
    /** 지금 가격(마지막 봉의 종가) — 패턴 가격선을 가까운 순으로 고르는 기준. 없으면 AI가 낸 순서. */
    lastPrice?: number,
): AnalysisDrawings {
    let parsed: unknown = result;
    if (typeof result === 'string') {
        try {
            parsed = JSON.parse(result);
        } catch {
            parsed = null;
        }
    }
    const root = record(parsed);
    const out: AnalysisDrawings = { markers: [], lines: [], levels: [], patterns: [] };
    const patternNames = new Map(
        list(root.patternSummaries).map((p) => [
            text(record(p).candidateId),
            text(record(p).patternName),
        ]),
    );
    const patternLevels: ChartLevel[] = [];
    // 패턴의 돌파선(넥라인)은 피보나치 비율선에 밀려 잘리면 안 된다. 상한과 따로 센다.
    const breakoutLevels: ChartLevel[] = [];
    const point = (v: unknown) => {
        const p = record(v);
        return typeof p.time === 'number' && barTimes.has(p.time) && isFinitePositive(p.price)
            ? { time: p.time, value: p.price }
            : null;
    };

    list(root.chartOverlays).forEach((overlay, group) => {
        const o = record(overlay);
        const drawn = () =>
            out.lines.length + out.markers.length + patternLevels.length + breakoutLevels.length;
        const drawnBefore = drawn();
        const name = patternNames.get(text(o.id)) || OVERLAY_NAMES[text(o.kind)];
        // 이름을 모르는 작도도 켜고 끌 수는 있어야 한다.
        const layer = name || LAYER_OTHER;
        for (const segment of list(o.segments)) {
            const s = record(segment);
            const from = point(s.from);
            const to = point(s.to);
            // 가격 pane의 선만 — 다이버전스의 RSI 쪽 선은 그릴 pane이 없다.
            if (s.pane !== 'price' || !from || !to || to.time <= from.time) continue;
            out.lines.push({ from, to, dashed: s.style === 'dashed', group, layer });
        }
        for (const level of list(o.levels)) {
            const l = record(level);
            if (!isFinitePositive(l.price)) continue;
            (text(l.label) === OVERLAY_LEVEL_LABELS.breakout ? breakoutLevels : patternLevels).push(
                {
                    price: roundPrice(l.price),
                    label: levelLabel(text(l.label)),
                    kind: 'pattern',
                    layer,
                },
            );
        }
        for (const label of list(o.labels)) {
            const l = record(label);
            const at = point(l.at);
            if (at && text(l.text)) {
                out.markers.push({
                    time: at.time,
                    label: text(l.text),
                    position: l.position === 'below' ? 'below' : 'above',
                    tone: 'neutral',
                    layer,
                });
            }
        }
        if (drawn() > drawnBefore && name) out.patterns.push(name);
    });

    out.patterns = [...new Set(out.patterns)];
    const distance = (l: ChartLevel) => (lastPrice ? Math.abs(l.price - lastPrice) : 0);
    out.levels.push(
        ...breakoutLevels,
        ...patternLevels.sort((a, b) => distance(a) - distance(b)).slice(0, MAX_PATTERN_LEVELS),
    );

    const keyLevels = record(root.keyLevels);
    for (const kind of ['support', 'resistance'] as const) {
        for (const level of list(keyLevels[kind]).slice(0, MAX_KEY_LEVELS)) {
            const { price, reason } = record(level);
            if (isFinitePositive(price)) {
                out.levels.push({
                    price,
                    label: kind === 'support' ? '지지' : '저항',
                    kind,
                    layer: LAYER_KEY_LEVELS,
                    // 좁은 칸에 이름처럼 적는다: 문장의 끝("구간이에요.")은 뗀다.
                    note:
                        plain(text(reason)).replace(/(?:이에요|예요|입니다)?\.?$/, '') || undefined,
                });
            }
        }
    }

    const action = record(root.actionRecommendation);
    // siglens-core는 AI의 손절·목표가 검증에 걸렸을 때만 `reconciledLevels`를 붙인다 — 있으면 그쪽이 맞는 값이다.
    const reconciled = record(action.reconciledLevels);
    const stopLoss = reconciled.stopLoss ?? action.stopLoss;
    const takeProfitPrices = reconciled.takeProfitPrices ?? action.takeProfitPrices;
    for (const price of list(action.entryPrices)) {
        if (isFinitePositive(price)) {
            out.levels.push({ price, label: 'AI 진입', kind: 'entry', layer: LAYER_TRADE_PLAN });
        }
    }
    if (isFinitePositive(stopLoss)) {
        out.levels.push({
            price: stopLoss,
            label: 'AI 손절',
            kind: 'stop',
            layer: LAYER_TRADE_PLAN,
        });
    }
    for (const price of list(takeProfitPrices)) {
        if (isFinitePositive(price)) {
            out.levels.push({ price, label: 'AI 목표', kind: 'target', layer: LAYER_TRADE_PLAN });
        }
    }
    return out;
}
