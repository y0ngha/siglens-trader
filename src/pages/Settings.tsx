import { useEffect, useState } from 'react';
import type { ModelId } from '@y0ngha/siglens-core';
import { useQuery } from '@tanstack/react-query';
import { api, ApiError } from '@/lib/api';
import { useConfirm } from '@/lib/useConfirm';
import { useOptimisticMutation } from '@/lib/useOptimisticMutation';
import { ErrorMessage } from '@/components/ErrorMessage';
import { LoadingSkeleton } from '@/components/LoadingSkeleton';
import { TickerSearch } from '@/components/TickerSearch';
import { HoldingsSync } from '@/components/HoldingsSync';

/**
 * 선택 가능한 분석 모델. **MODELS[0]가 신규/미설정 분석 설정의 기본 모델이다** —
 * `lib/db/queries.ts`의 `DEFAULT_ANALYSIS_MODEL`과 동기화 유지.
 *
 * `readonly ModelId[]`로 타입을 박아 둔 이유: 예전에는 `as const` 문자열 배열이라
 * core에서 모델이 삭제돼도 컴파일이 통과했고, 드롭다운에 죽은 ID가 남아 선택하면
 * 런타임에 실패했다. 이제 삭제된 ID는 타입 에러로 잡힌다.
 *
 * 순서는 비용 오름차순(등급 free → member → byok)이며 제품 판단이므로
 * `Object.keys(MODEL_SPECS)`로 유도하지 않는다 — 그렇게 하면 core의 선언 순서가
 * 바뀔 때 기본 모델이 조용히 따라 바뀐다.
 */
const MODELS: readonly ModelId[] = [
    'deepseek-v4.1-flash',
    'gpt-6-luna',
    'gemini-3.5-flash-lite',
    'claude-haiku-5-5',
    'gemini-3.8-flash',
    'deepseek-v4.1-pro',
    'claude-sonnet-5-5',
    'gpt-6.2-sol',
    'gemini-4-hydrogen',
    'claude-opus-5-5',
    'claude-fable-5-2',
    'gpt-6.2-astra',
    'gemini-4-argon',
    'gemini-4-carbon',
    'gemini-4-neon',
];

const ANALYSIS_TYPES = ['technical', 'news', 'fundamental', 'entry_review'] as const;

const NOTIFICATION_EVENTS = [
    { key: 'trade_executed', label: '거래 체결' },
    { key: 'order_pending', label: '주문 승인 대기' },
    { key: 'stop_loss', label: '봇 손절 발동' },
    { key: 'error', label: '시스템 오류' },
    { key: 'cron_health', label: '시스템 이상 감지' },
] as const;

const MAX_WATCHLIST_SIZE = 50;

interface WatchlistItem {
    id: number;
    symbol: string;
    companyName: string;
    enabled: boolean;
    createdAt: string;
}

interface AnalysisConfig {
    id: number;
    analysisType: string;
    enabled: boolean;
    modelId: string;
    useByok: boolean;
    updatedAt: string;
}

interface NotificationConfig {
    id: number;
    channel: string;
    enabled: boolean;
    target: string;
    events: string[];
}

interface ConfigEntry {
    key: string;
    value: unknown;
    updatedAt: string;
}

interface ConfigData {
    config: ConfigEntry[];
    watchlist: WatchlistItem[];
    analysis: AnalysisConfig[];
    notification: NotificationConfig[];
}

function typeLabel(type: string): string {
    switch (type) {
        case 'technical':
            return '기술적 분석';
        case 'news':
            return '뉴스 분석';
        case 'fundamental':
            return '펀더멘털 분석';
        case 'entry_review':
            return 'AI 진입 리뷰';
        default:
            return type;
    }
}

function getConfigValue(config: ConfigEntry[], key: string, fallback: unknown): unknown {
    const entry = config.find((c) => c.key === key);
    return entry ? entry.value : fallback;
}

/** Empty or non-numeric text — saving this as `Number(val)` would silently write 0
 * (e.g. clearing mr_stop_atr would disable the disaster stop). */
function isInvalidRiskValue(val: string): boolean {
    return val.trim() === '' || !Number.isFinite(Number(val));
}

/** Korean label for a risk/strategy field key, for inline errors and the save summary. */
function riskFieldLabel(key: string): string {
    switch (key) {
        case 'mr_rsi_entry':
            return '매수 기준 RSI(2)';
        case 'mr_max_hold_days':
            return '최대 보유 거래일';
        case 'mr_stop_atr':
            return '재난 손절 ATR 배수';
        case 'mr_soft_regime_max_positions':
            return '최대 보유 수';
        case 'alloc_etf_pct':
            return '1배 ETF 몫';
        case 'alloc_lev_pct':
            return '3배 ETF 몫';
        case 'max_trades_per_day':
            return '일일 최대 거래 횟수';
        case 'dry_run_cash_usd':
            return '모의 계좌 예치금';
        case 'dry_run_cost_bps':
            return '모의 체결 비용';
        default:
            return key;
    }
}

/**
 * Optimistically apply a config POST body to the cached ConfigData so the UI
 * reflects the change instantly (before the server round-trip + refetch).
 * Mirrors the server-side handling in api/config.ts; the subsequent refetch
 * reconciles any divergence (e.g. real watchlist ids).
 */
