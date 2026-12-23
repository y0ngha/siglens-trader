import { getSessionUser, isAuthenticated } from '../_lib/auth.js';
import { getDb } from '../_lib/db.js';
import { extendedBarsProvider } from '../_lib/extended-bars.js';
import { analysisTimeframe, CHART_TIMEFRAMES } from '../_lib/timeframes.js';
import type { Timeframe } from '@y0ngha/siglens-core';
import {
    getAnalysisConfig,
    getEnabledWatchlist,
    getRecentAnalysisResults,
    saveAnalysisResult,
} from '../../lib/db/queries.js';
import { runNewsAnalysis } from '../../lib/analysis/run-news.js';
import { runTechnicalAnalysis } from '../../lib/analysis/run-technical.js';
import { extractSourceAnalyzedAt } from '../../lib/analysis/source-time.js';
import { getAnalysisReasoning } from '../../lib/analysis/types.js';
import type { RunAnalysisOptions } from '../../lib/analysis/types.js';
import {
    newsCardStore,
    priorAnalysisStore,
    resolveApiKey,
    withDeadline,
} from '../cron/_analysis-io.js';

/**
 * 즉석 AI 분석 — 매매 화면에서 고른 종목의 분석을 지금 돌려 저장한다. 두 가지다.
 *
 * - `technical`(기본): 고른 시간축의 기술적 분석. 차트의 AI 작도(패턴·추세선·지지·저항·진입·손절·목표)는 저장된 분석에서
 *   나오므로, 이 버튼이 봇의 신호가 없던 종목에도 작도를 만든다.
 * - `news`: 최근 7일 뉴스를 읽고 지금 주가를 움직이는 것이 무엇인지 정리한다. 시간축과 무관하다.
 *
 * `extended: true`면 기술적 분석이 정규장 밖의 봉과 가격까지 본다. 정규장만 본 분석과 따로 돌고 따로 저장된다(`analysisTimeframe`).
 *
 * review 크론과 같은 러너·같은 tier(`ANALYSIS_TIER` — siglens 회원 등급이 받는 정보를 모두 받는다; 비회원 등급이면 core가
 * 지지·저항·진입·손절·목표를 걸러 내 작도가 서지 않는다)로, **요청한 회원**(로그인한 운영자)의 id를 실어 돈다.
 * **주문과 무관하다** — 결과는 `analysis_results`에만 쌓인다.
 *
 * LLM 호출은 수십 초가 걸려 요청 안에서 기다리지 않는다: POST는 시작만 하고 202를 주고, 화면이 GET으로 끝났는지 묻는다.
 */
const SYMBOL = /^[A-Z][A-Z0-9.-]{0,9}$/;
const DEFAULT_TIMEFRAME: Timeframe = '1Day';
const TIMEFRAMES = new Set<string>(Object.keys(CHART_TIMEFRAMES));
const TYPES = ['technical', 'news'] as const;
type AnalysisType = (typeof TYPES)[number];
/** 무엇을 돌리는가. 같은 종목이라도 시간축이 다르거나 시간외를 보느냐가 다르면 다른 분석이다. */
interface Target {
    symbol: string;
    type: AnalysisType;
    timeframe: Timeframe;
    extended: boolean;
}
/** 저장하는 시간축. 뉴스는 시간축이 없지만 review 크론과 같이 일봉으로 적는다(같은 날의 리뷰가 이 행을 다시 쓴다). */
const storedTimeframe = ({ type, timeframe, extended }: Target) =>
    type === 'news' ? DEFAULT_TIMEFRAME : analysisTimeframe(timeframe, extended);
/** 진행 상태의 키. */
const keyOf = (target: Target) =>
    `${target.symbol}:${target.type === 'news' ? 'news' : storedTimeframe(target)}`;
const TYPE_LABEL: Record<AnalysisType, string> = { technical: '기술적', news: '뉴스' };
/** 이보다 새 분석이 있으면 다시 돌리지 않는다(`force`가 아니면) — 일봉 분석은 몇 분 사이에 달라지지 않고, 호출마다 돈이 든다. */
const FRESH_MS = 30 * 60_000;
const DEADLINE_MS = 300_000;
const MAX_RUNNING = 2;

// shortcut: 진행 상태가 프로세스 메모리에 있다, 서버를 여러 대로 늘리면 DB나 Redis로 옮긴다.
const running = new Set<string>();
const lastError = new Map<string, string>();

const json = (body: unknown, status = 200) => Response.json(body, { status });

