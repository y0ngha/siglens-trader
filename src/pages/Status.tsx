import { Fragment } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, brokerLabel } from '@/lib/api';
import type {
    AccountStatus,
    CronRun,
    IndexDipStats,
    Position,
    SizingSnapshot,
    StatusResponse,
    Trade,
} from '@/lib/api';
import { useOptimisticMutation } from '@/lib/useOptimisticMutation';
import { ErrorMessage } from '@/components/ErrorMessage';
import { LoadingSkeleton } from '@/components/LoadingSkeleton';
import { MyAccounts } from '@/components/MyAccounts';
import { botExitFacts, usd } from '@/lib/trade';

const MAX_RECENT_TRADES = 10;

function isRecord(value: unknown): value is Record<string, unknown> {
    return value != null && typeof value === 'object' && !Array.isArray(value);
}

/** 미국 동부시간(America/New_York) 기준 YYYY-MM-DD — 판단 틱의 "오늘"은 이 시간대다. */
function nyDateString(d: Date): string {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(d);
}

/** 이 런이 오늘(NY) 있었던 하루 1회 판단 틱인가(§4.1). */
function isTodaysDecisionRun(run: CronRun, todayNy: string): boolean {
    if (!isRecord(run.summary) || run.summary.decisionPhase !== 'done') return false;
    return nyDateString(new Date(run.startedAt)) === todayNy;
}

/** `summary.decisionsByAction`을 안전하게 읽는다 — 숫자가 아닌 값은 버린다. */
function readDecisionsByAction(summary: unknown): Record<string, number> | null {
    if (!isRecord(summary) || !isRecord(summary.decisionsByAction)) return null;
    const result: Record<string, number> = {};
    for (const [k, v] of Object.entries(summary.decisionsByAction)) {
        if (typeof v === 'number') result[k] = v;
    }
    return result;
}

function modeLabel(mode: string): string {
    switch (mode) {
        case 'paper':
            return '모의투자';
        case 'semi_auto':
            return '반자동';
        case 'auto':
            return '자동';
        case 'dry_run':
            return '모의투자';
        default:
            return mode;
    }
}

/** 초록은 실행 중, 빨강은 정지. 거래가 없는 날은 문제가 아니라 신호가 없는 날이다. */
function getHealthStatus(running: boolean, todayTrades: number) {
    if (!running) return { label: '시스템 정지', color: 'bg-red-500', textColor: 'text-red-400' };
    const label = todayTrades === 0 ? '정상, 오늘 거래 없음' : '정상 운영';
    return { label, color: 'bg-green-500', textColor: 'text-green-400' };
}