function applyConfigOptimistic(old: ConfigData | undefined, body: unknown): ConfigData | undefined {
    if (!old) return old;
    const p = body as Record<string, unknown>;
    switch (p.type) {
        case 'config': {
            const key = p.key as string;
            const exists = old.config.some((c) => c.key === key);
            const config = exists
                ? old.config.map((c) => (c.key === key ? { ...c, value: p.value } : c))
                : [...old.config, { key, value: p.value, updatedAt: new Date().toISOString() }];
            return { ...old, config };
        }
        case 'watchlist': {
            if (p.action === 'add') {
                // Negative temp id avoids colliding with real ids until refetch.
                return {
                    ...old,
                    watchlist: [
                        ...old.watchlist,
                        {
                            id: -Date.now(),
                            symbol: p.symbol as string,
                            companyName: p.companyName as string,
                            enabled: true,
                            createdAt: new Date().toISOString(),
                        },
                    ],
                };
            }
            if (p.action === 'remove') {
                return { ...old, watchlist: old.watchlist.filter((w) => w.id !== p.id) };
            }
            if (p.action === 'toggle') {
                return {
                    ...old,
                    watchlist: old.watchlist.map((w) =>
                        w.id === p.id ? { ...w, enabled: p.enabled as boolean } : w,
                    ),
                };
            }
            return old;
        }
        case 'analysis': {
            const updates = p.updates as Partial<AnalysisConfig>;
            return {
                ...old,
                analysis: old.analysis.map((a) =>
                    a.analysisType === p.analysisType ? { ...a, ...updates } : a,
                ),
            };
        }
        case 'notification': {
            const updates = p.updates as Partial<NotificationConfig>;
            const channel = p.channel as string;
            const exists = old.notification.some((n) => n.channel === channel);
            const notification = exists
                ? old.notification.map((n) => (n.channel === channel ? { ...n, ...updates } : n))
                : [
                      ...old.notification,
                      { id: -1, channel, enabled: false, target: '', events: [], ...updates },
                  ];
            return { ...old, notification };
        }
        default:
            return old;
    }
}

