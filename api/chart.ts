import {
    aggregateBarsToWeekly,
    analysisHistoryQuery,
    calculateIndicators,
    type IndicatorResult,
    type MarketDataProvider,
    type Timeframe,
} from '@y0ngha/siglens-core';
import { getDb } from './_lib/db.js';
import { isAuthenticated } from './_lib/auth.js';
import { NEWS_ANALYSIS_MAX_AGE_MS, summarizeAnalysis } from './_lib/analysis-summary.js';
import {
    basicAnalysis,
    indicatorFlows,
    signalMarkers,
    type BasicAnalysis,
} from './_lib/basic-analysis.js';
import {
    analysisDrawings,
    candlePatternMarkers,
    type ChartDrawings,
    LAYER_BASIC_LEVELS,
    LAYER_CANDLE,
    LAYER_SIGNAL,
    type ChartLevel,
} from './_lib/chart-drawings.js';
import { readExitRules } from './_lib/exit-rules.js';
import { extendedBarsProvider } from './_lib/extended-bars.js';
import { nextSession } from './_lib/session.js';
import { readMrParams } from './_lib/mr-config.js';
import { analysisTimeframe, CHART_TIMEFRAMES } from './_lib/timeframes.js';
import { getEnabledWatchlist, getLatestAnalysisResults } from '../lib/db/queries.js';
import { getMarketDataProvider } from '../lib/data/fmp-market-data-provider.js';
import { etDateOf } from '../lib/market-session.js';
import { ma5ExitPrice, readSymbol } from '../lib/strategy/mean-reversion.js';

const SYMBOL = /^[A-Z][A-Z0-9.-]{0,9}$/;
const VISIBLE_BARS = 130;
/** 단기, 중기, 중장기, 장기 + 봇 규칙의 추세선(200일). */
const MA_PERIODS = [5, 20, 60, 120, 200] as const;

const DAY_MS = 86_400_000;
/** 뉴스와 실적 분석을 쓰는 기간. 여기 없는 종류는 화면이 쓰지 않는다. */
const ANALYSIS_MAX_AGE_MS: Record<string, number> = {
    news: NEWS_ANALYSIS_MAX_AGE_MS,
    fundamental: 45 * DAY_MS,
};

const roundTo = (scale: number) => (n: number | null | undefined) =>
    typeof n === 'number' && Number.isFinite(n) ? Math.round(n * scale) / scale : null;
const round = roundTo(100);
/** RSI와 MFI. 화면에 적는 자리까지만 보낸다. */
const tenth = roundTo(10);
/** 싼 종목의 MACD와 이동평균. 두 자리로 자르면 0만 남거나 선이 계단이 된다. */
const fine = roundTo(10_000);

/** 차트에는 쪽마다 둘까지만 긋고 이름표에 "지지", "저항"만 적는다. 출처(`note`)까지 적으면 폰에서 최근 봉을 다 가린다. */
const BASIC_LEVELS_DRAWN = 2;
function basicLevels(basic: BasicAnalysis | null, perSide?: number): ChartLevel[] {
    if (!basic) return [];
    return (['support', 'resistance'] as const).flatMap((kind) =>
        basic.levels[kind].slice(0, perSide).map((l) => ({
            price: Math.round(l.price * 100) / 100,
            label: kind === 'support' ? '지지' : '저항',
            kind,
            layer: LAYER_BASIC_LEVELS,
            note: l.label,
        })),
    );
}
const isKeyLevel = (l: ChartLevel) => l.kind === 'support' || l.kind === 'resistance';

/**
 * 매매 화면의 차트 — 일봉, 이동평균, 지표(siglens-core `calculateIndicators`), 봇 규칙의 판독, 저장된 AI 분석,
 * 작도(캔들 패턴 + 저장된 AI 기술적 분석의 선·가격선, `_lib/chart-drawings.ts`).
 *
 * 봉을 못 읽으면 502다. 지표·규칙 판독·AI 분석은 부가 정보라 없으면 null·빈 배열로 준다(봉이 200개 미만인
 * 최근 상장 종목은 규칙 판독이 null이다).
 *
 * `extended=1`이면 정규장 밖의 봉과 가격까지 보고 읽는다(`_lib/extended-bars.ts`): 차트, 이동평균, 지표, 지지와 저항이 같은 봉에서
 * 나오고, AI 분석도 시간외까지 보고 한 것만 보인다. 거래량으로 읽는 것과 봇 규칙의 판독은 그래도 정규장 봉이다.
 */
