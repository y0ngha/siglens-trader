import { getDb } from './_lib/db.js';
import { isAuthenticated } from './_lib/auth.js';
import { BOT_BUDGET_KEYS } from './_lib/bot-budget.js';
import {
    getAllConfig,
    setConfigValue,
    deleteConfigValue,
    getAllWatchlist,
    addToWatchlist,
    removeFromWatchlist,
    toggleWatchlistItem,
    getAllAnalysisConfigs,
    updateAnalysisConfig,
    getNotificationConfig,
    updateNotificationConfig,
    getConfigValue,
    getOpenPositions,
} from '../lib/db/queries.js';
import { EXECUTE_INTERVALS, isExecuteInterval } from '../lib/strategy/execute-interval.js';
import {
    SOFT_REGIME_MAX_POSITIONS,
    SOFT_REGIME_MIN_POSITIONS,
} from '../lib/strategy/mean-reversion.js';
import { DIGEST_HOUR_MAX, DIGEST_HOUR_MIN } from '../lib/notification/quiet-hours.js';

/**
 * 관심종목 상한. 종전 5는 종목마다 매시간 LLM 분석 5축이 돌던 시절의 비용 상한이었다. 지금은 규칙이
 * 가격만 보고 AI는 신호가 난 종목에만 불리므로(docs/specs/2026-09-24-daily-mean-reversion-design.md §5)
 * 종목 수의 비용은 FMP 호출뿐이다. 30은 판단 틱 한 번의 일봉·시세 조회(종목당 2회)가 실행 마감
 * 안에 여유 있게 끝나는 수다.
 */
export const MAX_WATCHLIST_SIZE = 50;

