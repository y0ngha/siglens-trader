import { calculateIndicators } from '@y0ngha/siglens-core';
import { getDb } from './_lib/db.js';
import { isAuthenticated } from './_lib/auth.js';
import {
    analysisDrawings,
    candlePatternMarkers,
    type ChartDrawings,
} from './_lib/chart-drawings.js';
import { readMrParams } from './_lib/mr-config.js';
import { getLatestAnalysisResults } from '../lib/db/queries.js';
import { getMarketDataProvider } from '../lib/data/fmp-market-data-provider.js';
import { readSymbol } from '../lib/strategy/mean-reversion.js';

const SYMBOL = /^[A-Z][A-Z0-9.-]{0,9}$/;
/** 200일선을 그리려면 화면에 보이는 봉보다 200봉이 더 필요하다 — 달력 500일이면 약 345거래일. */
const LOOKBACK_DAYS = 500;
const VISIBLE_BARS = 130;
const MA_PERIODS = [5, 20, 200] as const;

const round = (n: number | null | undefined) =>
    typeof n === 'number' && Number.isFinite(n) ? Math.round(n * 100) / 100 : null;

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
    return {
        type: row.analysisType,
        signal: typeof signal === 'string' ? signal : null,
        summary: typeof obj.summary === 'string' ? obj.summary : null,
        analyzedAt: row.analyzedAt,
    };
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

    let bars;
    try {
        const from = new Date(Date.now() - LOOKBACK_DAYS * 86_400_000).toISOString().slice(0, 10);
        bars = await getMarketDataProvider().getBars({ symbol, timeframe: '1Day', from });
    } catch (err) {
        return Response.json(
            { error: `일봉 조회 실패: ${err instanceof Error ? err.message : String(err)}` },
            { status: 502 },
        );
    }
    if (!Array.isArray(bars) || bars.length === 0) {
        return Response.json({ error: `${symbol}의 일봉이 없습니다.` }, { status: 502 });
    }

    const db = getDb();
    const indicators = calculateIndicators(bars);
    const start = Math.max(0, bars.length - VISIBLE_BARS);
    const last = bars.length - 1;

    const reading = readSymbol(
        bars.map((b) => ({
            date: new Date(b.time * 1000).toISOString().slice(0, 10),
            open: b.open,
            high: b.high,
            low: b.low,
            close: b.close,
        })),
    );
    const [params, analysisRows] = await Promise.all([
        reading ? readMrParams(db).catch(() => null) : null,
        getLatestAnalysisResults(db, symbol).catch(() => []),
    ]);
    // 최신순으로 온다 — 유형마다 첫 행이 최신이다.
    const seen = new Set<string>();
    const analysis = analysisRows
        .filter((r) => !seen.has(r.analysisType) && seen.add(r.analysisType))
        .map(summarize);

    // 작도 — 화면에 보이는 봉 위에만 얹는다. 실패해도 차트는 나간다.
    const visibleTimes = new Set(bars.slice(start).map((b) => b.time));
    // 일봉 분석만: 다른 시간축의 선은 이 차트의 봉에 맞지 않고, 그 가격선은 다른 시야의 것이다.
    const technical = analysisRows.find(
        (r) => r.analysisType === 'technical' && r.timeframe === '1Day',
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
            markers: [...candlePatternMarkers(bars), ...fromAi.markers]
                .filter((m) => visibleTimes.has(m.time))
                .sort((a, b) => a.time - b.time),
            lines: fromAi.lines,
            levels: fromAi.levels,
            patterns: fromAi.patterns,
            analyzedAt: technical?.analyzedAt ?? null,
        };
    } catch (err) {
        console.warn('[chart] 작도 계산 실패: 작도 없이 보낸다', symbol, err);
    }

    return Response.json({
        symbol,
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
        analysis,
        drawings,
    });
}

export const GET = handler;
