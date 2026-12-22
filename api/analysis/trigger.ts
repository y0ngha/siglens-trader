import { getSessionUser, isAuthenticated } from '../_lib/auth.js';
import { getDb } from '../_lib/db.js';
import { CHART_TIMEFRAMES } from '../_lib/timeframes.js';
import type { Timeframe } from '@y0ngha/siglens-core';
import {
    getAnalysisConfig,
    getEnabledWatchlist,
    getLatestAnalysisResult,
    saveAnalysisResult,
} from '../../lib/db/queries.js';
import { runTechnicalAnalysis } from '../../lib/analysis/run-technical.js';
import { extractSourceAnalyzedAt } from '../../lib/analysis/source-time.js';
import { getAnalysisReasoning } from '../../lib/analysis/types.js';
import type { RunAnalysisOptions } from '../../lib/analysis/types.js';
import { priorAnalysisStore, resolveApiKey, withDeadline } from '../cron/_analysis-io.js';

/**
 * 즉석 AI 기술적 분석 — 매매 화면에서 고른 종목의 일봉 분석을 지금 돌려 저장한다. 차트의 AI 작도(패턴·추세선·지지·저항·
 * 진입·손절·목표)는 저장된 분석에서 나오므로, 이 버튼이 봇의 신호가 없던 종목에도 작도를 만든다.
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
/** 진행 상태의 키: 같은 종목이라도 시간축이 다르면 다른 분석이다. */
const keyOf = (symbol: string, timeframe: string) => `${symbol}:${timeframe}`;
/** 이보다 새 분석이 있으면 다시 돌리지 않는다(`force`가 아니면) — 일봉 분석은 몇 분 사이에 달라지지 않고, 호출마다 돈이 든다. */
const FRESH_MS = 30 * 60_000;
const DEADLINE_MS = 300_000;
const MAX_RUNNING = 2;

// shortcut: 진행 상태가 프로세스 메모리에 있다, 서버를 여러 대로 늘리면 DB나 Redis로 옮긴다.
const running = new Set<string>();
const lastError = new Map<string, string>();

const json = (body: unknown, status = 200) => Response.json(body, { status });

async function run(
    symbol: string,
    timeframe: Timeframe,
    modelId: string,
    useByok: boolean,
    userId: string | null,
): Promise<void> {
    const db = getDb();
    const deadlineMs = Date.now() + DEADLINE_MS;
    const name = (await getEnabledWatchlist(db)).find((w) => w.symbol === symbol)?.companyName;
    const result = await withDeadline(
        runTechnicalAnalysis({
            symbol,
            companyName: name ?? symbol,
            modelId: modelId as RunAnalysisOptions['modelId'],
            userApiKey: useByok ? resolveApiKey(modelId) : undefined,
            // 분석을 요청한 회원으로 낸다(세션이 없는 Access·개발 우회 로그인이면 익명).
            userId,
            timeframe,
            priorAnalysisStore: priorAnalysisStore(db),
            deadlineMs,
            reasoning: getAnalysisReasoning('technical'),
        }),
        DEADLINE_MS,
    );
    if (result.status !== 'done' && result.status !== 'cached') {
        throw new Error(result.error ?? '분석 결과가 없습니다');
    }
    const savedAt = new Date();
    await saveAnalysisResult(db, {
        symbol,
        analysisType: 'technical',
        result: result.result,
        modelId,
        timeframe,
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
    const key = keyOf(symbol, timeframe);
    if (running.has(key)) return json({ status: 'running' }, 202);
    if (running.size >= MAX_RUNNING) {
        return json({ error: '다른 분석이 돌고 있습니다. 잠시 뒤에 다시 누르세요.' }, 429);
    }
    // 확인과 등록 사이에 await를 두지 않는다 — 두 탭의 같은 요청이 둘 다 통과해 LLM을 두 번 부른다.
    running.add(key);
    let started = false;
    try {
        const db = getDb();
        const latest = await getLatestAnalysisResult(db, symbol, 'technical');
        // `force` — 운영자가 "다시 분석"을 눌렀다. 새 분석이 있다는 답을 이미 보고 누른 것이라 가드를 건너뛴다.
        if (
            body.force !== true &&
            latest?.timeframe === timeframe &&
            Date.now() - latest.analyzedAt.getTime() < FRESH_MS
        ) {
            return json({ status: 'fresh' });
        }
        const config = await getAnalysisConfig(db, 'technical');
        if (!config.enabled) {
            return json({ error: '기술적 분석이 꺼져 있습니다. 설정에서 켜세요.' }, 409);
        }
        lastError.delete(key);
        const userId = (await getSessionUser(req))?.id ?? null;
        void run(symbol, timeframe, config.modelId, config.useByok, userId)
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

/** `?symbol=` — 돌고 있는가, 마지막 시도가 실패했는가. 결과 자체는 `/api/chart`가 준다. */
async function get(req: Request): Promise<Response> {
    if (!(await isAuthenticated(req))) return new Response('Forbidden', { status: 403 });
    const symbol = (new URL(req.url).searchParams.get('symbol') ?? '').trim().toUpperCase();
    if (!SYMBOL.test(symbol)) return json({ error: '종목을 확인하세요.' }, 400);
    const key = keyOf(symbol, new URL(req.url).searchParams.get('timeframe') ?? DEFAULT_TIMEFRAME);
    return json({
        status: running.has(key) ? 'running' : 'idle',
        error: lastError.get(key) ?? null,
    });
}

export const POST = post;
export const GET = get;