async function handler(req: Request): Promise<Response> {
    if (!(await isAuthenticated(req))) return new Response('Forbidden', { status: 403 });

    const db = getDb();

    if (req.method === 'GET') {
        const [configs, watchlistItems, analysisConfigs, notificationConfigs] = await Promise.all([
            getAllConfig(db),
            getAllWatchlist(db),
            getAllAnalysisConfigs(db),
            getNotificationConfig(db),
        ]);

        return Response.json({
            config: configs,
            watchlist: watchlistItems,
            analysis: analysisConfigs,
            notification: notificationConfigs,
        });
    }

    if (req.method === 'POST') {
        let body: unknown;
        try {
            body = await req.json();
        } catch {
            return Response.json({ error: 'Invalid JSON body' }, { status: 400 });
        }

        if (!body || typeof body !== 'object' || !('type' in body)) {
            return Response.json({ error: 'Missing "type" field' }, { status: 400 });
        }

        const payload = body as Record<string, unknown>;

        // 칸 수·종목/총 노출·일일 손실 한도는 설정이 아니다 — 계좌 총자산에서 도출한다
        // (docs/specs/2026-10-05-equity-scaled-sizing-design.md). 그 키를 저장하려 하면 400.
        const ALLOWED_CONFIG_KEYS = new Set([
            ...BOT_BUDGET_KEYS,
            'trading_mode',
            'trading_enabled',
            'max_trades_per_day',
            'execute_interval_min',
            'dry_run_cash_usd',
            'mr_rsi_entry',
            'mr_max_hold_days',
            'mr_stop_atr',
            'mr_regime_filter',
            'mr_soft_regime_enabled',
            'mr_enabled',
            'idx_track_enabled',
            'idx_orders_1x',
            'idx_orders_3x',
            'alloc_etf_pct',
            'alloc_lev_pct',
            'alloc_cash_bracket',
            'mr_weekend_entry_block',
            'mr_soft_regime_max_positions',
            'dry_run_cost_bps',
            'digest_hour_kst',
        ]);

        const NUMERIC_CONFIG_KEYS = new Set([
            ...BOT_BUDGET_KEYS,
            'max_trades_per_day',
            'dry_run_cash_usd',
            'mr_rsi_entry',
            'mr_max_hold_days',
            'mr_stop_atr',
            'mr_soft_regime_max_positions',
            'alloc_etf_pct',
            'alloc_lev_pct',
            'dry_run_cost_bps',
            'digest_hour_kst',
        ]);

        const BOOLEAN_CONFIG_KEYS = new Set([
            'trading_enabled',
            'mr_regime_filter',
            'mr_soft_regime_enabled',
            'mr_enabled',
            'idx_track_enabled',
            'idx_orders_1x',
            'idx_orders_3x',
            'alloc_cash_bracket',
            'mr_weekend_entry_block',
        ]);

        /**
         * 전략 파라미터의 키별 범위(스펙 §6). 양 끝은 "그 값을 넘으면 규칙이 다른 전략이 되는" 지점이다 —
         * RSI(2) 기준 50은 과매도가 아니라 중립이고, 보유 60거래일은 단기 반전이 아니라 추세 보유다.
         * 손절 배수 0은 "손절 없음"이라 허용한다. 범위가 없는 숫자 키는 아래 공통 범위(0~1,000,000)를 쓴다.
         */
        const NUMERIC_BOUNDS: Record<string, { min: number; max: number; integer?: boolean }> = {
            mr_rsi_entry: { min: 1, max: 50 },
            mr_max_hold_days: { min: 1, max: 60, integer: true },
            mr_stop_atr: { min: 0, max: 20 },
            // 소프트 국면 캡의 동시 보유 상한 — 8은 칸 수 K의 최댓값(`MAX_SLOTS`)이라 그 위는 캡이 아니다.
            // 범위는 mean-reversion.ts의 SOFT_REGIME_MIN/MAX_POSITIONS와 같다.
            mr_soft_regime_max_positions: {
                min: SOFT_REGIME_MIN_POSITIONS,
                max: SOFT_REGIME_MAX_POSITIONS,
                integer: true,
            },
            dry_run_cost_bps: { min: 0, max: 100 },
            // 지수 ETF 묶음의 몫(총자산 대비 %). 합 ≤ 100은 설정 화면이 두 값을 함께 보고 막는다 — 키를 하나씩 저장하는
            // 이 API에서 저장된 값과 견주면 두 값을 같이 바꿀 때 틀린다. 합이 넘은 채 저장돼도 런타임은 기본값을 쓴다
            // (`allocationShares`).
            alloc_etf_pct: { min: 0, max: 100, integer: true },
            alloc_lev_pct: { min: 0, max: 100, integer: true },
            // 아침 다이제스트 시각(KST). 수면 모드는 00:00부터 이 시각 전까지 — 0은 "수면 모드 없음",
            // 24는 시각이 아니다. 범위는 quiet-hours의 DIGEST_HOUR_MIN/MAX와 같다.
            digest_hour_kst: { min: DIGEST_HOUR_MIN, max: DIGEST_HOUR_MAX, integer: true },
        };

        switch (payload.type) {
            case 'config': {
                const { key, value } = payload;
                if (typeof key !== 'string') {
                    return Response.json({ error: 'Missing "key" field' }, { status: 400 });
                }
                if (!ALLOWED_CONFIG_KEYS.has(key)) {
                    return Response.json(
                        { error: `Unknown config key: "${key}"` },
                        { status: 400 },
                    );
                }
                // 예산을 비우면 제한이 없어진다: 행을 지운다. 빈칸이 0으로 저장되면 그 계좌에서 봇이 새로 사지 않는다.
                if (BOT_BUDGET_KEYS.has(key) && value === null) {
                    await deleteConfigValue(db, key);
                    return Response.json({ success: true });
                }
                if (key === 'trading_mode') {
                    const ALLOWED_MODES = new Set(['dry_run', 'semi_auto', 'auto']);
                    if (!ALLOWED_MODES.has(value as string)) {
                        return Response.json(
                            { error: 'trading_mode must be one of: dry_run, semi_auto, auto' },
                            { status: 400 },
                        );
                    }
                    // positions에는 어느 모드에서 연 포지션인지 남지 않는다. dry_run ↔ 실거래 경계를
                    // 열린 포지션째 넘으면, 실거래 모드는 브로커에 없는 모의 포지션에 실제 매도를 내고
                    // (반대로 dry_run은 실제 주식을 모의로 팔아 장부에서 지운다) 장부와 계좌가 갈라진다.
                    // 경계를 넘을 때는 포지션을 먼저 비우게 한다. semi_auto ↔ auto는 둘 다 실계좌라 무관.
                    const current = (await getConfigValue<string>(db, 'trading_mode')) ?? 'dry_run';
                    const crossesDryRun = (current === 'dry_run') !== (value === 'dry_run');
                    if (crossesDryRun) {
                        const open = await getOpenPositions(db);
                        if (open.length > 0) {
                            return Response.json(
                                {
                                    error: `열린 포지션이 있어 ${current} → ${String(value)} 전환을 막았습니다 (${open.map((p) => p.symbol).join(', ')}). 포지션을 모두 청산한 뒤 전환하세요.`,
                                },
                                { status: 409 },
                            );
                        }
                    }
                }
                if (BOOLEAN_CONFIG_KEYS.has(key) && typeof value !== 'boolean') {
                    return Response.json({ error: `${key} must be a boolean` }, { status: 400 });
                }
                // 실행 간격은 열거값이다(5·10분) — 이유는 `EXECUTE_INTERVALS` 주석. `parseExecuteInterval`
                // (손상된 행을 조용히 기본값으로 되돌리는 런타임 방어)을 여기 쓰지 않는 이유는, API가
                // 거부해야 운영자가 오타를 알기 때문이다.
                if (key === 'execute_interval_min' && !isExecuteInterval(value)) {
                    return Response.json(
                        {
                            error: `execute_interval_min must be one of: ${EXECUTE_INTERVALS.join(', ')}`,
                        },
                        { status: 400 },
                    );
                }
                if (NUMERIC_CONFIG_KEYS.has(key)) {
                    const MAX_VALUE = 1_000_000;
                    if (
                        typeof value !== 'number' ||
                        !Number.isFinite(value) ||
                        value < 0 ||
                        value > MAX_VALUE
                    ) {
                        return Response.json(
                            {
                                error: `"${key}" must be a number between 0 and ${MAX_VALUE.toLocaleString()}`,
                            },
                            { status: 400 },
                        );
                    }
                    const bounds = NUMERIC_BOUNDS[key];
                    if (
                        bounds &&
                        (value < bounds.min ||
                            value > bounds.max ||
                            (bounds.integer === true && !Number.isInteger(value)))
                    ) {
                        return Response.json(
                            {
                                error: `${key} must be ${bounds.integer ? 'an integer ' : ''}between ${bounds.min} and ${bounds.max}`,
                            },
                            { status: 400 },
                        );
                    }
                }
                await setConfigValue(db, key, value);
                return Response.json({ success: true });
            }

            case 'watchlist': {
                const { action } = payload;
                if (action === 'add') {
                    const { symbol, companyName } = payload;
                    if (typeof symbol !== 'string' || typeof companyName !== 'string') {
                        return Response.json(
                            { error: 'Missing "symbol" or "companyName"' },
                            { status: 400 },
                        );
                    }
                    const currentWatchlist = await getAllWatchlist(db);
                    if (currentWatchlist.length >= MAX_WATCHLIST_SIZE) {
                        return Response.json(
                            {
                                error: `감시 종목은 최대 ${MAX_WATCHLIST_SIZE}개까지 설정 가능합니다`,
                            },
                            { status: 400 },
                        );
                    }
                    const result = await addToWatchlist(db, symbol, companyName);
                    return Response.json({ success: true, data: result });
                }
                if (action === 'remove') {
                    const { id } = payload;
                    if (typeof id !== 'number') {
                        return Response.json({ error: 'Missing "id"' }, { status: 400 });
                    }
                    await removeFromWatchlist(db, id);
                    return Response.json({ success: true });
                }
                if (action === 'toggle') {
                    const { id, enabled } = payload;
                    if (typeof id !== 'number' || typeof enabled !== 'boolean') {
                        return Response.json(
                            { error: 'Missing "id" or "enabled"' },
                            { status: 400 },
                        );
                    }
                    await toggleWatchlistItem(db, id, enabled);
                    return Response.json({ success: true });
                }
                return Response.json({ error: 'Invalid watchlist action' }, { status: 400 });
            }

            case 'analysis': {
                const { analysisType, updates } = payload;
                if (typeof analysisType !== 'string' || !updates || typeof updates !== 'object') {
                    return Response.json(
                        { error: 'Missing "analysisType" or "updates"' },
                        { status: 400 },
                    );
                }
                // AI 리뷰(`entry_review`)가 쓰는 분석 3종과 리뷰 모델 자체(스펙 §5).
                const ALLOWED_ANALYSIS_TYPES = new Set([
                    'technical',
                    'news',
                    'fundamental',
                    'entry_review',
                ]);
                if (!ALLOWED_ANALYSIS_TYPES.has(analysisType)) {
                    return Response.json({ error: 'Unknown analysis type' }, { status: 400 });
                }
                await updateAnalysisConfig(
                    db,
                    analysisType,
                    updates as { modelId?: string; enabled?: boolean; useByok?: boolean },
                );
                return Response.json({ success: true });
            }

            case 'notification': {
                const { channel, updates } = payload;
                if (typeof channel !== 'string' || !updates || typeof updates !== 'object') {
                    return Response.json(
                        { error: 'Missing "channel" or "updates"' },
                        { status: 400 },
                    );
                }
                const ALLOWED_CHANNELS = new Set(['email']);
                if (!ALLOWED_CHANNELS.has(channel)) {
                    return Response.json(
                        { error: 'Unknown notification channel' },
                        { status: 400 },
                    );
                }
                await updateNotificationConfig(
                    db,
                    channel,
                    updates as { enabled?: boolean; target?: string; events?: string[] },
                );
                return Response.json({ success: true });
            }

            default:
                return Response.json({ error: `Unknown type: "${payload.type}"` }, { status: 400 });
        }
    }

    return new Response(null, { status: 405 });
}

// Vercel Node runtime: expose Web `Request`/`Response` handlers via named HTTP-method
// exports. A bare `export default` would be treated as the legacy `(req, res)` handler.
export const GET = handler;
export const POST = handler;
