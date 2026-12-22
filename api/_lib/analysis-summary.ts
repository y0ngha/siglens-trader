import {
    getCandlePatternLabel,
    getMultiCandlePatternLabel,
    type CandlePattern,
    type MarketBackdropReading,
    type MultiCandlePattern,
} from '@y0ngha/siglens-core';

/** 뉴스 분석을 쓰는 기간. 지난 이야기를 지금 주가의 이유로 읽으면 안 된다. */
export const NEWS_ANALYSIS_MAX_AGE_MS = 7 * 86_400_000;
/** AI 분석의 패턴, 캔들, 전략 해석 한 줄. 원문은 길어 앞부분만 보낸다. */
const DETAIL_SUMMARY_CHARS = 600;

/** AI가 쓴 글과 기사 제목에서 굵게 표시, 줄표, 가운뎃점을 걷어낸다. 화면의 문구와 같은 규칙이다. */
export const plain = (text: string) =>
    text
        .replace(/\*\*/g, '')
        // 신용등급의 음수 기호("AA–"). 쉼표로 바꾸면 한 단계 높은 등급으로 읽힌다.
        .replace(/\b([A-D]{1,3})[–−](?![\w])/g, '$1-')
        // 숫자 바로 앞의 짧은 줄표는 음수 기호다("후 –3.5%"). 지우면 손실이 이익으로 읽힌다.
        .replace(/(?<![\d%])–(?=\$?\d)/g, '-')
        .replace(/^[ \t]*[·—–][ \t]*/gm, '')
        .replace(/([\d%])[ \t]*[—–][ \t]*(?=\$?\d)/g, '$1 ~ ')
        .replace(/[ \t]*[·—–][ \t]*/g, ', ');

/** 저장된 AI 분석 한 건에서 화면이 쓰는 것만 — 원문 JSON은 크다. */
export function summarizeAnalysis(row: {
    analysisType: string;
    result: unknown;
    analyzedAt: Date | null;
}) {
    let obj: Record<string, unknown> = {};
    try {
        const parsed: unknown =
            typeof row.result === 'string' ? JSON.parse(row.result) : row.result;
        if (parsed && typeof parsed === 'object') obj = parsed as Record<string, unknown>;
    } catch {
        // 손상된 행 — 신호·요약 없이 시각만 보여준다.
    }
    const signal = obj.trend ?? obj.overallSentiment ?? obj.signal;
    // 뉴스 분석의 요약은 "지금 주가를 움직이는 것"이다.
    const summary = obj.summary ?? obj.currentDriverKo;
    return {
        type: row.analysisType,
        details: analysisDetails(obj),
        signal: typeof signal === 'string' ? signal : null,
        summary: typeof summary === 'string' ? plain(summary) : null,
        events: textList(obj.keyEventsKo),
        upcoming: textList(obj.upcomingEventsKo),
        market: marketReading(obj.marketBackdrop),
        analyzedAt: row.analyzedAt,
    };
}

const MAX_NEWS_EVENTS = 5;
const textList = (value: unknown): string[] =>
    (Array.isArray(value) ? value : [])
        .filter((v): v is string => typeof v === 'string' && v.trim() !== '')
        .slice(0, MAX_NEWS_EVENTS)
        .map(plain);

/** 시장(S&P 500)의 추세와 시장 대비 등락. siglens-core가 봉에서 계산해 분석에 붙인 값이다. 모양이 다르면 null. */
function marketReading(value: unknown) {
    const m = value && typeof value === 'object' ? (value as Partial<MarketBackdropReading>) : {};
    if (typeof m.label !== 'string' || !Array.isArray(m.relative)) return null;
    return {
        label: m.label,
        trend: typeof m.trend === 'string' ? m.trend : null,
        relative: m.relative.flatMap((r) =>
            typeof r?.symbolPct === 'number' && typeof r?.benchmarkPct === 'number'
                ? [{ sessions: r.sessions, symbolPct: r.symbolPct, benchmarkPct: r.benchmarkPct }]
                : [],
        ),
    };
}

/** AI가 캔들 이름 대신 core의 식별자(`three_outside_up`)를 적어 내는 일이 있다. 아는 식별자면 한국어 이름으로. */
const candleName = (name: string): string =>
    getCandlePatternLabel(name as CandlePattern) ??
    getMultiCandlePatternLabel(name as MultiCandlePattern) ??
    name;

/**
 * AI 기술적 분석이 찾은 패턴, 캔들, 전략의 해석. 차트의 선이 "무엇"인지와 "왜"인지를 화면에 적는다.
 * 찾지 못했다고 한 항목(`detected: false`)과 이름이나 해석이 없는 항목은 뺀다.
 */
function analysisDetails(obj: Record<string, unknown>) {
    const rows = (key: string, kind: 'pattern' | 'candle' | 'strategy', nameKey: string) =>
        (Array.isArray(obj[key]) ? (obj[key] as unknown[]) : []).flatMap((raw) => {
            const item = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
            const name = item[nameKey];
            const summary = item.summary;
            if (item.detected === false || typeof name !== 'string' || typeof summary !== 'string')
                return [];
            return [
                {
                    kind,
                    name: kind === 'candle' ? candleName(name) : name,
                    trend: typeof item.trend === 'string' ? item.trend : null,
                    summary: plain(summary).slice(0, DETAIL_SUMMARY_CHARS),
                },
            ];
        });
    return [
        ...rows('patternSummaries', 'pattern', 'patternName'),
        ...rows('candlePatterns', 'candle', 'patternName'),
        ...rows('strategyResults', 'strategy', 'strategyName'),
    ];
}
