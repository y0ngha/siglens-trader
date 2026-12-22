import {
    aggregateBarsToWeekly,
    analysisHistoryQuery,
    calculateIndicators,
    getCandlePatternLabel,
    getMultiCandlePatternLabel,
    type CandlePattern,
    type MarketBackdropReading,
    type MultiCandlePattern,
    type Timeframe,
} from '@y0ngha/siglens-core';
import { getDb } from './_lib/db.js';
import { isAuthenticated } from './_lib/auth.js';
import { basicAnalysis, signalMarkers, type BasicAnalysis } from './_lib/basic-analysis.js';
import {
    analysisDrawings,
    candlePatternMarkers,
    type ChartDrawings,
    LAYER_BASIC_LEVELS,
    LAYER_CANDLE,
    LAYER_SIGNAL,
    type ChartLevel,
} from './_lib/chart-drawings.js';
import { readMrParams } from './_lib/mr-config.js';
import { CHART_TIMEFRAMES } from './_lib/timeframes.js';
import { getLatestAnalysisResults } from '../lib/db/queries.js';
import { getMarketDataProvider } from '../lib/data/fmp-market-data-provider.js';
import { readSymbol } from '../lib/strategy/mean-reversion.js';

const SYMBOL = /^[A-Z][A-Z0-9.-]{0,9}$/;
const VISIBLE_BARS = 130;
/** 단기, 중기, 중장기, 장기 + 봇 규칙의 추세선(200일). */
const MA_PERIODS = [5, 20, 60, 120, 200] as const;
/** AI 분석의 패턴, 캔들, 전략 해석 한 줄. 원문은 길어 앞부분만 보낸다. */
const DETAIL_SUMMARY_CHARS = 600;

const DAY_MS = 86_400_000;
/** 뉴스와 실적 분석을 쓰는 기간. 지난 이야기를 지금 주가의 이유로 읽으면 안 된다. 여기 없는 종류는 화면이 쓰지 않는다. */
const ANALYSIS_MAX_AGE_MS: Record<string, number> = { news: 7 * DAY_MS, fundamental: 45 * DAY_MS };

const round = (n: number | null | undefined) =>
    typeof n === 'number' && Number.isFinite(n) ? Math.round(n * 100) / 100 : null;

/** AI가 쓴 글에서 굵게 표시, 줄표, 가운뎃점을 걷어낸다. 화면의 문구와 같은 규칙이다. */
const plain = (text: string) =>
    text
        .replace(/\*\*/g, '')
        // 숫자 바로 앞의 짧은 줄표는 음수 기호다("후 –3.5%"). 지우면 손실이 이익으로 읽힌다.
        .replace(/(?<![\d%])–(?=\$?\d)/g, '-')
        .replace(/^[ \t]*[·—–][ \t]*/gm, '')
        .replace(/([\d%])[ \t]*[—–][ \t]*(?=\$?\d)/g, '$1 ~ ')
        .replace(/[ \t]*[·—–][ \t]*/g, ', ');