async function handler(req: Request): Promise<Response> {
    if (!(await isAuthenticated(req))) return new Response('Forbidden', { status: 403 });
    if (req.method !== 'GET') return new Response(null, { status: 405 });

    const query = new URL(req.url, 'http://localhost').searchParams;
    const symbol = (query.get('symbol') ?? '').trim().toUpperCase();
    if (!SYMBOL.test(symbol)) return Response.json({ error: 'Invalid symbol' }, { status: 400 });
    const timeframe = (query.get('timeframe') ?? '1Day') as Timeframe;
    if (!Object.hasOwn(CHART_TIMEFRAMES, timeframe)) {
        return Response.json({ error: 'Invalid timeframe' }, { status: 400 });
    }
    const daily = timeframe === '1Day';
    const wantsExtended = query.get('extended') === '1';

    const from = new Date(Date.now() - CHART_TIMEFRAMES[timeframe] * DAY_MS)
        .toISOString()
        .slice(0, 10);
    const read = async (provider: MarketDataProvider) =>
        timeframe === '1Week'
            ? aggregateBarsToWeekly(await provider.getBars({ symbol, timeframe: '1Day', from }))
            : provider.getBars({ symbol, timeframe, from });
    let regular;
    let withExtended = null;
    try {
        [regular, withExtended] = await Promise.all([
            read(getMarketDataProvider()),
            wantsExtended
                ? read(extendedBarsProvider).catch((err) => {
                      console.warn('[chart] 시간외 조회 실패: 정규장만으로 보낸다', symbol, err);
                      return null;
                  })
                : null,
        ]);
    } catch (err) {
        return Response.json(
            { error: `봉 조회 실패: ${err instanceof Error ? err.message : String(err)}` },
            { status: 502 },
        );
    }
    if (!Array.isArray(regular) || regular.length === 0) {
        return Response.json({ error: `${symbol}의 봉이 없습니다.` }, { status: 502 });
    }
    const extended = withExtended != null && withExtended.length > 0;
    const bars = extended ? withExtended! : regular;

    const db = getDb();
    const indicators = calculateIndicators(bars);
    // 거래량으로 읽는 것은 정규장 봉으로 본다. 시간외를 보지 않으면 같은 봉이다.
    const regularRead = {
        bars: regular,
        indicators: extended ? calculateIndicators(regular) : indicators,
    };
    const start = Math.max(0, bars.length - VISIBLE_BARS);
    const macd = indicators.macd.slice(start);
    const last = bars.length - 1;
    // AI 없이 봉만으로 읽는 기본 분석. 계산이 던져도 차트는 나간다.
    let basic: BasicAnalysis | null = null;
    try {
        basic = basicAnalysis(bars, indicators, timeframe, new Date(), regularRead);
    } catch (err) {
        console.warn('[chart] 기본 분석 계산 실패: 기본 분석 없이 보낸다', symbol, err);
    }

    // 봇 규칙은 정규장 일봉의 규칙이다. 다른 시간축에서는 읽지 않고, 시간외 가격도 넣지 않는다.
    const dailyBars = !daily
        ? []
        : regular.map((b) => ({
              date: new Date(b.time * 1000).toISOString().slice(0, 10),
              open: b.open,
              high: b.high,
              low: b.low,
              close: b.close,
          }));
    const reading = daily ? readSymbol(dailyBars) : null;
    const [params, storedAnalyses, watched, exitRuleOf] = await Promise.all([
        reading ? readMrParams(db).catch(() => null) : null,
        getLatestAnalysisResults(db, symbol).catch(() => []),
        reading
            ? getEnabledWatchlist(db).then(
                  (rows) => rows.some((w) => w.symbol === symbol),
                  () => null,
              )
            : null,
        reading ? readExitRules(db).catch(() => null) : null,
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
    const analysedAs = analysisTimeframe(timeframe, extended);
    const analysis = analysisRows
        // 기술적 분석은 보고 있는 시간축의 것만: 5분봉을 보면서 일봉 분석의 요약을 읽으면 안 된다.
        .filter((r) => r.analysisType !== 'technical' || r.timeframe === analysedAs)
        .filter((r) => !seen.has(r.analysisType) && seen.add(r.analysisType))
        .map(summarizeAnalysis);

    // 작도 — 화면에 보이는 봉 위에만 얹는다. 실패해도 차트는 나간다.
    const visibleTimes = new Set(bars.slice(start).map((b) => b.time));
    // 같은 시간축의 분석만: 다른 시간축의 선은 이 차트의 봉에 맞지 않고, 그 가격선은 다른 시야의 것이다.
    const technical = analysisRows.find(
        (r) => r.analysisType === 'technical' && r.timeframe === analysedAs,
    );
    let drawings: ChartDrawings = {
        markers: [],
        lines: [],
        levels: [],
        patterns: [],
        analyzedAt: null,
    };
    // 분석이 낸 가격의 목록(분석 탭, 주문칸, 손절과 익절칸이 같이 쓴다). 차트의 선과 같은 것이고, 기본 지지 / 저항만 더 많다.
    let levels = basicLevels(basic);
    try {
        const fromAi = analysisDrawings(technical?.result, visibleTimes, bars.at(-1)?.close);
        // AI가 지지, 저항을 내지 않았으면 core의 참고 가격대를 쓴다. AI 것이 있으면 그쪽만.
        const withKeyLevels = (perSide?: number) =>
            fromAi.levels.some(isKeyLevel)
                ? fromAi.levels
                : [...fromAi.levels, ...basicLevels(basic, perSide)];
        levels = withKeyLevels().filter((l) => l.kind !== 'pattern');
        drawings = {
            markers: [
                // 거래량이 없는 마지막 봉은 시간외 가격 하나뿐이다. 캔들의 모양이 아니다.
                ...candlePatternMarkers(bars.at(-1)!.volume > 0 ? bars : bars.slice(0, -1)).map(
                    (m) => ({ ...m, layer: LAYER_CANDLE }),
                ),
                ...signalMarkers(basic?.signals ?? []).map((m) => ({ ...m, layer: LAYER_SIGNAL })),
                ...fromAi.markers,
            ]
                .filter((m) => visibleTimes.has(m.time))
                .sort((a, b) => a.time - b.time),
            lines: fromAi.lines,
            levels: withKeyLevels(BASIC_LEVELS_DRAWN),
            patterns: fromAi.patterns,
            analyzedAt: technical?.analyzedAt ?? null,
        };
    } catch (err) {
        console.warn('[chart] 작도 계산 실패: 작도 없이 보낸다', symbol, err);
    }

    // 화면에 적는 자리까지 줄인 값으로 판정한다("70.0, 중립"이 되지 않게).
    const shown = (i: IndicatorResult) => ({
        ...i,
        rsi: i.rsi.map(tenth),
        mfi: i.mfi.map(tenth),
    });
    const flows = indicatorFlows(bars, shown(indicators), {
        bars: regular,
        indicators: shown(regularRead.indicators),
    });

    return Response.json({
        symbol,
        timeframe,
        /** 시간외까지 보고 읽었는가. 요청했는데 false면 시간외를 읽지 못해 정규장만으로 읽은 것이다. */
        extended,
        /** 스위치 반대쪽으로 받아 둔 이 시간축의 AI 분석이 있는가. */
        otherAnalysis: analysisRows.some(
            (r) =>
                r.analysisType === 'technical' &&
                r.timeframe === analysisTimeframe(timeframe, !extended),
        ),
        bars: bars.slice(start).map((b) => ({
            time: b.time,
            open: b.open,
            high: b.high,
            low: b.low,
            close: b.close,
            volume: b.volume,
        })),
        ma: Object.fromEntries(
            MA_PERIODS.map((p) => [p, (indicators.ma[p] ?? []).slice(start).map(fine)]),
        ),
        // 차트 아래 창에 그리는 지표. 봉과 같은 길이다.
        oscillators: {
            rsi: indicators.rsi.slice(start).map(round),
            macd: macd.map((m) => fine(m.macd)),
            signal: macd.map((m) => fine(m.signal)),
            histogram: macd.map((m) => fine(m.histogram)),
        },
        /** 지표마다 지금 상태가 며칠째이고 앞은 어땠는지. */
        flows,
        indicators: {
            rsi14: tenth(indicators.rsi[last]),
            // 부호로 강세와 약세를 가르므로 싼 종목의 작은 값도 0으로 자르지 않는다.
            macdHistogram: fine(indicators.macd[last]?.histogram),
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
                      watched,
                      // 이 종목을 봇이 사고파는 규칙. 지수 규칙의 종목에는 위의 RSI(2) 조건이 쓰이지 않는다.
                      byIndex: exitRuleOf?.(symbol).exitRule === 'index',
                      // 다음 마감이 이 가격 위면 5일선을 넘은 것이다. `sma5`는 지금 가격을 따라 움직여 문턱이 아니다.
                      exitPrice: round(
                          ma5ExitPrice(dailyBars, etDateOf(nextSession(new Date(), 'close'))),
                      ),
                  }
                : null,
        basic: basic && {
            // `basic.levels`도 그대로 나간다: 배포하는 순간 열려 있던 옛 화면(v0.48 이하)이 읽는다. 새 화면은 아래 `levels`를 쓴다.
            ...basic,
            ma: Object.fromEntries(Object.entries(basic.ma).map(([p, v]) => [p, round(v)])),
            structure: { ...basic.structure, adx: round(basic.structure.adx) },
            volume: {
                ratio: round(basic.volume.ratio),
                mfi: tenth(basic.volume.mfi),
                cmf: round(basic.volume.cmf),
            },
        },
        levels,
        analysis,
        drawings,
    });
}

export const GET = handler;