export function SettingsPage() {
    const { data, isLoading, error } = useQuery({
        queryKey: ['config'],
        queryFn: ({ signal }) => api.getConfig(signal) as Promise<ConfigData>,
    });

    // 보유 동기화 카드를 계좌마다 하나씩 그리기 위한 계좌 목록. 못 읽으면 카드 하나(첫 번째 계좌).
    const { data: status } = useQuery({
        queryKey: ['status'],
        queryFn: ({ signal }) => api.getStatus(signal),
    });

    const updateMutation = useOptimisticMutation<unknown, ConfigData>({
        mutationFn: (body) => api.updateConfig(body),
        queryKey: ['config'],
        updater: applyConfigOptimistic,
    });

    const [saveMessage, setSaveMessage] = useState<string | null>(null);
    // 저장됐다는 말은 잠깐, 실패한 사유는 누를 때까지 둔다.
    useEffect(() => {
        if (!saveMessage || saveMessage.startsWith('오류')) return;
        const timer = setTimeout(() => setSaveMessage(null), 4000);
        return () => clearTimeout(timer);
    }, [saveMessage]);

    // Local state for trading mode (explicit save pattern)
    const [pendingMode, setPendingMode] = useState<string | null>(null);

    // Confirmation step before enabling auto mode
    const [confirmAutoMode, setConfirmAutoMode] = useState(false);

    // Local state for risk inputs (to allow typing without immediate API calls)
    const [riskOverrides, setRiskOverrides] = useState<Record<string, string>>({});

    const setTrading = (value: boolean) =>
        mutate({ type: 'config', key: 'trading_enabled', value });
    const turnOff = useConfirm(() => setTrading(false));

    if (isLoading) return <LoadingSkeleton />;
    if (error) return <ErrorMessage error={error as Error} />;
    if (!data) return null;

    const configData = data;
    const tradingMode = getConfigValue(configData.config, 'trading_mode', 'dry_run') as string;
    const currentMode = pendingMode ?? tradingMode;
    const modeChanged = pendingMode !== null && pendingMode !== tradingMode;

    const tradingEnabled = getConfigValue(configData.config, 'trading_enabled', true) === true;

    // 두 트랙 모두 행이 없으면(기존 운영 DB) ON — 서버 기본값과 같다.
    const tracks = [
        {
            key: 'mr_enabled',
            label: 'RSI(2) 눌림매수',
            helper: '감시 종목을 실제로 매매합니다. OFF면 신규 매수만 멈추고 보유 종목의 손절, 청산은 계속합니다',
        },
        {
            key: 'mr_weekend_entry_block',
            label: '휴장 전날 신규 매수 금지',
            helper: '다음 날이 주말, 공휴일이면 RSI(2) 신규 매수를 내지 않습니다. 청산은 그대로 합니다',
        },
        {
            key: 'idx_track_enabled',
            label: '지수 저가 마감',
            helper: '지수 ETF 8종의 신호와 가상 손익을 기록합니다. OFF면 아래 두 주문도 함께 멈춥니다(보유분은 RSI(2) 청산 규칙이 넘겨받습니다)',
        },
        {
            key: 'idx_orders_1x',
            label: '지수 주문: 1배 ETF',
            helper: 'SPY, QQQ, IWM, SMH를 실제로 매매합니다. 200일선 위 저가 마감에 사서 5거래일째에 팝니다',
        },
        {
            key: 'idx_orders_3x',
            label: '지수 주문: 3배 ETF',
            helper: 'UPRO, TQQQ, TNA, SOXL을 실제로 매매합니다. 손절이 없어 낙폭이 큽니다',
        },
        {
            key: 'alloc_cash_bracket',
            label: '현금 구간 자동 배분',
            helper: '매수 가능 현금이 $3,000 미만이면 그 현금을 1배 지수 ETF에만, $1,500 미만이면 3배 지수 ETF에만 씁니다. 그 이상이면 아래 몫대로 나눕니다. 청산은 그대로 합니다',
        },
    ].map((t) => ({ ...t, on: getConfigValue(configData.config, t.key, true) !== false }));

    const mrRegimeFilter = getConfigValue(configData.config, 'mr_regime_filter', true) === true;
    // 소프트 국면 캡은 옵션 — 행이 없으면(기존 운영 DB) OFF, 서버 기본값과 같다.
    const mrSoftRegime =
        getConfigValue(configData.config, 'mr_soft_regime_enabled', false) === true;

    // 서버의 parseDigestHour와 같은 규칙 — 1~23 정수가 아니면 기본 10시. src/는 lib/를 import하지 않는다.
    const rawDigestHour = getConfigValue(configData.config, 'digest_hour_kst', 10);
    const digestHour =
        typeof rawDigestHour === 'number' &&
        Number.isInteger(rawDigestHour) &&
        rawDigestHour >= 1 &&
        rawDigestHour <= 23
            ? rawDigestHour
            : 10;
    const pad2 = (h: number) => String(h).padStart(2, '0');

    const executeIntervalMin = getConfigValue(
        configData.config,
        'execute_interval_min',
        10,
    ) as number;

    const riskDefaults: Record<string, number> = {
        max_trades_per_day: 20,
        mr_rsi_entry: 10,
        mr_max_hold_days: 10,
        mr_stop_atr: 10,
        mr_soft_regime_max_positions: 4,
        alloc_etf_pct: 50,
        alloc_lev_pct: 15,
        dry_run_cash_usd: 25000,
        dry_run_cost_bps: 10,
    };

    function getRiskValue(key: string): string {
        if (riskOverrides[key] !== undefined) return riskOverrides[key];
        const val = getConfigValue(configData.config, key, riskDefaults[key]);
        return String(val);
    }

    function mutate(body: unknown, opts?: { showMessage?: boolean }) {
        const showMessage = opts?.showMessage ?? true;
        if (showMessage) setSaveMessage(null);
        updateMutation.mutate(body, {
            onSuccess: () => {
                if (showMessage) setSaveMessage('저장되었습니다');
            },
            onError: (err) => {
                if (showMessage) {
                    setSaveMessage(
                        `오류: ${err instanceof ApiError ? err.displayMessage : (err as Error).message}`,
                    );
                }
            },
        });
    }

    function handleRemoveSymbol(id: number) {
        mutate({ type: 'watchlist', action: 'remove', id });
    }

    function handleToggleSymbol(id: number, currentEnabled: boolean) {
        mutate({ type: 'watchlist', action: 'toggle', id, enabled: !currentEnabled });
    }

    function handleAnalysisChange(analysisType: string, updates: object) {
        mutate({ type: 'analysis', analysisType, updates });
    }

    function handleNotificationChange(channel: string, updates: object) {
        mutate({ type: 'notification', channel, updates });
    }

    /**
     * Saves every overridden risk/strategy field. An empty or non-finite field is never
     * sent — `Number('')` is 0, and saving `mr_stop_atr = 0` silently disables the
     * disaster stop (C2). It stays in `riskOverrides` (typed value kept, inline error
     * shown by the field itself) instead of being dropped. Fields that do send are only
     * cleared from `riskOverrides` on success, so a failed field keeps what the operator
     * typed instead of reverting (C5), and the failure message is the server's own text
     * (`ApiError.displayMessage`), not a generic "N개 항목 저장에 실패" count.
     */
    function handleSaveRisk() {
        const entries = Object.entries(riskOverrides);
        const invalidEntries = entries.filter(([, val]) => isInvalidRiskValue(val));
        const validEntries = entries.filter(([, val]) => !isInvalidRiskValue(val));
        setSaveMessage(null);

        // 두 몫은 함께 본다 — 서버는 키를 하나씩 받아 합을 알 수 없다. 합이 100을 넘으면 아무것도 보내지 않는다.
        if (Number(getRiskValue('alloc_etf_pct')) + Number(getRiskValue('alloc_lev_pct')) > 100) {
            setSaveMessage('오류: 1배 ETF 몫과 3배 ETF 몫의 합은 100 이하여야 합니다');
            return;
        }

        if (validEntries.length === 0) {
            if (invalidEntries.length > 0) {
                setSaveMessage(
                    `오류: ${invalidEntries.map(([key]) => riskFieldLabel(key)).join(', ')}에 숫자를 입력하세요`,
                );
            }
            return;
        }

        let doneCount = 0;
        let failCount = 0;
        const failMessages: string[] = [];
        const total = validEntries.length;

        const finalize = () => {
            if (doneCount + failCount !== total) return;
            const parts: string[] = [];
            if (invalidEntries.length > 0) {
                parts.push(
                    `${invalidEntries.map(([key]) => riskFieldLabel(key)).join(', ')}에 숫자를 입력하세요`,
                );
            }
            parts.push(...failMessages);
            setSaveMessage(
                parts.length > 0 ? `오류: ${parts.join(' / ')}` : '설정이 저장되었습니다',
            );
        };

        for (const [key, val] of validEntries) {
            updateMutation.mutate(
                { type: 'config', key, value: Number(val) },
                {
                    onSuccess: () => {
                        doneCount++;
                        setRiskOverrides((prev) => {
                            const next = { ...prev };
                            delete next[key];
                            return next;
                        });
                        finalize();
                    },
                    onError: (err) => {
                        failCount++;
                        const message = err instanceof ApiError ? err.displayMessage : err.message;
                        failMessages.push(`${riskFieldLabel(key)}: ${message}`);
                        finalize();
                    },
                },
            );
        }
    }

    const hasRiskChanges = Object.keys(riskOverrides).length > 0;

    // Find email notification config
    const emailNotification = configData.notification.find((n) => n.channel === 'email');
    const emailEnabled = emailNotification?.enabled ?? false;
    const emailEvents = emailNotification?.events ?? [];

    return (
        <div className="space-y-6">
            <h1 className="text-lg font-semibold">설정</h1>

            {saveMessage && (
                // 화면이 길어 누른 자리에서는 위의 안내가 보이지 않는다. 하단 메뉴 위에 붙인다.
                <button
                    type="button"
                    role="status"
                    onClick={() => setSaveMessage(null)}
                    className={`fixed inset-x-4 bottom-[calc(4rem+env(safe-area-inset-bottom))] z-30 mx-auto max-w-md rounded-lg border bg-[#141414] p-3 text-left text-sm shadow-lg ${
                        saveMessage.startsWith('오류')
                            ? 'border-red-500/40 text-red-400'
                            : 'border-green-500/40 text-green-400'
                    }`}
                >
                    {saveMessage}
                </button>
            )}

            {/* System Control — Kill Switch */}
            <section className="rounded-lg border border-[#262626] bg-[#141414] p-4">
                <h2 className="text-sm font-semibold">시스템 제어</h2>
                <div className="mt-3 flex items-center justify-between gap-3">
                    <div>
                        <span className="text-xs text-neutral-400">자동매매 활성화</span>
                        <p className="text-xs break-keep text-neutral-500">
                            OFF면 봇이 사지도 팔지도 않습니다. 봇 주식의 손절과 청산도 멈춥니다.
                            직접 낸 주문과 예약은 그대로 나갑니다. 새로 사는 것만 멈추려면 아래에서
                            전략을 끄세요.
                        </p>
                    </div>
                    <button
                        type="button"
                        // 켜는 것은 한 번, 끄는 것은 두 번. 끄면 봇이 든 주식의 손절까지 멈춘다.
                        onClick={tradingEnabled ? turnOff.press : () => setTrading(true)}
                        className={`min-h-[44px] min-w-[44px] shrink-0 rounded border px-2 py-1 text-xs ${
                            turnOff.armed
                                ? 'border-red-500 bg-red-600 text-white'
                                : tradingEnabled
                                  ? 'border-green-500/30 bg-green-500/10 text-green-400'
                                  : 'border-red-500/30 bg-red-500/10 text-red-400'
                        }`}
                        aria-label={`자동매매 ${tradingEnabled ? '비활성화' : '활성화'}`}
                    >
                        {turnOff.armed ? '한 번 더 누르면 OFF' : tradingEnabled ? 'ON' : 'OFF'}
                    </button>
                </div>
            </section>

            <section className="rounded-lg border border-[#262626] bg-[#141414] p-4">
                <h2 className="text-sm font-semibold">전략 트랙</h2>
                {tracks.map(({ key, label, helper, on }) => (
                    <div key={key} className="mt-3 flex items-center justify-between gap-3">
                        <div>
                            <span className="text-xs text-neutral-400">{label}</span>
                            <p className="text-[10px] text-neutral-600">{helper}</p>
                        </div>
                        <button
                            type="button"
                            onClick={() => mutate({ type: 'config', key, value: !on })}
                            className={`min-h-[44px] min-w-[44px] rounded border px-2 py-1 text-xs ${
                                on
                                    ? 'border-green-500/30 bg-green-500/10 text-green-400'
                                    : 'border-[#262626] bg-[#0a0a0a] text-neutral-500'
                            }`}
                            aria-label={`${label} ${on ? '비활성화' : '활성화'}`}
                        >
                            {on ? 'ON' : 'OFF'}
                        </button>
                    </div>
                ))}
            </section>

            {/* General */}
            <section className="rounded-lg border border-[#262626] bg-[#141414] p-4">
                <h2 className="text-sm font-semibold">일반</h2>
                <div className="mt-3">
                    <label className="text-xs text-neutral-400">트레이딩 모드</label>
                    <select
                        className="mt-1 w-full rounded-lg border border-[#262626] bg-[#0a0a0a] px-3 py-2 text-sm outline-none focus:border-neutral-500"
                        value={currentMode}
                        onChange={(e) => setPendingMode(e.target.value)}
                    >
                        <option value="dry_run">모의투자</option>
                        <option value="semi_auto">반자동</option>
                        <option value="auto">자동</option>
                    </select>
                    <p className="mt-1.5 text-[11px] leading-relaxed text-neutral-500">
                        {currentMode === 'dry_run' &&
                            '실제 주문 없이 가상 거래만 기록합니다. 전략 검증에 적합합니다.'}
                        {currentMode === 'semi_auto' &&
                            `봇의 매수와 매도를 승인 화면에서 직접 승인해야 주문합니다. 손절도 15분 안에 승인하지 않으면 나가지 않고, 밤 12시부터 ${digestHour}시까지는 메일도 오지 않습니다.`}
                        {currentMode === 'auto' && '매매 신호 발생 시 즉시 주문을 실행합니다.'}
                    </p>
                    {modeChanged && !confirmAutoMode && (
                        <div className="mt-2 flex items-center gap-2">
                            <button
                                type="button"
                                onClick={() => {
                                    if (pendingMode === 'auto') {
                                        setConfirmAutoMode(true);
                                        return;
                                    }
                                    mutate({
                                        type: 'config',
                                        key: 'trading_mode',
                                        value: pendingMode,
                                    });
                                    setPendingMode(null);
                                }}
                                className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-500"
                            >
                                저장
                            </button>
                            <button
                                type="button"
                                onClick={() => setPendingMode(null)}
                                className="rounded-lg border border-[#262626] px-4 py-2 text-sm text-neutral-400 hover:text-neutral-200"
                            >
                                취소
                            </button>
                        </div>
                    )}
                    {confirmAutoMode && (
                        <div className="mt-2 rounded-lg border border-red-500/20 bg-red-500/5 p-3">
                            <p className="text-sm text-red-400">
                                자동 모드에서는 매매 신호 발생 시 즉시 주문이 실행됩니다.
                                계속하시겠습니까?
                            </p>
                            <div className="mt-2 flex gap-2">
                                <button
                                    type="button"
                                    onClick={() => {
                                        mutate({
                                            type: 'config',
                                            key: 'trading_mode',
                                            value: 'auto',
                                        });
                                        setConfirmAutoMode(false);
                                        setPendingMode(null);
                                    }}
                                    className="rounded bg-red-600 px-3 py-1.5 text-sm text-white"
                                >
                                    확인, 자동 모드 활성화
                                </button>
                                <button
                                    type="button"
                                    onClick={() => {
                                        setConfirmAutoMode(false);
                                        setPendingMode(null);
                                    }}
                                    className="rounded border border-[#262626] px-3 py-1.5 text-sm text-neutral-400"
                                >
                                    취소
                                </button>
                            </div>
                        </div>
                    )}
                </div>
            </section>

            {/* 전략 설정 — 일봉 RSI(2) 눌림매수 파라미터
                (docs/specs/2026-09-24-daily-mean-reversion-design.md §3, §6) */}
            <section className="rounded-lg border border-[#262626] bg-[#141414] p-4">
                <h2 className="text-sm font-semibold">전략 설정</h2>
                <p className="mt-0.5 text-[10px] text-neutral-600">
                    일봉 RSI(2) 눌림매수: 200일선 위에서 단기 과매도를 사고, 5일선 회복, 보유 기간,
                    재난 손절로 판다
                </p>
                <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
                    {(
                        [
                            [
                                'mr_rsi_entry',
                                '매수 기준 RSI(2)',
                                'RSI(2)가 이 값 미만이면 매수 후보 (기본 10)',
                                1,
                                50,
                                1,
                            ],
                            [
                                'mr_max_hold_days',
                                '최대 보유 거래일',
                                '이 거래일 수가 지나면 청산 (기본 10)',
                                1,
                                60,
                                1,
                            ],
                            [
                                'mr_stop_atr',
                                '재난 손절 ATR 배수',
                                '진입가 − 배수 × ATR(14)에 손절. 0이면 손절 없음 (기본 10)',
                                0,
                                20,
                                0.5,
                            ],
                            [
                                'alloc_etf_pct',
                                '1배 ETF 몫 (%)',
                                '총자산 중 1배 지수 ETF에 쓰는 비율. 남는 몫이 개별종목입니다 (기본 50)',
                                0,
                                100,
                                1,
                            ],
                            [
                                'alloc_lev_pct',
                                '3배 ETF 몫 (%)',
                                '총자산 중 3배 지수 ETF에 쓰는 비율. 두 몫의 합은 100 이하 (기본 15)',
                                0,
                                100,
                                1,
                            ],
                        ] as const
                    ).map(([key, label, helper, min, max, step]) => {
                        const fieldId = `risk-${key}`;
                        const invalid =
                            riskOverrides[key] !== undefined &&
                            isInvalidRiskValue(riskOverrides[key]);
                        return (
                            <div key={key}>
                                <label htmlFor={fieldId} className="text-xs text-neutral-400">
                                    {label}
                                </label>
                                <p className="text-[10px] text-neutral-600">{helper}</p>
                                <input
                                    id={fieldId}
                                    type="number"
                                    inputMode="decimal"
                                    min={min}
                                    max={max}
                                    step={step}
                                    aria-invalid={invalid}
                                    className={`mt-1 w-full rounded-lg border bg-[#0a0a0a] px-3 py-2 text-sm outline-none focus:border-neutral-500 ${
                                        invalid ? 'border-red-500/50' : 'border-[#262626]'
                                    }`}
                                    value={getRiskValue(key)}
                                    onChange={(e) =>
                                        setRiskOverrides((prev) => ({
                                            ...prev,
                                            [key]: e.target.value,
                                        }))
                                    }
                                />
                                {invalid && (
                                    <p className="mt-1 text-[10px] text-red-400">
                                        숫자를 입력하세요
                                    </p>
                                )}
                            </div>
                        );
                    })}
                </div>
                <div className="mt-3 flex items-center justify-between rounded border border-[#262626] bg-[#0a0a0a] p-3">
                    <div>
                        <span className="text-xs text-neutral-400">
                            시장 국면 필터 (SPY 200일선)
                        </span>
                        <p className="text-[10px] text-neutral-600">
                            ON이면 SPY가 200일선 아래인 동안 신규 매수를 하지 않습니다
                        </p>
                    </div>
                    <button
                        type="button"
                        onClick={() =>
                            mutate({
                                type: 'config',
                                key: 'mr_regime_filter',
                                value: !mrRegimeFilter,
                            })
                        }
                        className={`min-h-[44px] min-w-[44px] rounded border px-2 py-1 text-xs ${
                            mrRegimeFilter
                                ? 'border-green-500/30 bg-green-500/10 text-green-400'
                                : 'border-[#262626] bg-[#0a0a0a] text-neutral-500'
                        }`}
                        aria-label={`시장 국면 필터 ${mrRegimeFilter ? '비활성화' : '활성화'}`}
                    >
                        {mrRegimeFilter ? 'ON' : 'OFF'}
                    </button>
                </div>
                {/* 소프트 국면 캡 — SPY 종가가 50일선 이하면 동시 보유를 N개로 묶는다. 신규 진입만 줄이고
                    보유 중인 포지션·청산은 건드리지 않는다(원칙 7). 백테스트 근거가 중간 수준이라
                    옵션·기본 OFF(원칙 13). 상한은 아래 입력 + 위 '저장' 버튼으로 저장한다. */}
                <div className="mt-3 rounded border border-[#262626] bg-[#0a0a0a] p-3">
                    <div className="flex items-center justify-between">
                        <div>
                            <span className="text-xs text-neutral-400">
                                SPY 50일선 아래면 동시 보유 제한
                            </span>
                            <p className="text-[10px] text-neutral-600">
                                ON이면 SPY가 50일선 이하인 동안 열린 포지션이 최대 보유 수에 닿으면
                                신규 매수를 하지 않습니다. 이미 보유한 포지션과 청산에는 영향이
                                없습니다
                            </p>
                        </div>
                        <button
                            type="button"
                            onClick={() =>
                                mutate({
                                    type: 'config',
                                    key: 'mr_soft_regime_enabled',
                                    value: !mrSoftRegime,
                                })
                            }
                            className={`min-h-[44px] min-w-[44px] rounded border px-2 py-1 text-xs ${
                                mrSoftRegime
                                    ? 'border-green-500/30 bg-green-500/10 text-green-400'
                                    : 'border-[#262626] bg-[#0a0a0a] text-neutral-500'
                            }`}
                            aria-label={`SPY 50일선 동시 보유 제한 ${mrSoftRegime ? '비활성화' : '활성화'}`}
                        >
                            {mrSoftRegime ? 'ON' : 'OFF'}
                        </button>
                    </div>
                    {(() => {
                        const key = 'mr_soft_regime_max_positions';
                        const invalid =
                            riskOverrides[key] !== undefined &&
                            isInvalidRiskValue(riskOverrides[key]);
                        return (
                            <div className="mt-3">
                                <label htmlFor={`risk-${key}`} className="text-xs text-neutral-400">
                                    최대 보유 수
                                </label>
                                <p className="text-[10px] text-neutral-600">
                                    50일선 아래일 때 동시에 보유할 수 있는 최대 포지션 수, 1~8 (기본
                                    4)
                                </p>
                                <input
                                    id={`risk-${key}`}
                                    type="number"
                                    inputMode="numeric"
                                    min={1}
                                    max={8}
                                    step={1}
                                    aria-invalid={invalid}
                                    className={`mt-1 w-full rounded-lg border bg-[#141414] px-3 py-2 text-sm outline-none focus:border-neutral-500 ${
                                        invalid ? 'border-red-500/50' : 'border-[#262626]'
                                    }`}
                                    value={getRiskValue(key)}
                                    onChange={(e) =>
                                        setRiskOverrides((prev) => ({
                                            ...prev,
                                            [key]: e.target.value,
                                        }))
                                    }
                                />
                                {invalid && (
                                    <p className="mt-1 text-[10px] text-red-400">
                                        숫자를 입력하세요
                                    </p>
                                )}
                            </div>
                        );
                    })()}
                </div>
            </section>

            {/* 매매 실행 주기 — 손절가 확인 간격. 매수·청산 판단은 하루 한 번, 장 마감 20분
                전 창의 첫 틱에서만 한다. 선택지는 lib/strategy/execute-interval.ts의
                EXECUTE_INTERVALS와 같아야 한다(src/는 lib/를 import하지 않는 것이 이 저장소
                규칙이라 값을 복제한다) — 창 안에 재시도 틱이 최소 하나 있어야 해서 5·10분뿐이다. */}
            <section className="rounded-lg border border-[#262626] bg-[#141414] p-4">
                <h2 className="text-sm font-semibold">매매 실행 주기</h2>
                <p className="mt-0.5 text-[10px] text-neutral-600">
                    가격 조건을 다시 판정하는 간격: 손절 반응 지연의 상한
                </p>
                <select
                    aria-label="매매 실행 주기"
                    className="mt-3 w-full rounded-lg border border-[#262626] bg-[#0a0a0a] px-3 py-2 text-sm outline-none focus:border-neutral-500"
                    value={String(executeIntervalMin)}
                    onChange={(e) =>
                        mutate({
                            type: 'config',
                            key: 'execute_interval_min',
                            value: Number(e.target.value),
                        })
                    }
                >
                    {[5, 10].map((min) => (
                        <option key={min} value={min}>
                            {min}분
                        </option>
                    ))}
                </select>
                <p className="mt-2 text-[11px] leading-relaxed text-neutral-500">
                    손절가 도달을 확인하는 간격입니다. 매수, 청산 판단은 장 마감 20분 전에 하루 한
                    번만 합니다.
                </p>
            </section>

            {/* Watchlist */}
            <section className="rounded-lg border border-[#262626] bg-[#141414] p-4">
                <h2 className="text-sm font-semibold">감시 종목</h2>
                <ul className="mt-3 space-y-2">
                    {configData.watchlist.map((item) => (
                        <li key={item.id} className="flex items-center justify-between">
                            <div className="flex items-center gap-2">
                                <button
                                    type="button"
                                    onClick={() => handleToggleSymbol(item.id, item.enabled)}
                                    className={`min-h-[44px] min-w-[44px] rounded border px-2 py-1 text-xs ${
                                        item.enabled
                                            ? 'border-green-500/30 bg-green-500/10 text-green-400'
                                            : 'border-[#262626] bg-[#0a0a0a] text-neutral-500'
                                    }`}
                                    aria-label={`${item.symbol} ${item.enabled ? '비활성화' : '활성화'}`}
                                >
                                    {item.enabled ? 'ON' : 'OFF'}
                                </button>
                                <span className="text-sm font-medium">{item.symbol}</span>
                                {item.companyName && item.companyName !== item.symbol && (
                                    <span className="text-xs text-neutral-500">
                                        {item.companyName}
                                    </span>
                                )}
                            </div>
                            <button
                                type="button"
                                onClick={() => handleRemoveSymbol(item.id)}
                                className="min-h-[44px] min-w-[44px] rounded border border-red-500/20 px-2 py-1 text-xs text-red-400 hover:bg-red-500/10"
                                aria-label={`${item.symbol} 삭제`}
                            >
                                삭제
                            </button>
                        </li>
                    ))}
                </ul>
                <div className="mt-3">
                    <TickerSearch
                        onSelect={(result) => {
                            if (configData.watchlist.length >= MAX_WATCHLIST_SIZE) {
                                setSaveMessage(
                                    `감시 종목은 최대 ${MAX_WATCHLIST_SIZE}개까지 설정 가능합니다`,
                                );
                                return;
                            }
                            if (configData.watchlist.some((w) => w.symbol === result.symbol)) {
                                setSaveMessage('이미 등록된 종목입니다');
                                return;
                            }
                            mutate({
                                type: 'watchlist',
                                action: 'add',
                                symbol: result.symbol,
                                companyName: result.name,
                            });
                        }}
                    />
                </div>
            </section>

            {/* Analysis Config */}
            <section className="rounded-lg border border-[#262626] bg-[#141414] p-4">
                <h2 className="text-sm font-semibold">분석 설정</h2>
                <p className="mt-0.5 text-[10px] text-neutral-600">
                    분석은 매수 신호가 난 종목에만, 장 마감 직후 실행됩니다 (기록 전용)
                </p>
                <ul className="mt-3 space-y-3">
                    {(configData.analysis.length > 0
                        ? configData.analysis
                        : ANALYSIS_TYPES.map((t) => ({
                              id: 0,
                              analysisType: t,
                              enabled: true,
                              modelId: MODELS[0],
                              useByok: false,
                              updatedAt: '',
                          }))
                    ).map((ac) => (
                        <li
                            key={ac.analysisType}
                            className="rounded border border-[#262626] bg-[#0a0a0a] p-3"
                        >
                            <div className="flex items-center justify-between">
                                <span className="text-sm">{typeLabel(ac.analysisType)}</span>
                                <button
                                    type="button"
                                    onClick={() =>
                                        handleAnalysisChange(ac.analysisType, {
                                            enabled: !ac.enabled,
                                        })
                                    }
                                    className={`min-h-[44px] min-w-[44px] rounded border px-2 py-1 text-xs ${
                                        ac.enabled
                                            ? 'border-green-500/30 bg-green-500/10 text-green-400'
                                            : 'border-[#262626] text-neutral-500'
                                    }`}
                                    aria-label={`${typeLabel(ac.analysisType)} ${ac.enabled ? '비활성화' : '활성화'}`}
                                >
                                    {ac.enabled ? 'ON' : 'OFF'}
                                </button>
                            </div>
                            {ac.analysisType === 'entry_review' && (
                                <p className="mt-0.5 text-[10px] text-neutral-600">
                                    신호가 난 종목의 하락 원인을 판단해 기록만 합니다. 주문에는
                                    영향을 주지 않습니다
                                </p>
                            )}
                            <div className="mt-2 flex items-center gap-2">
                                <select
                                    className="flex-1 rounded-lg border border-[#262626] bg-[#141414] px-3 py-2 text-sm outline-none focus:border-neutral-500"
                                    value={ac.modelId}
                                    onChange={(e) =>
                                        handleAnalysisChange(ac.analysisType, {
                                            modelId: e.target.value,
                                        })
                                    }
                                >
                                    {MODELS.map((m) => (
                                        <option key={m} value={m}>
                                            {m}
                                        </option>
                                    ))}
                                </select>
                                <button
                                    type="button"
                                    onClick={() =>
                                        handleAnalysisChange(ac.analysisType, {
                                            useByok: !ac.useByok,
                                        })
                                    }
                                    className={`min-h-[44px] rounded border px-2 py-1 text-xs ${
                                        ac.useByok
                                            ? 'border-blue-500/30 bg-blue-500/10 text-blue-400'
                                            : 'border-[#262626] text-neutral-500'
                                    }`}
                                >
                                    BYOK
                                </button>
                            </div>
                        </li>
                    ))}
                </ul>
            </section>

            {/* Investment Limits */}
            <section className="rounded-lg border border-[#262626] bg-[#141414] p-4">
                <h2 className="text-sm font-semibold">투자 관리</h2>
                <p className="mt-1 text-[11px] text-neutral-500" data-testid="auto-sizing-note">
                    칸 수, 종목당 금액, 전체 투자 한도, 일일 손실 한도는 설정하지 않습니다. 매
                    실행마다 계좌 총자산(현금 + 보유 평가액)에서 자동 계산되고, 현재 값은 상태
                    화면의 &lsquo;자동 사이징&rsquo;에 표시됩니다.
                </p>
                <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
                    {(
                        [
                            [
                                'max_trades_per_day',
                                '일일 최대 거래 횟수',
                                '하루 최대 거래 횟수 (초과 시 신규 진입만 중단)',
                            ],
                            [
                                'dry_run_cash_usd',
                                '모의 계좌 예치금 ($)',
                                'dry_run 모드의 가상 입금액. 칸 수와 한도는 이 금액 + 모의 손익에서 자동 계산된다',
                            ],
                            [
                                'dry_run_cost_bps',
                                '모의 체결 비용 (bp, 편도)',
                                'dry_run 체결가에 붙이는 수수료, 슬리피지. 10bp = 0.1%',
                            ],
                        ] as const
                    ).map(([key, label, helper]) => {
                        const fieldId = `risk-${key}`;
                        const invalid =
                            riskOverrides[key] !== undefined &&
                            isInvalidRiskValue(riskOverrides[key]);
                        return (
                            <div key={key}>
                                <label htmlFor={fieldId} className="text-xs text-neutral-400">
                                    {label}
                                </label>
                                <p className="text-[10px] text-neutral-600">{helper}</p>
                                <input
                                    id={fieldId}
                                    type="number"
                                    inputMode={key === 'max_trades_per_day' ? 'numeric' : 'decimal'}
                                    aria-invalid={invalid}
                                    className={`mt-1 w-full rounded-lg border bg-[#0a0a0a] px-3 py-2 text-sm outline-none focus:border-neutral-500 ${
                                        invalid ? 'border-red-500/50' : 'border-[#262626]'
                                    }`}
                                    value={getRiskValue(key)}
                                    onChange={(e) =>
                                        setRiskOverrides((prev) => ({
                                            ...prev,
                                            [key]: e.target.value,
                                        }))
                                    }
                                />
                                {invalid && (
                                    <p className="mt-1 text-[10px] text-red-400">
                                        숫자를 입력하세요
                                    </p>
                                )}
                            </div>
                        );
                    })}
                </div>
            </section>

            {/* Save button for all risk/investment/strategy changes */}
            {hasRiskChanges && (
                <div className="flex items-center gap-2">
                    <button
                        type="button"
                        onClick={handleSaveRisk}
                        className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-500"
                    >
                        저장
                    </button>
                    <button
                        type="button"
                        onClick={() => setRiskOverrides({})}
                        className="rounded-lg border border-[#262626] px-4 py-2 text-sm text-neutral-400 hover:text-neutral-200"
                    >
                        취소
                    </button>
                </div>
            )}

            {/* Notifications */}
            <section className="rounded-lg border border-[#262626] bg-[#141414] p-4">
                <h2 className="text-sm font-semibold">알림</h2>
                <div className="mt-3">
                    <div className="flex items-center justify-between">
                        <span className="text-sm">이메일 알림</span>
                        <button
                            type="button"
                            onClick={() =>
                                handleNotificationChange('email', { enabled: !emailEnabled })
                            }
                            className={`min-h-[44px] min-w-[44px] rounded border px-2 py-1 text-xs ${
                                emailEnabled
                                    ? 'border-green-500/30 bg-green-500/10 text-green-400'
                                    : 'border-[#262626] text-neutral-500'
                            }`}
                        >
                            {emailEnabled ? 'ON' : 'OFF'}
                        </button>
                    </div>
                    <div className="mt-3 space-y-2">
                        {NOTIFICATION_EVENTS.map((event) => (
                            <label key={event.key} className="flex min-h-[44px] items-center gap-3">
                                <input
                                    type="checkbox"
                                    className="h-4 w-4 rounded border-[#262626] bg-[#0a0a0a]"
                                    checked={emailEvents.includes(event.key)}
                                    onChange={(e) => {
                                        const events = e.target.checked
                                            ? [...emailEvents, event.key]
                                            : emailEvents.filter((ev) => ev !== event.key);
                                        handleNotificationChange('email', { events });
                                    }}
                                />
                                <span className="text-sm">{event.label}</span>
                            </label>
                        ))}
                    </div>

                    {/* Quiet hours has no on/off toggle — it is always on; only the digest hour
                        moves. Surfacing it here because the behaviour is otherwise invisible: mail
                        simply doesn't arrive overnight and there is nothing in the UI saying why. */}
                    <div className="mt-4 border-t border-[#262626] pt-3">
                        <label className="flex items-center justify-between gap-3">
                            <span className="text-sm">아침 요약 발송 시각</span>
                            <select
                                aria-label="아침 요약 발송 시각"
                                className="rounded-lg border border-[#262626] bg-[#0a0a0a] px-3 py-2 text-sm outline-none focus:border-neutral-500"
                                value={String(digestHour)}
                                onChange={(e) =>
                                    mutate({
                                        type: 'config',
                                        key: 'digest_hour_kst',
                                        value: Number(e.target.value),
                                    })
                                }
                            >
                                {Array.from({ length: 23 }, (_, i) => i + 1).map((h) => (
                                    <option key={h} value={h}>
                                        {pad2(h)}:00
                                    </option>
                                ))}
                            </select>
                        </label>
                        <p className="mt-2 text-xs leading-5 text-neutral-500">
                            수면 모드:{' '}
                            <span className="text-neutral-400">
                                00:00~{pad2(digestHour - 1)}:59
                            </span>
                            에 발생한 알림은 발송하지 않고 모아뒀다가{' '}
                            <span className="text-neutral-400">매일 {pad2(digestHour)}:00</span>에
                            한 통으로 보냅니다.
                            <br />
                            조용한 밤에는 메일이 오지 않습니다. 단
                            <span className="text-neutral-400"> 시스템 이상 감지</span>가 켜져
                            있으면, 보낼 이벤트가 없더라도 크론이 실패했거나 72시간 이상 멈춘 경우,
                            또는 매매 판단 단계가 100시간 동안 돌지 않은 경우에는 알려줍니다.
                        </p>
                    </div>
                </div>
            </section>

            {/* 가끔 쓰는 일이라 맨 아래에 둔다. 계좌마다 하나씩이라 위에 두면 전략 설정이 멀어진다. */}
            {status?.accounts?.length ? (
                status.accounts.map((account) => (
                    <HoldingsSync key={account.broker} broker={account.broker} />
                ))
            ) : (
                <HoldingsSync />
            )}
        </div>
    );
}