async function run(
    target: Target,
    modelId: string,
    useByok: boolean,
    userId: string | null,
): Promise<void> {
    const { type, symbol, timeframe, extended } = target;
    const db = getDb();
    const deadlineMs = Date.now() + DEADLINE_MS;
    const name = (await getEnabledWatchlist(db)).find((w) => w.symbol === symbol)?.companyName;
    const result = await withDeadline(
        (type === 'news' ? runNewsAnalysis : runTechnicalAnalysis)({
            symbol,
            companyName: name ?? symbol,
            modelId: modelId as RunAnalysisOptions['modelId'],
            userApiKey: useByok ? resolveApiKey(modelId) : undefined,
            // 분석을 요청한 회원으로 낸다(세션이 없는 Access·개발 우회 로그인이면 익명).
            userId,
            timeframe,
            // 누른 것은 지금 돌리라는 뜻이다. core가 돌려쓰는 지난 결과를 새 분석이라고 적지 않는다.
            force: true,
            ...(type === 'news'
                ? { cardStore: newsCardStore(db) }
                : {
                      priorAnalysisStore: priorAnalysisStore(db, extended),
                      ...(extended && { extendedBars: extendedBarsProvider }),
                  }),
            deadlineMs,
            reasoning: getAnalysisReasoning(type),
        }),
        DEADLINE_MS,
    );
    if (result.status !== 'done' && result.status !== 'cached') {
        throw new Error(
            result.error ??
                (type === 'news' ? '분석할 최근 뉴스가 없습니다.' : '분석 결과가 없습니다.'),
        );
    }
    const savedAt = new Date();
    await saveAnalysisResult(db, {
        symbol,
        analysisType: type,
        result: result.result,
        modelId,
        timeframe: storedTimeframe(target),
        analyzedAt: savedAt,
        sourceAnalyzedAt: extractSourceAnalyzedAt(result.result, savedAt),
    });
}

async function post(req: Request): Promise<Response> {
    if (!(await isAuthenticated(req))) return new Response('Forbidden', { status: 403 });
    if (req.method !== 'POST') return new Response(null, { status: 405 });

    const body = (await req.json().catch(() => null)) as {
        symbol?: unknown;
        force?: unknown;
        timeframe?: unknown;
        type?: unknown;
        extended?: unknown;
    } | null;
    if (!body) return json({ error: 'Invalid JSON' }, 400);
    if (!body.symbol || typeof body.symbol !== 'string') {
        return json({ error: 'Missing symbol' }, 400);
    }
    const symbol = body.symbol.trim().toUpperCase();
    if (!SYMBOL.test(symbol)) return json({ error: '종목을 확인하세요.' }, 400);
    const timeframe = (body.timeframe ?? DEFAULT_TIMEFRAME) as Timeframe;
    if (typeof timeframe !== 'string' || !TIMEFRAMES.has(timeframe)) {
        return json({ error: '시간축을 확인하세요.' }, 400);
    }
    const type = (body.type ?? 'technical') as AnalysisType;
    if (!TYPES.includes(type)) return json({ error: '분석 종류를 확인하세요.' }, 400);
    const target = { symbol, type, timeframe, extended: body.extended === true };
    const key = keyOf(target);
    if (running.has(key)) return json({ status: 'running' }, 202);
    if (running.size >= MAX_RUNNING) {
        return json({ error: '다른 분석이 진행 중입니다. 잠시 뒤에 다시 시도하세요.' }, 429);
    }
    // 확인과 등록 사이에 await를 두지 않는다 — 두 탭의 같은 요청이 둘 다 통과해 LLM을 두 번 부른다.
    running.add(key);
    let started = false;
    try {
        const db = getDb();
        const recent = await getRecentAnalysisResults(db, {
            symbol,
            type,
            timeframe: storedTimeframe(target),
            limit: 1,
            since: new Date(Date.now() - FRESH_MS),
        });
        // `force` — 운영자가 "다시 분석"을 눌렀다. 새 분석이 있다는 답을 이미 보고 누른 것이라 가드를 건너뛴다.
        if (body.force !== true && recent.length > 0) return json({ status: 'fresh' });
        const config = await getAnalysisConfig(db, type);
        if (!config.enabled) {
            return json(
                { error: `${TYPE_LABEL[type]} 분석이 꺼져 있습니다. 설정에서 켜세요.` },
                409,
            );
        }
        lastError.delete(key);
        const userId = (await getSessionUser(req))?.id ?? null;
        void run(target, config.modelId, config.useByok, userId)
            .catch((err) => {
                const message = (err instanceof Error ? err.message : String(err)).replace(
                    /^Error: /,
                    '',
                );
                console.warn('[analysis/trigger] 분석 실패', key, message);
                lastError.set(
                    key,
                    message === 'run_deadline' ? '분석이 시간 안에 끝나지 않았습니다.' : message,
                );
            })
            .finally(() => running.delete(key));
        started = true;
        return json({ status: 'running' }, 202);
    } finally {
        if (!started) running.delete(key);
    }
}

/** `?symbol=&type=&timeframe=&extended=` — 돌고 있는가, 마지막 시도가 실패했는가. 결과 자체는 `/api/chart`가 준다. */
async function get(req: Request): Promise<Response> {
    if (!(await isAuthenticated(req))) return new Response('Forbidden', { status: 403 });
    const params = new URL(req.url).searchParams;
    const symbol = (params.get('symbol') ?? '').trim().toUpperCase();
    if (!SYMBOL.test(symbol)) return json({ error: '종목을 확인하세요.' }, 400);
    const key = keyOf({
        symbol,
        type: params.get('type') === 'news' ? 'news' : 'technical',
        timeframe: (params.get('timeframe') ?? DEFAULT_TIMEFRAME) as Timeframe,
        extended: params.get('extended') === '1',
    });
    return json({
        status: running.has(key) ? 'running' : 'idle',
        error: lastError.get(key) ?? null,
    });
}

export const POST = post;
export const GET = get;