/** 저장된 AI 분석 한 건에서 화면이 쓰는 것만 — 원문 JSON은 크다. */
function summarize(row: { analysisType: string; result: unknown; analyzedAt: Date | null }) {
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

const BASIC_LEVELS_DRAWN = 2;
function basicLevels(basic: BasicAnalysis | null): ChartLevel[] {
    if (!basic) return [];
    return (['support', 'resistance'] as const).flatMap((kind) =>
        basic.levels[kind].slice(0, BASIC_LEVELS_DRAWN).map((l) => ({
            price: Math.round(l.price * 100) / 100,
            // 출처(전고점, 피벗 등)까지 적으면 폰에서 최근 봉을 다 가린다. 출처는 분석 탭의 목록에 있다.
            label: kind === 'support' ? '지지' : '저항',
            kind,
            layer: LAYER_BASIC_LEVELS,
        })),
    );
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

/**
 * 매매 화면의 차트 — 일봉, 이동평균, 지표(siglens-core `calculateIndicators`), 봇 규칙의 판독, 저장된 AI 분석,
 * 작도(캔들 패턴 + 저장된 AI 기술적 분석의 선·가격선, `_lib/chart-drawings.ts`).
 *
 * 봉을 못 읽으면 502다. 지표·규칙 판독·AI 분석은 부가 정보라 없으면 null·빈 배열로 준다(봉이 200개 미만인
 * 최근 상장 종목은 규칙 판독이 null이다).
 */
async function handler(req: Request): Promise<Response> {
    if (!(await isAuthenticated(req))) return new Response('Forbidden', { status: 403 });
    if (req.method !== 'GET') return new Response(null, { status: 405 });

    const symbol = (new URL(req.url, 'http://localhost').searchParams.get('symbol') ?? '')
        .trim()
        .toUpperCase();
    if (!SYMBOL.test(symbol)) return Response.json({ error: 'Invalid symbol' }, { status: 400 });
    const timeframe = (new URL(req.url, 'http://localhost').searchParams.get('timeframe') ??
        '1Day') as Timeframe;
    if (!Object.hasOwn(CHART_TIMEFRAMES, timeframe)) {
        return Response.json({ error: 'Invalid timeframe' }, { status: 400 });
    }
    const daily = timeframe === '1Day';

    let bars;
    try {
        const from = new Date(Date.now() - CHART_TIMEFRAMES[timeframe] * DAY_MS)
            .toISOString()
            .slice(0, 10);
        const provider = getMarketDataProvider();
        bars =
            timeframe === '1Week'
                ? aggregateBarsToWeekly(await provider.getBars({ symbol, timeframe: '1Day', from }))
                : await provider.getBars({ symbol, timeframe, from });
    } catch (err) {
        return Response.json(
            { error: `봉 조회 실패: ${err instanceof Error ? err.message : String(err)}` },
            { status: 502 },
        );
    }
    if (!Array.isArray(bars) || bars.length === 0) {
        return Response.json({ error: `${symbol}의 봉이 없습니다.` }, { status: 502 });
    }

    const db = getDb();
    const indicators = calculateIndicators(bars);
    const start = Math.max(0, bars.length - VISIBLE_BARS);
    const last = bars.length - 1;
    // AI 없이 봉만으로 읽는 기본 분석. 계산이 던져도 차트는 나간다.
    let basic: BasicAnalysis | null = null;
    try {
        basic = basicAnalysis(bars, indicators, timeframe);
    } catch (err) {
        console.warn('[chart] 기본 분석 계산 실패: 기본 분석 없이 보낸다', symbol, err);
    }

    // 봇 규칙은 일봉 규칙이다. 다른 시간축에서는 읽지 않는다.
    const reading = !daily
        ? null
        : readSymbol(
              bars.map((b) => ({
                  date: new Date(b.time * 1000).toISOString().slice(0, 10),
                  open: b.open,
                  high: b.high,
                  low: b.low,
                  close: b.close,
              })),
          );
    const [params, storedAnalyses] = await Promise.all([
        reading ? readMrParams(db).catch(() => null) : null,
        getLatestAnalysisResults(db, symbol).catch(() => []),
    ]);
    // 오래된 분석은 없는 것으로 본다. 몇 달 전의 지지, 손절선이 지금 차트에 그려지면 안 된다. 기술적 분석은 core가 다음
    // 분석의 참고로 삼는 기간까지, 그리고 화면의 첫 봉보다 앞서지 않은 것만 쓴다.
    const now = Date.now();
    const maxAge: Record<string, number> = {
        ...ANALYSIS_MAX_AGE_MS,
        technical: Math.min(analysisHistoryQuery(timeframe).sinceMs, now - bars[start].time * 1000),
    };
    const analysisRows = storedAnalyses.filter(
        (r) => now - new Date(r.analyzedAt ?? now).getTime() < (maxAge[r.analysisType] ?? 0),
    );
    // 최신순으로 온다 — 유형마다 첫 행이 최신이다.
    const seen = new Set<string>();
    const analysis = analysisRows
        // 기술적 분석은 보고 있는 시간축의 것만: 5분봉을 보면서 일봉 분석의 요약을 읽으면 안 된다.
        .filter((r) => r.analysisType !== 'technical' || r.timeframe === timeframe)
        .filter((r) => !seen.has(r.analysisType) && seen.add(r.analysisType))
        .map(summarize);

    // 작도 — 화면에 보이는 봉 위에만 얹는다. 실패해도 차트는 나간다.
    const visibleTimes = new Set(bars.slice(start).map((b) => b.time));
    // 같은 시간축의 분석만: 다른 시간축의 선은 이 차트의 봉에 맞지 않고, 그 가격선은 다른 시야의 것이다.
    const technical = analysisRows.find(
        (r) => r.analysisType === 'technical' && r.timeframe === timeframe,
    );
    let drawings: ChartDrawings = {
        markers: [],
        lines: [],
        levels: [],
        patterns: [],
        analyzedAt: null,
    };
    try {
        const fromAi = analysisDrawings(technical?.result, visibleTimes, bars.at(-1)?.close);
        drawings = {
            markers: [
                ...candlePatternMarkers(bars).map((m) => ({ ...m, layer: LAYER_CANDLE })),
                ...signalMarkers(basic?.signals ?? []).map((m) => ({ ...m, layer: LAYER_SIGNAL })),
                ...fromAi.markers,
            ]
                .filter((m) => visibleTimes.has(m.time))
                .sort((a, b) => a.time - b.time),
            lines: fromAi.lines,
            // AI가 지지, 저항을 내지 않았으면 core의 참고 가격대를 긋는다(가까운 둘씩). AI 것이 있으면 그쪽만.
            levels: fromAi.levels.some((l) => l.kind === 'support' || l.kind === 'resistance')
                ? fromAi.levels
                : [...fromAi.levels, ...basicLevels(basic)],
            patterns: fromAi.patterns,
            analyzedAt: technical?.analyzedAt ?? null,
        };
    } catch (err) {
        console.warn('[chart] 작도 계산 실패: 작도 없이 보낸다', symbol, err);
    }

    return Response.json({
        symbol,
        timeframe,
        bars: bars.slice(start).map((b) => ({
            time: b.time,
            open: b.open,
            high: b.high,
            low: b.low,
            close: b.close,
            volume: b.volume,
        })),
        ma: Object.fromEntries(
            MA_PERIODS.map((p) => [p, (indicators.ma[p] ?? []).slice(start).map(round)]),
        ),
        indicators: {
            rsi14: round(indicators.rsi[last]),
            macdHistogram: round(indicators.macd[last]?.histogram),
            bollingerUpper: round(indicators.bollinger[last]?.upper),
            bollingerLower: round(indicators.bollinger[last]?.lower),
        },
        // 봇 규칙이 이 종목을 어떻게 읽는가(종목 조건만 — 시장 국면·예산·한도는 여기서 보지 않는다).
        rule:
            reading && params
                ? {
                      rsi2: round(reading.rsi2),
                      rsiEntry: params.rsiEntry,
                      sma5: round(reading.sma5),
                      sma200: round(reading.sma200),
                      aboveTrend: reading.price > reading.sma200,
                      entrySignal: reading.price > reading.sma200 && reading.rsi2 < params.rsiEntry,
                  }
                : null,
        basic: basic && {
            ...basic,
            ma: Object.fromEntries(Object.entries(basic.ma).map(([p, v]) => [p, round(v)])),
            structure: { ...basic.structure, adx: round(basic.structure.adx) },
            levels: {
                support: basic.levels.support.map((l) => ({ ...l, price: round(l.price) })),
                resistance: basic.levels.resistance.map((l) => ({ ...l, price: round(l.price) })),
            },
            volume: {
                ratio: round(basic.volume.ratio),
                mfi: round(basic.volume.mfi),
                cmf: round(basic.volume.cmf),
            },
        },
        analysis,
        drawings,
    });
}

export const GET = handler;
