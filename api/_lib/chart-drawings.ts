import {
    detectCandlePatternEntries,
    getCandlePatternLabel,
    getDetectionBars,
    getMultiCandlePatternLabel,
    getMultiPatternTrend,
    getSinglePatternTrend,
    selectLastCandlePatternEntries,
    type Bar,
} from '@y0ngha/siglens-core';
import { isFinitePositive } from '../../lib/validation.js';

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
}
export interface ChartLine {
    from: { time: number; value: number };
    to: { time: number; value: number };
    dashed: boolean;
    /** 같은 작도(패턴 하나)의 선은 같은 번호 — 화면이 번호로 색을 고른다. */
    group: number;
}
export type ChartLevelKind = 'support' | 'resistance' | 'entry' | 'stop' | 'target' | 'pattern';
export interface ChartLevel {
    price: number;
    label: string;
    kind: ChartLevelKind;
}
export interface AnalysisDrawings {
    markers: ChartMarker[];
    lines: ChartLine[];
    levels: ChartLevel[];
}

export interface ChartDrawings extends AnalysisDrawings {
    /** 선·가격선의 출처인 AI 기술적 분석의 시각. 저장된 분석이 없으면 null(캔들 패턴만 있다). */
    analyzedAt: Date | null;
}

/** 가격선이 차트를 덮지 않게 — 지지·저항은 종류별로 이만큼만. */
const MAX_KEY_LEVELS = 3;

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

/**
 * 저장된 AI 기술적 분석 한 건 → 작도. AI가 낸 JSON이라 모양을 믿지 않는다: 숫자가 아니거나 0 이하인 가격,
 * 차트에 없는 봉을 가리키는 점은 버린다(선 하나가 틀리면 그 선만 빠진다).
 */
export function analysisDrawings(result: unknown, barTimes: ReadonlySet<number>): AnalysisDrawings {
    let parsed: unknown = result;
    if (typeof result === 'string') {
        try {
            parsed = JSON.parse(result);
        } catch {
            parsed = null;
        }
    }
    const root = record(parsed);
    const out: AnalysisDrawings = { markers: [], lines: [], levels: [] };
    const point = (v: unknown) => {
        const p = record(v);
        return typeof p.time === 'number' && barTimes.has(p.time) && isFinitePositive(p.price)
            ? { time: p.time, value: p.price }
            : null;
    };

    list(root.chartOverlays).forEach((overlay, group) => {
        const o = record(overlay);
        for (const segment of list(o.segments)) {
            const s = record(segment);
            const from = point(s.from);
            const to = point(s.to);
            // 가격 pane의 선만 — 다이버전스의 RSI 쪽 선은 그릴 pane이 없다.
            if (s.pane !== 'price' || !from || !to || to.time <= from.time) continue;
            out.lines.push({ from, to, dashed: s.style === 'dashed', group });
        }
        for (const level of list(o.levels)) {
            const l = record(level);
            if (isFinitePositive(l.price)) {
                out.levels.push({ price: l.price, label: text(l.label), kind: 'pattern' });
            }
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
                });
            }
        }
    });

    const keyLevels = record(root.keyLevels);
    for (const kind of ['support', 'resistance'] as const) {
        for (const level of list(keyLevels[kind]).slice(0, MAX_KEY_LEVELS)) {
            const price = record(level).price;
            if (isFinitePositive(price)) {
                out.levels.push({ price, label: kind === 'support' ? '지지' : '저항', kind });
            }
        }
    }

    const action = record(root.actionRecommendation);
    // siglens-core는 AI의 손절·목표가 검증에 걸렸을 때만 `reconciledLevels`를 붙인다 — 있으면 그쪽이 맞는 값이다.
    const reconciled = record(action.reconciledLevels);
    const stopLoss = reconciled.stopLoss ?? action.stopLoss;
    const takeProfitPrices = reconciled.takeProfitPrices ?? action.takeProfitPrices;
    for (const price of list(action.entryPrices)) {
        if (isFinitePositive(price)) out.levels.push({ price, label: '진입', kind: 'entry' });
    }
    if (isFinitePositive(stopLoss)) {
        out.levels.push({ price: stopLoss, label: '손절', kind: 'stop' });
    }
    for (const price of list(takeProfitPrices)) {
        if (isFinitePositive(price)) out.levels.push({ price, label: '목표', kind: 'target' });
    }
    return out;
}