function timeAgo(dateStr: string): string {
    const diff = Date.now() - new Date(dateStr).getTime();
    const minutes = Math.floor(diff / 60_000);
    if (minutes < 1) return '방금 전';
    if (minutes < 60) return `${minutes}분 전`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours}시간 전`;
    const days = Math.floor(hours / 24);
    return `${days}일 전`;
}

function formatUsd(value: number): string {
    return `$${value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/** 매수가·현재가와 손익 방향 — 목표가(TP/SL)는 더 이상 % 기반이 아니라 §3의 재난 손절뿐이다. */
/**
 * 자동 사이징 한 줄 — 칸 수·칸 금액·일일 손실 한도는 execute가 총자산에서 도출한다(설정이 아니다).
 * 시세로 칸 수를 계산한 런이 아니면(위험 틱·데이터 부족) 그 사실을 붙인다.
 */
function sizingLabel(sizing: SizingSnapshot | null | undefined): string {
    if (!sizing) return '아직 판단 기록 없음';
    // 봇 예산이 0이고 든 것도 없다. "1칸, 칸당 $0.00"은 아무 말도 아니다.
    if (sizing.equity === 0) return '쓸 돈 없음';
    const parts = [`${sizing.slots}칸`];
    if (sizing.slotBudget != null) parts.push(`칸당 ${formatUsd(sizing.slotBudget)}`);
    if (sizing.dailyLossLimit != null) parts.push(`손실 한도 ${formatUsd(sizing.dailyLossLimit)}`);
    if (sizing.equity == null) parts.push('잔고 조회 실패');
    else if (sizing.slotsSource !== 'prices') parts.push('이전 판단의 칸 수');
    return parts.join(', ');
}

/** 계좌마다 따로 도는 값. 계좌가 하나면 이름을 붙이지 않는다. */
function perAccount(data: StatusResponse) {
    const accounts = data.accounts ?? [];
    return accounts.length > 1
        ? accounts.map((a) => ({
              name: brokerLabel(a.broker),
              trades: a.todayTrades,
              sizing: a.sizing,
              account: a,
          }))
        : [
              {
                  name: '',
                  trades: data.todayTrades,
                  sizing: data.sizing,
                  account: accounts[0],
              },
          ];
}

/** 이 계좌에서 봇이 산 금액 / 쓸 수 있는 돈. 예산을 줄였으면 앞이 더 클 수 있다. */
function budgetLabel(account: AccountStatus | undefined): string {
    if (!account?.botBudget) return '제한 없음';
    const { limit } = account.botBudget;
    return limit > 0
        ? `${formatUsd(account.invested ?? 0)} / ${formatUsd(limit)}`
        : '새로 사지 않음';
}

const signedPct = (v: number) => `${v > 0 ? '+' : ''}${(v * 100).toFixed(2)}%`;

/** 지수 저가 마감 트랙의 가상 성과 한 줄. */
function indexDipLabel(s: IndexDipStats): string {
    if (s.winRate === null || s.avgReturn === null) return '청산 기록 없음';
    return `${s.closed}건, 승률 ${(s.winRate * 100).toFixed(0)}%, 평균 ${signedPct(s.avgReturn)}`;
}

const EXIT_COLUMNS = ['마감 때 매도', '손절', '보유 기한'] as const;

function computePositionView(p: Position) {
    const avg = parseFloat(p.avgPrice);
    const current = p.currentPrice != null ? parseFloat(p.currentPrice) : null;
    const isLong = p.side === 'long';
    const cur = current ?? avg;
    const profitable = current == null ? null : isLong ? current >= avg : current <= avg;
    return { avg, cur, profitable };
}

function computePortfolio(positions: Position[]) {
    const totalInvested = positions.reduce((sum, p) => sum + Number(p.avgPrice) * p.quantity, 0);
    const currentValue = positions.reduce(
        (sum, p) => sum + Number(p.currentPrice ?? p.avgPrice) * p.quantity,
        0,
    );
    const pnlPercent =
        totalInvested > 0 ? ((currentValue - totalInvested) / totalInvested) * 100 : 0;

    return { totalInvested, currentValue, pnlPercent };
}

export function StatusPage() {
    const { data, isLoading, error } = useQuery({
        queryKey: ['status'],
        queryFn: ({ signal }) => api.getStatus(signal),
        refetchInterval: 30_000,
    });

    // Optimistically mark the alert dismissed so it disappears immediately.
    const dismissMutation = useOptimisticMutation<number, Trade[]>({
        mutationFn: (id) => api.dismissAlert(id),
        queryKey: ['trades'],
        updater: (old, id) =>
            old?.map((t) => (t.id === id ? { ...t, dismissedAt: new Date().toISOString() } : t)),
    });

    const { data: positions } = useQuery({
        queryKey: ['positions'],
        queryFn: ({ signal }) => api.getPositions(signal),
        // 현재가·목표가는 조회 시점 시세다(종목당 FMP 2회) — 30초 status보다 느리게.
        refetchInterval: 60_000,
    });

    const { data: trades } = useQuery({
        queryKey: ['trades'],
        queryFn: ({ signal }) => api.getTrades(signal),
    });

    const { data: configData } = useQuery({
        queryKey: ['config'],
        queryFn: ({ signal }) => api.getConfig(signal),
    });

    // Execute runs → find the run that actually made today's decision (§4.1). The
    // *latest* execute run is almost never that one — later risk-only ticks or
    // market_closed skips replace it. Default limit (200) covers several days of ticks.
    const { data: executeRuns } = useQuery({
        queryKey: ['cron-runs', 'execute'] as const,
        queryFn: async ({ queryKey: [, qType], signal }) => {
            const { runs } = await api.getCronRuns({ type: qType }, signal);
            return runs;
        },
        refetchInterval: 30_000,
    });

    if (isLoading) return <LoadingSkeleton />;
    if (error) return <ErrorMessage error={error as Error} />;
    if (!data) return null;

    const health = getHealthStatus(data.running, data.todayTrades);
    const openPositions = positions ?? [];
    const { totalInvested, currentValue, pnlPercent } = computePortfolio(openPositions);
    const recentTrades = (trades ?? []).slice(0, MAX_RECENT_TRADES);
    const ALERT_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
    const skippedTrades = (trades ?? []).filter(
        (t) =>
            t.mode === 'skipped' &&
            !t.dismissedAt &&
            Date.now() - new Date(t.executedAt).getTime() < ALERT_TTL_MS,
    );
    const cashBalance = data.cashBalance;
    const totalAssets = currentValue + (cashBalance ?? 0);

    // 오늘의 판단 — execute의 사이징 게이트는 더 이상 없다. 대신 오늘(NY) 하루 1회 판단
    // 틱의 결정 분포를 보여준다(§7). 그 런이 없으면(아직 판단 전이거나 어제 판단만 있으면)
    // 중립 상태를 보여준다 — 0건도 어제 값도 아니다(C1).
    const todayNy = nyDateString(new Date());
    // 계좌마다 따로 판단한다. 끝난 판단을 모두 더한다.
    const decisionRuns = (executeRuns ?? []).filter((r) => isTodaysDecisionRun(r, todayNy));
    const decided = decisionRuns.map((r) => readDecisionsByAction(r.summary));
    const actionCount = (...keys: string[]) =>
        decided.reduce((sum, d) => sum + keys.reduce((n, key) => n + (d?.[key] ?? 0), 0), 0);
    const buyCount = actionCount('mr_buy', 'idx_entry');
    const sellCount = actionCount('mr_exit_ma5', 'mr_exit_time', 'idx_exit');
    // 접수만 된 주문은 매수인지 매도인지 여기 적혀 있지 않다.
    const waitingCount = actionCount('order_submitted', 'order_partial');
    // auto에서 현금을 못 읽었거나 모자란 것도 예산 부족으로 센다.
    const skipBudgetCount = actionCount(
        'mr_skip_budget',
        'idx_skip_budget',
        'skipped_insufficient_cash',
        'skipped_no_buying_power',
    );
    const skipBreakerCount = actionCount('mr_skip_breaker', 'idx_skip_breaker');
    const mrRegimeOff = actionCount('mr_regime_off') > 0;
    const mrSoftRegimeCut = actionCount('mr_skip_soft_regime');
    const mrDataError = actionCount('mr_data_error', 'idx_data_error') > 0;

    const configEntries = configData as
        | { config?: { key: string; value: unknown }[]; watchlist?: { symbol: string }[] }
        | undefined;
    const watchlistItems =
        (configEntries?.watchlist as { symbol: string; enabled?: boolean }[] | undefined) ?? [];
    const mrMaxHoldDays = Number(
        configEntries?.config?.find((c) => c.key === 'mr_max_hold_days')?.value ?? 10,
    );
    const mrStopAtr = Number(
        configEntries?.config?.find((c) => c.key === 'mr_stop_atr')?.value ?? 10,
    );
    /**
     * 규칙을 못 읽은 행은 봇의 기본 규칙으로 적는다. 손절가가 비어 있는 이유는 둘이다: 설정에서 껐거나, 방금 열려 아직 채워지지
     * 않았다(다음 틱이 채운다). 뒤의 것을 "없음"으로 보이면 손절이 꺼진 줄 안다.
     */
    const exitOf = (p: Position) =>
        botExitFacts(
            {
                ...p,
                exitRule: p.exitRule ?? 'mr',
                maxHoldDays: p.maxHoldDays || mrMaxHoldDays || 10,
            },
            mrStopAtr > 0 ? '계산 전' : '없음',
        )!;

    return (
        <div className="space-y-4">
            <div className="flex items-center justify-between">
                <h1 className="text-lg font-semibold">시스템 상태</h1>
                <div className="flex items-center gap-2" aria-label="전체 건강 상태">
                    <span className={`inline-block h-2.5 w-2.5 rounded-full ${health.color}`} />
                    <span className={`text-sm font-medium ${health.textColor}`}>
                        {health.label}
                    </span>
                </div>
            </div>

            {data.tradingEnabled === false && (
                <div className="rounded-lg border border-red-500/30 bg-red-500/5 px-4 py-3">
                    <span className="text-sm font-medium text-red-400">
                        자동매매가 꺼져 있습니다. 봇 주식의 손절도 멈춰 있습니다.
                    </span>
                </div>
            )}

            <MyAccounts />

            <div className="grid grid-cols-1 gap-4 md:grid-cols-[1fr_1fr]">
                {/* Left column: 상태 지표 + 계좌 상태 + 경고 */}
                <div className="space-y-4">
                    {/* 상태 지표 */}
                    <div className="space-y-2">
                        <h2 className="text-xs font-medium text-neutral-500">상태 지표</h2>
                        <div className="divide-line border-line bg-card divide-y rounded-lg border">
                            <div className="flex items-center justify-between px-4 py-2.5">
                                <span className="text-xs text-neutral-400">시스템</span>
                                <div className="flex items-center gap-2">
                                    <span
                                        className={`inline-block h-2 w-2 rounded-full ${data.running ? 'bg-green-500' : 'bg-red-500'}`}
                                    />
                                    <span className="text-sm font-medium">
                                        {data.running ? '실행 중' : '정지'}
                                    </span>
                                </div>
                            </div>
                            <div className="flex items-center justify-between px-4 py-2.5">
                                <span className="text-xs text-neutral-400">봇 모드</span>
                                <span className="text-sm font-medium">
                                    {modeLabel(data.tradingMode)}
                                </span>
                            </div>
                            <div className="flex items-center justify-between px-4 py-2.5">
                                <span className="text-xs text-neutral-400">봇 포지션</span>
                                <span className="font-mono text-sm font-medium">
                                    {data.activePositions}
                                </span>
                            </div>
                            <div className="flex items-center justify-between px-4 py-2.5">
                                <span className="text-xs text-neutral-400">자동매매</span>
                                <span
                                    className={`text-sm font-medium ${
                                        data.tradingEnabled === false
                                            ? 'text-red-400'
                                            : 'text-green-400'
                                    }`}
                                >
                                    {data.tradingEnabled === false ? 'OFF' : 'ON'}
                                </span>
                            </div>
                            <div className="flex items-center justify-between px-4 py-2.5">
                                <span className="text-xs text-neutral-400">오늘 봇 거래</span>
                                {/* 한도는 계좌마다 따로다. 합계와 견주면 남은 횟수를 잘못 읽는다. */}
                                <span className="text-right font-mono text-sm font-medium">
                                    {perAccount(data).map(({ name, trades }) => (
                                        <span key={name} className="block">
                                            {name && (
                                                <span className="font-sans text-xs text-neutral-400">
                                                    {name}{' '}
                                                </span>
                                            )}
                                            {trades}
                                            {data.maxTradesPerDay != null && (
                                                <span className="text-neutral-500">
                                                    {' '}
                                                    / {data.maxTradesPerDay}
                                                </span>
                                            )}
                                        </span>
                                    ))}
                                </span>
                            </div>
                            <div className="px-4 py-2.5">
                                <div className="flex items-center justify-between">
                                    <span className="text-xs text-neutral-400">감시 종목</span>
                                    <span className="font-mono text-sm font-medium">
                                        {watchlistItems.length}종목
                                    </span>
                                </div>
                                {watchlistItems.length > 0 && (
                                    <div className="mt-1 flex flex-wrap gap-1">
                                        {watchlistItems.slice(0, 5).map((w) => (
                                            <span
                                                key={w.symbol}
                                                className={`text-2xs rounded px-1.5 py-0.5 font-medium ${
                                                    w.enabled !== false
                                                        ? 'bg-green-500/10 text-green-400'
                                                        : 'bg-red-500/10 text-red-400'
                                                }`}
                                            >
                                                {w.symbol}
                                            </span>
                                        ))}
                                        {watchlistItems.length > 5 && (
                                            <span className="text-2xs text-neutral-500">
                                                +{watchlistItems.length - 5}개
                                            </span>
                                        )}
                                    </div>
                                )}
                            </div>
                        </div>
                    </div>

                    {/* 지수 저가 마감 트랙 — 주문이 없는 가상 기록. 기준값은 10년 백테스트의 거래당 성과다
                        (docs/specs/2026-12-18-swing-backtest.md). */}
                    {data.indexDip && (
                        <div className="space-y-2">
                            <h2 className="text-xs font-medium text-neutral-500">
                                지수 저가 마감 (가상 기록)
                            </h2>
                            <div
                                className="divide-line border-line bg-card divide-y rounded-lg border"
                                data-testid="index-dip"
                            >
                                {(
                                    [
                                        ['1배 ETF', '1x', '승률 60%, 평균 +0.65%'],
                                        ['3배 ETF', '3x', '승률 60%, 평균 +1.61%'],
                                    ] as const
                                ).map(([label, group, baseline]) => (
                                    <div
                                        key={group}
                                        className="flex items-center justify-between gap-3 px-4 py-2.5"
                                    >
                                        <span className="shrink-0 text-xs text-neutral-400">
                                            {label}
                                        </span>
                                        <div className="text-right">
                                            <span className="font-mono text-xs text-neutral-300">
                                                {indexDipLabel(data.indexDip![group])}
                                            </span>
                                            <p className="text-2xs text-neutral-600">
                                                백테스트 {baseline}
                                            </p>
                                        </div>
                                    </div>
                                ))}
                                <div className="flex items-center justify-between gap-3 px-4 py-2.5">
                                    <span className="shrink-0 text-xs text-neutral-400">
                                        가상 보유
                                    </span>
                                    <span className="text-right font-mono text-xs text-neutral-300">
                                        {data.indexDip.open
                                            .map((o) => `${o.symbol} $${o.entryPrice.toFixed(2)}`)
                                            .join(', ') || '없음'}
                                    </span>
                                </div>
                            </div>
                        </div>
                    )}

                    {/* 계좌 상태 */}
                    <div className="space-y-2">
                        <h2 className="text-xs font-medium text-neutral-500">봇의 포지션</h2>
                        <div className="divide-line border-line bg-card divide-y rounded-lg border">
                            <div className="px-4 py-2.5">
                                <div className="flex items-center justify-between">
                                    <span className="text-xs text-neutral-400">보유 종목</span>
                                    <span className="font-mono text-sm font-medium">
                                        {openPositions.length}종목
                                    </span>
                                </div>
                                {openPositions.length > 0 && (
                                    <div className="mt-1 flex flex-wrap gap-1">
                                        {openPositions.slice(0, 5).map((p) => {
                                            const { profitable } = computePositionView(p);
                                            const chipClass =
                                                profitable === null
                                                    ? 'bg-neutral-500/10 text-neutral-400'
                                                    : profitable
                                                      ? 'bg-green-500/10 text-green-400'
                                                      : 'bg-red-500/10 text-red-400';
                                            return (
                                                <span
                                                    key={p.id}
                                                    className={`text-2xs rounded px-1.5 py-0.5 font-medium ${chipClass}`}
                                                >
                                                    {p.symbol}
                                                </span>
                                            );
                                        })}
                                        {openPositions.length > 5 && (
                                            <span className="text-2xs text-neutral-500">
                                                +{openPositions.length - 5}개
                                            </span>
                                        )}
                                    </div>
                                )}
                            </div>
                            <div className="flex items-center justify-between px-4 py-2.5">
                                <span className="text-xs text-neutral-400">총 투자 금액</span>
                                <span
                                    className="font-mono text-sm font-medium"
                                    data-testid="total-invested"
                                >
                                    {formatUsd(totalInvested)}
                                </span>
                            </div>
                            <div className="flex items-center justify-between px-4 py-2.5">
                                <span className="text-xs text-neutral-400">현재 평가 금액</span>
                                <span
                                    className="font-mono text-sm font-medium"
                                    data-testid="current-value"
                                >
                                    {formatUsd(currentValue)}
                                </span>
                            </div>
                            <div className="flex items-center justify-between px-4 py-2.5">
                                <span className="text-xs text-neutral-400">평가 수익률</span>
                                <span
                                    className={`font-mono text-sm font-medium ${pnlPercent > 0 ? 'text-green-400' : pnlPercent < 0 ? 'text-red-400' : ''}`}
                                    data-testid="pnl-percent"
                                >
                                    {pnlPercent > 0 ? '+' : ''}
                                    {pnlPercent.toFixed(2)}%
                                </span>
                            </div>
                            <div className="flex items-center justify-between px-4 py-2.5">
                                <span className="text-xs text-neutral-400">보유 현금</span>
                                <span
                                    className="font-mono text-sm font-medium"
                                    data-testid="cash-balance"
                                >
                                    {cashBalance != null ? formatUsd(cashBalance) : '-'}
                                </span>
                            </div>
                            {/* 계좌가 여럿이면 계좌별 현금 — 봇은 계좌마다 따로 사이징한다. */}
                            {(data.accounts?.length ?? 0) > 1 &&
                                data.accounts!.map((account) => (
                                    <div
                                        key={account.broker}
                                        className="flex items-center justify-between px-4 py-2 pl-8"
                                    >
                                        <span className="text-xs text-neutral-500">
                                            {brokerLabel(account.broker)}, 보유{' '}
                                            {account.activePositions}종목
                                        </span>
                                        <span className="font-mono text-xs text-neutral-300">
                                            {account.cashBalance != null
                                                ? formatUsd(account.cashBalance)
                                                : '-'}
                                        </span>
                                    </div>
                                ))}
                            <div className="flex items-center justify-between px-4 py-2.5">
                                <span className="text-xs text-neutral-400">현금 + 봇 주식</span>
                                <span
                                    className="font-mono text-sm font-medium"
                                    data-testid="total-assets"
                                >
                                    {formatUsd(totalAssets)}
                                </span>
                            </div>
                            {data.accounts?.some((a) => a.botBudget) && (
                                <div className="flex items-center justify-between gap-3 px-4 py-2.5">
                                    <span className="shrink-0 text-xs text-neutral-400">
                                        봇 예산
                                    </span>
                                    <span
                                        className="text-right font-mono text-xs text-neutral-300"
                                        data-testid="bot-budget"
                                    >
                                        {perAccount(data).map(({ name, account }) => (
                                            <span key={name} className="block">
                                                {name && `${name} `}
                                                {budgetLabel(account)}
                                            </span>
                                        ))}
                                    </span>
                                </div>
                            )}
                            <div className="flex items-center justify-between gap-3 px-4 py-2.5">
                                <span className="shrink-0 text-xs text-neutral-400">
                                    자동 사이징
                                </span>
                                <span
                                    className="text-right font-mono text-xs text-neutral-300"
                                    data-testid="auto-sizing"
                                >
                                    {perAccount(data).map(({ name, sizing }) => (
                                        <span key={name} className="block">
                                            {name && `${name} `}
                                            {sizingLabel(sizing)}
                                        </span>
                                    ))}
                                </span>
                            </div>
                        </div>

                        {/* 포지션별 목표 */}
                        {openPositions.length > 0 && (
                            <div className="space-y-2">
                                <h2 className="text-xs font-medium text-neutral-500">
                                    포지션별 목표
                                </h2>
                                {/* Mobile: stacked cards */}
                                <div
                                    className="space-y-2 sm:hidden"
                                    data-testid="position-targets-mobile"
                                >
                                    {openPositions.map((p) => {
                                        const { avg, cur, profitable } = computePositionView(p);
                                        const curColor =
                                            profitable === null
                                                ? ''
                                                : profitable
                                                  ? 'text-green-400'
                                                  : 'text-red-400';
                                        return (
                                            <div
                                                key={p.id}
                                                className="border-line bg-card rounded-lg border px-3 py-2.5"
                                            >
                                                <p className="text-xs font-semibold">{p.symbol}</p>
                                                <div className="mt-1.5 grid grid-cols-2 gap-x-4 gap-y-1 text-xs">
                                                    <span className="text-neutral-500">매수가</span>
                                                    <span className="text-right font-mono text-neutral-300">
                                                        {usd(avg)}
                                                    </span>
                                                    <span className="text-neutral-500">현재가</span>
                                                    <span
                                                        className={`text-right font-mono ${curColor}`}
                                                    >
                                                        {usd(cur)}
                                                    </span>
                                                    {exitOf(p).map(([name, value]) => (
                                                        <Fragment key={name}>
                                                            <span className="text-neutral-500">
                                                                {name}
                                                            </span>
                                                            <span className="text-right font-mono text-neutral-300">
                                                                {value}
                                                            </span>
                                                        </Fragment>
                                                    ))}
                                                </div>
                                            </div>
                                        );
                                    })}
                                </div>
                                {/* Desktop: table */}
                                <div
                                    className="border-line bg-card hidden rounded-lg border sm:block"
                                    data-testid="position-targets-table"
                                >
                                    <table className="text-2xs w-full">
                                        <thead>
                                            <tr className="border-line border-b text-neutral-500">
                                                <th className="px-3 py-2 text-left font-medium">
                                                    종목
                                                </th>
                                                <th className="px-3 py-2 text-right font-medium">
                                                    매수가
                                                </th>
                                                <th className="px-3 py-2 text-right font-medium">
                                                    현재가
                                                </th>
                                                {EXIT_COLUMNS.map((name) => (
                                                    <th
                                                        key={name}
                                                        className="px-3 py-2 text-right font-medium"
                                                    >
                                                        {name}
                                                    </th>
                                                ))}
                                            </tr>
                                        </thead>
                                        <tbody className="divide-line divide-y">
                                            {openPositions.map((p) => {
                                                const { avg, cur, profitable } =
                                                    computePositionView(p);
                                                const curColor =
                                                    profitable === null
                                                        ? ''
                                                        : profitable
                                                          ? 'text-green-400'
                                                          : 'text-red-400';
                                                return (
                                                    <tr key={p.id}>
                                                        <td className="px-3 py-2 font-medium">
                                                            {p.symbol}
                                                        </td>
                                                        <td className="px-3 py-2 text-right font-mono text-neutral-300">
                                                            ${avg.toFixed(2)}
                                                        </td>
                                                        <td
                                                            className={`px-3 py-2 text-right font-mono ${curColor}`}
                                                        >
                                                            ${cur.toFixed(2)}
                                                        </td>
                                                        {EXIT_COLUMNS.map((name) => (
                                                            <td
                                                                key={name}
                                                                className="px-3 py-2 text-right font-mono text-neutral-300"
                                                            >
                                                                {exitOf(p).find(
                                                                    ([n]) => n === name,
                                                                )?.[1] ?? '-'}
                                                            </td>
                                                        ))}
                                                    </tr>
                                                );
                                            })}
                                        </tbody>
                                    </table>
                                </div>
                            </div>
                        )}
                    </div>

                    {/* 경고: 잔고 부족으로 미실행된 거래 */}
                    {skippedTrades.length > 0 && (
                        <section>
                            <h2 className="text-xs font-medium text-yellow-500">경고</h2>
                            <div className="mt-2 space-y-1.5">
                                {skippedTrades.slice(0, 5).map((trade) => (
                                    <div
                                        key={trade.id}
                                        className="rounded-lg border border-yellow-500/20 bg-yellow-500/5 px-3 py-2"
                                    >
                                        <div className="flex items-center justify-between">
                                            <div className="flex items-center gap-2">
                                                <span className="text-xs font-medium text-yellow-400">
                                                    {trade.symbol}
                                                </span>
                                                <span className="text-2xs text-yellow-500">
                                                    잔고 부족
                                                </span>
                                            </div>
                                            <div className="flex items-center gap-2">
                                                <span className="text-2xs text-yellow-500">
                                                    {timeAgo(trade.executedAt)}
                                                </span>
                                                <button
                                                    type="button"
                                                    onClick={() => dismissMutation.mutate(trade.id)}
                                                    className="text-2xs flex min-h-[44px] min-w-[44px] items-center justify-center rounded px-2 text-yellow-400 hover:bg-yellow-500/10 active:bg-yellow-500/10"
                                                >
                                                    확인
                                                </button>
                                            </div>
                                        </div>
                                        <p className="text-2xs mt-0.5 text-yellow-500">
                                            {trade.reason}
                                        </p>
                                    </div>
                                ))}
                            </div>
                        </section>
                    )}

                    {/* 오늘의 판단 — 오늘(NY) 하루 1회 판단 틱의 결정 분포 (§7, C1). 그 틱이 아직
                        없으면(또는 어제 것뿐이면) 0건이 아니라 중립 상태를 보여준다. */}
                    <section>
                        <h2 className="text-xs font-medium text-neutral-500">
                            오늘의 판단
                            {/* 계좌 하나가 아직이면 그렇게 적는다. 합계가 하루치로 읽히면 안 된다. */}
                            {decisionRuns.length > 0 &&
                                decisionRuns.length < (data.accounts?.length ?? 1) &&
                                ` (계좌 ${data.accounts!.length}개 중 ${decisionRuns.length}개)`}
                        </h2>
                        {decisionRuns.length > 0 ? (
                            <div className="mt-2 flex flex-wrap gap-2 text-xs">
                                <span className="rounded bg-green-500/10 px-2 py-1 text-green-400">
                                    매수 {buyCount}
                                </span>
                                <span className="rounded bg-red-500/10 px-2 py-1 text-red-400">
                                    매도 {sellCount}
                                </span>
                                {waitingCount > 0 && (
                                    <span className="rounded bg-neutral-700 px-2 py-1 text-neutral-300">
                                        체결 대기 {waitingCount}
                                    </span>
                                )}
                                <span className="rounded bg-neutral-700 px-2 py-1 text-neutral-300">
                                    예산 부족 {skipBudgetCount}
                                </span>
                                <span className="rounded bg-orange-500/10 px-2 py-1 text-orange-400">
                                    한도 차단 {skipBreakerCount}
                                </span>
                                {mrRegimeOff && (
                                    <span className="rounded bg-yellow-500/10 px-2 py-1 text-yellow-400">
                                        국면 필터로 진입 없음
                                    </span>
                                )}
                                {mrSoftRegimeCut > 0 && (
                                    <span className="rounded bg-yellow-500/10 px-2 py-1 text-yellow-400">
                                        SPY 50일선 보유 제한 {mrSoftRegimeCut}
                                    </span>
                                )}
                                {mrDataError && (
                                    <span className="rounded bg-red-500/10 px-2 py-1 text-red-400">
                                        데이터 오류
                                    </span>
                                )}
                            </div>
                        ) : (
                            <p className="mt-2 text-xs text-neutral-500">오늘 판단 전</p>
                        )}
                    </section>
                </div>

                {/* Right column: 최근 활동 */}
                <div className="space-y-2">
                    <h2 className="text-xs font-medium text-neutral-500">
                        최근 봇 거래
                        {recentTrades.length > 0 && (
                            <span className="ml-1 text-neutral-600">({recentTrades.length})</span>
                        )}
                    </h2>
                    <div className="divide-line border-line bg-card divide-y rounded-lg border md:max-h-[calc(100vh-12rem)] md:overflow-y-auto">
                        {recentTrades.length > 0 ? (
                            recentTrades.map((trade) => (
                                <div
                                    key={trade.id}
                                    className="flex items-center justify-between px-4 py-2.5"
                                >
                                    <div className="flex items-center gap-2">
                                        <span className="text-sm font-semibold">
                                            {trade.symbol}
                                        </span>
                                        <span
                                            className={`text-2xs rounded px-1.5 py-0.5 font-medium ${
                                                trade.side === 'buy'
                                                    ? 'bg-green-500/10 text-green-400'
                                                    : 'bg-red-500/10 text-red-400'
                                            }`}
                                        >
                                            {trade.side === 'buy' ? '매수' : '매도'}
                                        </span>
                                    </div>
                                    <div className="flex items-center gap-3">
                                        <span className="text-ink font-mono text-sm">
                                            {formatUsd(Number(trade.price))}
                                        </span>
                                        <span className="text-xs text-neutral-500">
                                            {timeAgo(trade.executedAt)}
                                        </span>
                                    </div>
                                </div>
                            ))
                        ) : (
                            <div className="px-4 py-4">
                                <p className="text-xs text-neutral-500">거래 내역 없음</p>
                            </div>
                        )}
                    </div>
                </div>
            </div>
        </div>
    );
}
