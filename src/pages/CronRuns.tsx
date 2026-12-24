import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';
import type { CronRun, CronDecision } from '@/lib/api';
import { EmptyState } from '@/components/EmptyState';
import { ErrorMessage } from '@/components/ErrorMessage';
import { LoadingSkeleton } from '@/components/LoadingSkeleton';

// ─── types ───────────────────────────────────────────────────────────────────

type CronTypeFilter = 'all' | 'execute' | 'review' | 'reconcile';

type StatusFilter = 'all' | 'completed' | 'skipped' | 'error' | 'running';

type DatePreset = 'today' | '7d' | '30d';

// ─── helpers ──────────────────────────────────────────────────────────────────

const ANALYSIS_CRON_TYPES = ['technical', 'news', 'options', 'fundamental'] as const;

function isAnalysisCronType(cronType: string): boolean {
    return ANALYSIS_CRON_TYPES.includes(cronType as (typeof ANALYSIS_CRON_TYPES)[number]);
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value != null && typeof value === 'object' && !Array.isArray(value);
}

type ScoreComponents = {
    /** 컨플루언스·의회는 이 축이 생기기 전 레코드에 없다 → 없으면 그 항목만 빠진다. */
    confluence: number | null;
    technical: number;
    news: number;
    options: number;
    fundamental: number;
    congress: number | null;
};

const COMPONENT_KEYS = ['technical', 'news', 'options', 'fundamental'] as const;

/** Safely read `detail.components` from an untyped decision detail blob. */
function readScoreComponents(detail: unknown): ScoreComponents | null {
    if (!isRecord(detail) || !isRecord(detail.components)) return null;
    const c = detail.components;
    if (!COMPONENT_KEYS.every((k) => typeof c[k] === 'number')) return null;
    return {
        // 구 레코드에는 이 두 키가 없다. 필수로 올리면 과거 결정이 전부 raw JSON 폴백으로
        // 떨어지므로, 있을 때만 렌더한다.
        confluence: typeof c.confluence === 'number' ? c.confluence : null,
        technical: c.technical as number,
        news: c.news as number,
        options: c.options as number,
        fundamental: c.fundamental as number,
        congress: typeof c.congress === 'number' ? c.congress : null,
    };
}

type GateInfo = {
    source: string;
    fraction: number;
    limitedBy: string | null;
    reason: string | null;
};

/** Safely read `detail.gate` (AI trade-gate audit block) from an untyped decision detail blob. */
function readGateDetail(detail: unknown): GateInfo | null {
    if (!isRecord(detail) || !isRecord(detail.gate)) return null;
    const g = detail.gate;
    if (typeof g.source !== 'string' || typeof g.fraction !== 'number') return null;
    return {
        source: g.source,
        fraction: g.fraction,
        limitedBy: typeof g.limitedBy === 'string' ? g.limitedBy : null,
        reason: typeof g.reason === 'string' ? g.reason : null,
    };
}

type MrDetail = {
    price: number | null;
    rsi2: number | null;
    sma200: number | null;
    sma5: number | null;
    atr14: number | null;
    spyPrice: number | null;
    spySma200: number | null;
    /** 소프트 국면 캡이 쓰는 SPY 50일선(옵션). 캡이 꺼진 런의 옛 행에는 없다. */
    spySma50: number | null;
    /** `detail.mr.softRegime`의 상한·판단 시점 열린 포지션 수 — 캡이 켜진 런의 신호 행에만 있다. */
    softCap: number | null;
    softOpen: number | null;
    stopPrice: number | null;
    rank: number | null;
    holdDays: number | null;
    signal: boolean | null;
    /** e.g. 'sold_today' on an mr_hold row — distinguishes "no signal" from "already
     * sold today, no re-entry" (§3 "물타기 없음"), or 'sold_today_query_failed'. */
    reason: string | null;
};

function numOrNull(v: unknown): number | null {
    return typeof v === 'number' ? v : null;
}

/**
 * Safely read `detail.mr` (일봉 RSI(2) 전략 판단 근거, §7) from an untyped decision detail
 * blob. Only requires `detail.mr` to exist — rows without `rsi2` (mr_stop_atr's
 * `{price, stopPrice}`, mr_regime_off's `{spyPrice, spySma200}`, mr_forced_exit) are real
 * shapes too, not malformed ones, so they must not fall through to the raw-JSON fallback.
 */
function readMrDetail(detail: unknown): MrDetail | null {
    if (!isRecord(detail) || !isRecord(detail.mr)) return null;
    const mr = detail.mr;
    return {
        price: numOrNull(mr.price),
        rsi2: numOrNull(mr.rsi2),
        sma200: numOrNull(mr.sma200),
        sma5: numOrNull(mr.sma5),
        atr14: numOrNull(mr.atr14),
        spyPrice: numOrNull(mr.spyPrice),
        spySma200: numOrNull(mr.spySma200),
        spySma50: numOrNull(mr.spySma50),
        softCap: isRecord(mr.softRegime) ? numOrNull(mr.softRegime.cap) : null,
        softOpen: isRecord(mr.softRegime) ? numOrNull(mr.softRegime.openPositions) : null,
        stopPrice: numOrNull(mr.stopPrice),
        rank: numOrNull(mr.rank),
        holdDays: numOrNull(mr.holdDays),
        signal: typeof mr.signal === 'boolean' ? mr.signal : null,
        reason: typeof mr.reason === 'string' ? mr.reason : null,
    };
}

/** Renders only the fields that are actually present — order matches the fixed
 * "RSI2 X.X · 순위 N" prefix historically shown for mr_buy so existing assertions hold. */
function formatMrDetail(mr: MrDetail): string {
    const parts: string[] = [];
    if (mr.rsi2 !== null) parts.push(`RSI2 ${mr.rsi2.toFixed(1)}`);
    if (mr.rank !== null) parts.push(`순위 ${mr.rank}`);
    if (mr.price !== null) parts.push(`가격 $${mr.price.toFixed(2)}`);
    if (mr.stopPrice !== null) parts.push(`손절 $${mr.stopPrice.toFixed(2)}`);
    if (mr.sma200 !== null) parts.push(`SMA200 $${mr.sma200.toFixed(2)}`);
    if (mr.sma5 !== null) parts.push(`SMA5 $${mr.sma5.toFixed(2)}`);
    if (mr.atr14 !== null) parts.push(`ATR14 ${mr.atr14.toFixed(2)}`);
    if (mr.spyPrice !== null) parts.push(`SPY $${mr.spyPrice.toFixed(2)}`);
    if (mr.spySma200 !== null) parts.push(`SPY SMA200 $${mr.spySma200.toFixed(2)}`);
    if (mr.spySma50 !== null) parts.push(`SPY SMA50 $${mr.spySma50.toFixed(2)}`);
    if (mr.softCap !== null) {
        parts.push(`보유 제한 ${mr.softOpen ?? '?'}/${mr.softCap}`);
    }
    if (mr.holdDays !== null) parts.push(`보유 ${mr.holdDays}일`);
    if (mr.signal === true) parts.push('신호');
    // 'sold_today' 등 — mr_hold가 "신호 없음"인지 "오늘 이미 매도돼 재진입 안 함"인지 구분한다.
    if (mr.reason !== null) parts.push(`사유 ${mr.reason}`);
    return parts.join(', ');
}

/** 지수 저가 마감 트랙(`detail.idx`) — 가상 기록(`idx_buy`·`idx_sell`)과 실제 주문(`idx_entry`·`idx_exit`)이 같은 모양을 쓴다. */
function formatIndexDipDetail(detail: unknown): string | null {
    if (!isRecord(detail) || !isRecord(detail.idx)) return null;
    const { price, ibs, rsi2, sma200, holdDays, entryPrice, netReturn } = detail.idx;
    const parts: string[] = [];
    if (typeof price === 'number') parts.push(`가격 $${price.toFixed(2)}`);
    if (typeof ibs === 'number') parts.push(`당일 위치 ${(ibs * 100).toFixed(0)}%`);
    if (typeof rsi2 === 'number') parts.push(`RSI2 ${rsi2.toFixed(1)}`);
    if (typeof sma200 === 'number') parts.push(`SMA200 $${sma200.toFixed(2)}`);
    if (typeof holdDays === 'number') parts.push(`보유 ${holdDays}일`);
    if (typeof entryPrice === 'number') parts.push(`진입 $${entryPrice.toFixed(2)}`);
    if (typeof netReturn === 'number') parts.push(`수익률 ${(netReturn * 100).toFixed(2)}%`);
    return parts.join(', ');
}

type ReviewDetail = {
    dropCause: string | null;
    fraction: number | null;
    confidence: number | null;
    afterClose: boolean;
};

/** Safely read the AI 리뷰(review cron) decision detail — `{dropCause, fraction,
 * confidence}` sits directly on `detail`, not nested like `detail.mr`. Without this the
 * 'reviewed' row falls through to the raw-JSON `<pre>` fallback (C7). */
function readReviewDetail(detail: unknown): ReviewDetail | null {
    if (!isRecord(detail)) return null;
    if (
        typeof detail.dropCause !== 'string' &&
        typeof detail.fraction !== 'number' &&
        typeof detail.confidence !== 'number'
    ) {
        return null;
    }
    return {
        dropCause: typeof detail.dropCause === 'string' ? detail.dropCause : null,
        fraction: typeof detail.fraction === 'number' ? detail.fraction : null,
        confidence: typeof detail.confidence === 'number' ? detail.confidence : null,
        afterClose: detail.afterClose === true,
    };
}

function formatReviewDetail(r: ReviewDetail): string {
    const parts: string[] = [];
    if (r.dropCause !== null) parts.push(`사유 ${r.dropCause}`);
    if (r.fraction !== null) parts.push(`비중 ${r.fraction.toFixed(2)}`);
    if (r.confidence !== null) parts.push(`확신도 ${r.confidence.toFixed(2)}`);
    if (r.afterClose) parts.push('장마감 후');
    return parts.join(', ');
}

/** A bare `{ reason: string }` detail with no `.mr`/review shape (e.g. execute's
 * `sold_today_query_failed` on mr_data_error) — real, just minimal. Rendered as a short
 * line instead of falling through to the raw-JSON `<pre>`. */
function readReasonOnlyDetail(detail: unknown): string | null {
    if (!isRecord(detail) || isRecord(detail.mr)) return null;
    return typeof detail.reason === 'string' ? detail.reason : null;
}

/** Whether this decision's `detail.mr` object exists — used to suppress the raw
 * `score` badge for mr-strategy rows (C7): the score column holds RSI(2) as an
 * unbounded numeric string, and the mr detail line below already shows it formatted. */
function hasMrDetail(detail: unknown): boolean {
    return isRecord(detail) && isRecord(detail.mr);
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

function formatAbsTime(dateStr: string): string {
    const d = new Date(dateStr);
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    const hh = String(d.getHours()).padStart(2, '0');
    const min = String(d.getMinutes()).padStart(2, '0');
    const ss = String(d.getSeconds()).padStart(2, '0');
    return `${mm}/${dd} ${hh}:${min}:${ss}`;
}

function formatDuration(ms: number | null): string {
    if (ms == null) return '-';
    if (ms < 1000) return `${ms}ms`;
    return `${(ms / 1000).toFixed(1)}s`;
}

function getDateRange(preset: DatePreset): { from: string; to: string } {
    const now = new Date();
    const to = now.toISOString();
    if (preset === 'today') {
        const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
        return { from: start.toISOString(), to };
    }
    if (preset === '7d') {
        const start = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
        return { from: start.toISOString(), to };
    }
    // 30d
    const start = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
    return { from: start.toISOString(), to };
}

function cronTypeLabel(type: string): string {
    switch (type) {
        case 'technical':
            return '기술';
        case 'news':
            return '뉴스';
        case 'options':
            return '옵션';
        case 'fundamental':
            return '펀더멘털';
        case 'execute':
            return '실행';
        case 'review':
            return 'AI 리뷰';
        case 'reconcile':
            return '정합';
        case 'holdings_sync':
            return '보유 동기화';
        default:
            return type;
    }
}

function cronTypeChipClass(type: string): string {
    switch (type) {
        case 'execute':
            return 'bg-blue-500/10 text-blue-400';
        case 'review':
            return 'bg-purple-500/10 text-purple-400';
        case 'reconcile':
            return 'bg-violet-500/10 text-violet-400';
        case 'technical':
        case 'news':
        case 'options':
        case 'fundamental':
            return 'bg-teal-500/10 text-teal-400';
        default:
            return 'bg-neutral-700 text-neutral-300';
    }
}

// `execute` outcomes where a **risk** circuit breaker tripped but the run still finished normally
// (exit-only mode — see api/cron/execute.ts risk-breaker docs). `cron_runs.status` for these
// is 'completed', same as a routine run, so color must be decided from `outcome`, not `status`
// alone, or a breaker trip reads as a normal green completion.
//
// `outside_entry_window`도 'completed'와 짝을 이룬다(창 밖이어도 보유 포지션이 있으면 실행이
// 완주한다). 그래도 이 Set에는 **넣지 않는다** — 진입 시간 창은 리스크 사건이 아니라 정상
// 운영 상태이고, 기본 창 기준으로 포지션을 들고 있으면 매 거래일 반복해서 발생한다. 그걸
// 주황 warning으로 칠하면 진짜 손실 한도 트립이 같은 색에 묻힌다.
// 나머지 outcome(market_status_unavailable, us_market_holiday, trading_disabled,
// empty_watchlist, disabled, queue_empty, …)은 status 'skipped'하고만 짝을 이루고, 그건 이미
// 초록이 아니라 중립으로 렌더된다. 예외는 `timeout` 하나 — 스테일 파이널라이저가 status
// 'error'로 쓰므로 그쪽 경로에서 이미 빨강으로 뜬다. 어느 쪽이든 이 Set이 필요 없다.
const RISK_OUTCOMES = new Set(['daily_loss_limit', 'daily_trade_limit']);

/** Effective visual state for a run — 'warning' overrides a misleadingly-green 'completed'. */
function runVisualState(run: CronRun): string {
    if (run.status === 'completed' && run.outcome != null && RISK_OUTCOMES.has(run.outcome)) {
        return 'warning';
    }
    return run.status;
}

function statusBorderClass(state: string): string {
    switch (state) {
        case 'completed':
            return 'border-l-green-500';
        case 'error':
            return 'border-l-red-500';
        case 'warning':
            return 'border-l-orange-500';
        case 'running':
            return 'border-l-amber-500';
        default:
            return 'border-l-neutral-600';
    }
}

function statusDotClass(state: string): string {
    switch (state) {
        case 'completed':
            return 'bg-green-500';
        case 'error':
            return 'bg-red-500';
        case 'warning':
            return 'bg-orange-500';
        case 'running':
            return 'bg-amber-500 animate-pulse';
        default:
            return 'bg-neutral-600';
    }
}

function outcomeTextClass(state: string): string {
    switch (state) {
        case 'completed':
            return 'text-green-400';
        case 'error':
            return 'text-red-400';
        case 'warning':
            return 'text-orange-400';
        case 'running':
            return 'text-amber-400';
        default:
            return 'text-neutral-500';
    }
}

/**
 * Chip color family per action (C6): green = executed buy/positive outcome, red = failure
 * or something needing operator attention (rejections, needs_review, stop-backfill
 * failure, mid-loop kill-switch stop), orange/yellow = entry blocked or skipped (budget,
 * cash, pending state), blue = order submitted/partial (in flight, not a failure), gray =
 * idempotent no-op (already open/closed) or unmapped.
 */
function actionChipClass(action: string): string {
    switch (action) {
        case 'buy':
        case 'average_in':
        case 'mr_buy':
        case 'idx_entry':
        case 'reviewed':
            return 'bg-green-500/10 text-green-400';
        case 'sell':
        case 'error':
        case 'gate_error':
        case 'mr_stop_atr':
        case 'mr_data_error':
        case 'mr_forced_exit':
        case 'review_error':
        case 'order_rejected':
        case 'needs_review':
        case 'stop_backfill_failed':
        case 'stop_unconfirmed':
        case 'broker_lookup_failed':
        case 'trading_disabled_mid_loop':
            return 'bg-red-500/10 text-red-400';
        case 'gate_skipped_deadline':
        case 'entry_blocked':
        case 'mr_skip_breaker':
        case 'idx_skip_breaker':
            return 'bg-orange-500/10 text-orange-400';
        case 'entry_deferred':
        case 'exit_deferred':
        case 'mr_regime_off':
        case 'mr_track_off':
        case 'mr_skip_weekend':
        case 'mr_skip_cash_bracket':
        case 'skip_bot_budget':
        case 'idx_data_error':
        case 'idx_skip_budget':
        case 'mr_skip_budget':
        case 'mr_skip_soft_regime':
        case 'skipped_insufficient_cash':
        case 'skipped_no_buying_power':
        case 'skipped_no_price':
        case 'skipped_split':
        case 'skipped_not_sellable':
        case 'pending_order_in_progress':
        case 'pending_exists':
        case 'pending_sell_in_progress':
        case 'run_deadline':
            return 'bg-yellow-500/10 text-yellow-400';
        case 'mr_exit_ma5':
        case 'mr_exit_time':
        case 'idx_buy':
        case 'idx_sell':
        case 'idx_exit':
        case 'order_submitted':
        case 'order_partial':
        case 'adopted_broker_order':
            return 'bg-blue-500/10 text-blue-400';
        case 'already_open':
        case 'already_closed':
            return 'bg-neutral-700 text-neutral-400';
        default:
            return 'bg-neutral-700 text-neutral-400';
    }
}

/**
 * 새 전략(mr_*)·AI 리뷰 액션의 한글 라벨. 구 액션(buy/hold/entry_blocked 등)은 매핑이
 * 없으므로 원문을 그대로 보여준다 — 과거 결정 행이 화면에서 다른 문구로 바뀌면 감사 로그와
 * 어긋난다.
 */
function decisionActionLabel(action: string): string {
    switch (action) {
        case 'mr_buy':
            return '매수';
        case 'mr_skip_budget':
            return '예산 부족';
        case 'mr_skip_breaker':
            return '한도 차단';
        case 'mr_skip_soft_regime':
            return '보유 수 제한';
        case 'mr_regime_off':
            return '국면 필터';
        case 'mr_hold':
            return '신호 없음';
        case 'mr_track_off':
            return 'RSI(2) 매수 꺼짐';
        case 'idx_buy':
            return '지수 가상 매수';
        case 'idx_sell':
            return '지수 가상 매도';
        case 'idx_hold':
            return '지수 신호 없음';
        case 'idx_data_error':
            return '지수 데이터 오류';
        case 'idx_entry':
            return '지수 매수';
        case 'idx_exit':
            return '지수 보유기간 청산';
        case 'idx_keep':
            return '지수 보유 중';
        case 'idx_skip_budget':
            return '지수 예산 부족';
        case 'idx_skip_breaker':
            return '지수 한도 차단';
        case 'mr_skip_weekend':
            return '휴장 전날 매수 금지';
        case 'mr_skip_cash_bracket':
            return '현금 구간: 지수 ETF만';
        case 'skip_bot_budget':
            return '봇 예산 0: 매수 안 함';
        case 'mr_exit_ma5':
            return 'MA5 회복 청산';
        case 'mr_exit_time':
            return '보유기간 청산';
        case 'mr_stop_atr':
            return '재난 손절';
        case 'mr_data_error':
            return '데이터 오류';
        case 'mr_forced_exit':
            return '한도 강제청산';
        case 'stop_unconfirmed':
            return '손절 시세 불일치';
        case 'adopted_broker_order':
            return '브로커 주문 연결';
        case 'broker_lookup_failed':
            return '브로커 주문 조회 실패';
        case 'reviewed':
            return 'AI 리뷰';
        case 'review_error':
            return 'AI 리뷰 오류';
        // 주문 실행 결과 (api/cron/_orders.ts) — 판단(mr_*)과 별개로 결정 행에 그대로 남는다.
        case 'order_submitted':
            return '주문 제출';
        case 'order_partial':
            return '부분 체결';
        case 'needs_review':
            return '검토 필요';
        case 'order_rejected':
            return '주문 거부';
        case 'skipped_insufficient_cash':
            return '현금 부족';
        case 'skipped_no_buying_power':
            return '매수 여력 조회 실패';
        case 'skipped_no_price':
            return '가격 없음';
        case 'skipped_split':
            return '분할 확인 중';
        case 'skipped_not_sellable':
            return '매도가능수량 없음';
        case 'already_open':
            return '이미 보유중';
        case 'already_closed':
            return '이미 청산됨';
        case 'trading_disabled_mid_loop':
            return '실행중 매매중지';
        case 'pending_order_in_progress':
            return '진행중 주문 있음';
        case 'pending_exists':
            return '승인 대기중';
        case 'pending_sell_in_progress':
            return '매도 진행중';
        case 'run_deadline':
            return '시간초과 미처리';
        case 'stop_backfill_failed':
            return '손절가 채우기 실패';
        default:
            return action;
    }
}

// ─── summary parsing ──────────────────────────────────────────────────────────

/** 진입이 리스크 차단기가 아니라 시간 창 때문에 막혔는가. */
function isWindowBlock(entriesBlockedBy: unknown): boolean {
    return entriesBlockedBy === 'outside_entry_window';
}

function breakerLabel(outcome: unknown): string {
    if (outcome === 'daily_loss_limit') return '일일 손실 한도';
    if (outcome === 'daily_trade_limit') return '일일 체결 한도';
    // 한글 UI에 영문 snake_case가 그대로 노출되면 운영자가 원인을 읽지 못한다. 창은 리스크
    // 차단기가 아니라 정상 운영 상태이므로 '한도'가 아닌 중립적인 문구를 쓴다.
    if (outcome === 'outside_entry_window') return '진입 시간 창 밖';
    return typeof outcome === 'string' ? outcome : '알 수 없음';
}

function parseSummary(cronType: string, summary: unknown): string {
    try {
        if (!isRecord(summary)) return '';
        const s = summary;

        if (cronType === 'holdings_sync') {
            return typeof s.applied === 'number' ? `${s.applied}건 동기화` : '';
        }

        if (cronType === 'execute') {
            const parts: string[] = [];
            if (s.exitOnly === true) {
                const forced = s.exitsForcedFull === true ? ', 전량청산' : '';
                // ⚠는 회로차단기 발동 전용이다. 창 밖 진입 차단은 정상 상태라 붙이지 않는다.
                const mark = isWindowBlock(s.entriesBlockedBy) ? '' : '⚠ ';
                parts.push(`${mark}청산전용 (${breakerLabel(s.entriesBlockedBy)})${forced}`);
            } else if (s.exitsForcedFull === true) {
                // 봇 예산이 0인 계좌는 막을 진입이 없다. 손실 한도를 넘은 것은 드러나야 한다.
                parts.push(`⚠ ${breakerLabel('daily_loss_limit')}, 전량청산`);
            }
            // 마감 임박으로 판단이 중간에 잘렸다 — 다음 틱이 이어서 한다(§4.1).
            if (s.closeCutoffHit === true) parts.push('⚠ 마감 임박 중단');
            if (typeof s.symbolsEvaluated === 'number') {
                parts.push(`${s.symbolsEvaluated}종목`);
            }
            // 판단 단계가 하루 한 번으로 모인 뒤(§4.1), 이 틱이 그 판단을 실제로 돌렸는지가
            // 손절 확인만 하고 지나간 틱과 구분되는 핵심 신호다(cron-health §6 참조).
            if (s.decisionPhase === 'done') parts.push('판단');
            if (typeof s.todayUnrealizedChange === 'number') {
                const sign = s.todayUnrealizedChange >= 0 ? '+' : '';
                parts.push(`평가손익 ${sign}${s.todayUnrealizedChange.toFixed(2)}`);
            }
            if (s.decisionsByAction && typeof s.decisionsByAction === 'object') {
                const dba = s.decisionsByAction as Record<string, number>;
                const entries = Object.entries(dba)
                    .filter(([, v]) => v > 0)
                    .slice(0, 4)
                    .map(([k, v]) => `${decisionActionLabel(k)} ${v}`);
                if (entries.length > 0) parts.push(entries.join(', '));
            }
            return parts.join(' / ');
        }

        if (cronType === 'review') {
            const parts: string[] = [];
            if (typeof s.pending === 'number') parts.push(`대상 ${s.pending}`);
            if (typeof s.processed === 'number') parts.push(`처리 ${s.processed}`);
            return parts.join(', ');
        }

        if (isAnalysisCronType(cronType)) {
            if (isRecord(s.byStatus)) {
                const status = s.byStatus as Record<string, unknown>;
                const done = typeof status.done === 'number' ? status.done : 0;
                const cached = typeof status.cached === 'number' ? status.cached : 0;
                const skipped = typeof status.skipped === 'number' ? status.skipped : 0;
                const error = typeof status.error === 'number' ? status.error : 0;
                return `done ${done}, cached ${cached}, skipped ${skipped}, error ${error}`;
            }
            const saved =
                s.saved ?? s.analysisCount ?? s.savedCount ?? s.count ?? s.resultsCount ?? null;
            const processed = s.processed ?? s.total ?? s.symbolsProcessed ?? null;
            if (saved != null && processed != null) return `${saved}/${processed} 분석`;
            if (processed != null) return `${processed} 처리`;
            if (saved != null) return `${saved} 저장`;
        }

        if (cronType === 'reconcile') {
            const parts: string[] = [];
            const processed = s.processed ?? s.ordersChecked ?? null;
            if (processed != null) parts.push(`처리 ${processed}`);
            const alerts =
                (typeof s.consistencyAlerts === 'number' ? s.consistencyAlerts : 0) +
                (typeof s.holdingsMismatches === 'number' ? s.holdingsMismatches : 0);
            if (alerts > 0) parts.push(`⚠ 이상 ${alerts}`);
            return parts.join(', ');
        }

        // fallback: up to 3 numeric key:value pairs
        const numericPairs = Object.entries(s)
            .filter(([, v]) => typeof v === 'number')
            .slice(0, 3)
            .map(([k, v]) => `${k}:${v}`);
        return numericPairs.join(', ');
    } catch {
        return '';
    }
}

function summaryHasAlert(cronType: string, summary: unknown): boolean {
    try {
        if (!isRecord(summary)) return false;
        const s = summary;
        if (isAnalysisCronType(cronType) && isRecord(s.byStatus)) {
            return typeof s.byStatus.error === 'number' && s.byStatus.error > 0;
        }
        if (cronType === 'execute') {
            // 청산전용 자체가 경보는 아니다. 리스크 차단기(일일 손실/체결 한도)로 막힌 실행만
            // 빨간 요약으로 남긴다 — 진입 시간 창은 정상 운영 상태이고 기본 창 기준 매 거래일
            // 반복 발생하므로, 그것까지 경보 색으로 칠하면 진짜 한도 트립이 묻힌다.
            return (
                s.exitsForcedFull === true ||
                (s.exitOnly === true && !isWindowBlock(s.entriesBlockedBy))
            );
        }
        if (cronType !== 'reconcile') return false;
        const alerts =
            (typeof s.consistencyAlerts === 'number' ? s.consistencyAlerts : 0) +
            (typeof s.holdingsMismatches === 'number' ? s.holdingsMismatches : 0) +
            (typeof s.brokerPollFailures === 'number' ? s.brokerPollFailures : 0) +
            (typeof s.holdingsCheckFailed === 'number' ? s.holdingsCheckFailed : 0);
        return alerts > 0;
    } catch {
        return false;
    }
}

function analysisResults(summary: unknown) {
    if (!isRecord(summary) || !Array.isArray(summary.results)) return [];
    return summary.results.filter(isRecord).map((item) => ({
        symbol: typeof item.symbol === 'string' ? item.symbol : '-',
        status: typeof item.status === 'string' ? item.status : 'unknown',
        error: typeof item.error === 'string' ? item.error : undefined,
    }));
}

function AnalysisSummaryDetails({ summary }: { summary: unknown }) {
    const results = analysisResults(summary);
    if (results.length === 0) return null;

    return (
        <div className="border-line border-b px-4 py-2.5">
            <ul className="space-y-1.5">
                {results.map((result) => (
                    <li key={`${result.symbol}-${result.status}`} className="text-2xs">
                        <div className="flex flex-wrap items-center gap-2">
                            <span className="text-ink font-mono text-xs">{result.symbol}</span>
                            <span
                                className={`text-2xs rounded px-1.5 py-0.5 font-medium ${actionChipClass(result.status)}`}
                            >
                                {result.status}
                            </span>
                        </div>
                        {result.error && (
                            <p className="mt-0.5 line-clamp-2 text-neutral-500">{result.error}</p>
                        )}
                    </li>
                ))}
            </ul>
        </div>
    );
}

// ─── DecisionsList ────────────────────────────────────────────────────────────

function DecisionsList({ runId }: { runId: string }) {
    const { data, isLoading, error } = useQuery({
        queryKey: ['cron-decisions', runId] as const,
        queryFn: ({ queryKey: [, qRunId], signal }) => api.getCronDecisions(qRunId, signal),
        enabled: Boolean(runId),
    });

    if (isLoading) {
        return (
            <div className="px-4 py-3">
                <div className="flex items-center gap-2 text-xs text-neutral-500">
                    <span className="h-3 w-3 animate-spin rounded-full border border-neutral-600 border-t-neutral-300" />
                    <span>로딩 중...</span>
                </div>
            </div>
        );
    }

    if (error) {
        return (
            <div className="px-4 py-2">
                <p className="text-2xs text-red-400">의사결정 로드 실패</p>
            </div>
        );
    }

    const decisions = data?.decisions ?? [];

    if (decisions.length === 0) {
        return (
            <div className="px-4 py-2.5">
                <p className="text-2xs text-neutral-600">
                    의사결정 기록 없음 (분석 결과는 분석 탭 참조)
                </p>
            </div>
        );
    }

    return (
        <ul className="divide-line divide-y">
            {decisions.map((decision: CronDecision) => (
                <li key={decision.id} className="flex flex-col gap-1 px-4 py-2.5">
                    <div className="flex flex-wrap items-center gap-2">
                        {/* symbol */}
                        <span className="text-ink font-mono text-xs font-medium">
                            {decision.symbol ?? '-'}
                        </span>
                        {/* action chip */}
                        <span
                            className={`text-2xs rounded px-1.5 py-0.5 font-medium ${actionChipClass(decision.action)}`}
                        >
                            {decisionActionLabel(decision.action)}
                        </span>
                        {/* EXEC badge */}
                        {decision.executed ? (
                            <span className="text-2xs rounded bg-green-500/10 px-1.5 py-0.5 font-medium text-green-400">
                                EXEC
                            </span>
                        ) : (
                            <span className="text-2xs text-neutral-600">-</span>
                        )}
                        {/* score — suppressed for mr rows: the score column holds RSI(2)
                            as an unbounded numeric string, and the mr detail line below
                            already shows it formatted (C7). */}
                        {decision.score != null && !hasMrDetail(decision.detail) && (
                            <span className="text-2xs font-mono text-neutral-400">
                                {decision.score}
                            </span>
                        )}
                    </div>
                    {/* reason */}
                    {decision.reason && (
                        <p className="text-2xs line-clamp-2 leading-relaxed text-neutral-500">
                            {decision.reason}
                        </p>
                    )}
                    {(() => {
                        // 신 전략 결정은 detail.mr만 있다 — 구 컨플루언스 점수 분해는 렌더하지
                        // 않는다(과거 행에는 애초에 mr이 없으니 아래 분기로 자연히 넘어간다).
                        // rsi2가 없는 mr 행(재난 손절·국면 필터·강제청산 등)도 실제 모양이라
                        // 부분 필드만이라도 사람이 읽게 렌더한다 — raw JSON으로 떨어뜨리지 않는다(C7).
                        const mr = readMrDetail(decision.detail);
                        if (mr) {
                            const text = formatMrDetail(mr);
                            return text ? (
                                <span className="text-2xs font-mono leading-relaxed text-neutral-500">
                                    {text}
                                </span>
                            ) : null;
                        }
                        const indexDip = formatIndexDipDetail(decision.detail);
                        if (indexDip) {
                            return (
                                <span className="text-2xs font-mono leading-relaxed text-neutral-500">
                                    {indexDip}
                                </span>
                            );
                        }
                        // AI 리뷰(review cron) 결정 — detail이 { dropCause, fraction, confidence }
                        // 로 detail.mr 없이 바로 얹힌다. 이것도 없으면 raw JSON으로 떨어진다.
                        const review = readReviewDetail(decision.detail);
                        if (review) {
                            const text = formatReviewDetail(review);
                            return text ? (
                                <span className="text-2xs font-mono leading-relaxed text-neutral-500">
                                    {text}
                                </span>
                            ) : null;
                        }
                        const reasonOnly = readReasonOnlyDetail(decision.detail);
                        if (reasonOnly) {
                            return (
                                <span className="text-2xs font-mono leading-relaxed text-neutral-500">
                                    사유 {reasonOnly}
                                </span>
                            );
                        }
                        const components = readScoreComponents(decision.detail);
                        const gate = readGateDetail(decision.detail);
                        if (components || gate) {
                            return (
                                <>
                                    {components && (
                                        <span className="text-2xs font-mono leading-relaxed text-neutral-500">
                                            {/* 가중치 순 — 컨플루언스(12)가 가장 큰 축이다. */}
                                            {components.confluence !== null &&
                                                `컨플루언스 ${components.confluence}, `}
                                            기술 {components.technical}, 뉴스 {components.news},
                                            옵션 {components.options}, 펀더멘털{' '}
                                            {components.fundamental}
                                            {components.congress !== null &&
                                                `, 의회 ${components.congress}`}
                                        </span>
                                    )}
                                    {gate && (
                                        <div className="space-y-0.5">
                                            <span className="text-2xs font-mono leading-relaxed text-neutral-500">
                                                게이트 {gate.source}, fraction{' '}
                                                {gate.fraction.toFixed(2)}
                                                {gate.limitedBy && `, 한도 ${gate.limitedBy}`}
                                            </span>
                                            {gate.reason && (
                                                <p className="text-2xs line-clamp-2 leading-relaxed text-neutral-500">
                                                    {gate.reason}
                                                </p>
                                            )}
                                        </div>
                                    )}
                                </>
                            );
                        }
                        if (decision.detail != null) {
                            return (
                                <pre className="border-line bg-page text-2xs max-h-28 overflow-auto rounded border p-2 leading-relaxed text-neutral-500">
                                    {JSON.stringify(decision.detail, null, 2)}
                                </pre>
                            );
                        }
                        return null;
                    })()}
                </li>
            ))}
        </ul>
    );
}

// ─── RunRow ───────────────────────────────────────────────────────────────────

function RunRow({ run }: { run: CronRun }) {
    const [expanded, setExpanded] = useState(false);
    const summary = parseSummary(run.cronType, run.summary);
    const hasAlert = summaryHasAlert(run.cronType, run.summary);
    const visualState = runVisualState(run);

    return (
        <li
            className={`border-line rounded-lg border border-l-2 ${statusBorderClass(visualState)} bg-card`}
        >
            {/* Main row — toggle button */}
            <button
                type="button"
                onClick={() => setExpanded((v) => !v)}
                aria-expanded={expanded}
                className="hover:bg-fill flex min-h-[44px] w-full flex-col gap-1.5 px-4 py-3 text-left transition-colors"
            >
                <div className="flex flex-wrap items-center gap-2">
                    {/* status dot */}
                    <span
                        className={`inline-block h-2 w-2 flex-shrink-0 rounded-full ${statusDotClass(visualState)}`}
                        aria-hidden="true"
                    />
                    {/* time */}
                    <div className="flex flex-col">
                        <span className="text-ink font-mono text-xs">{timeAgo(run.startedAt)}</span>
                        <span className="text-2xs font-mono text-neutral-500">
                            {formatAbsTime(run.startedAt)}
                        </span>
                    </div>
                    {/* type chip */}
                    <span
                        className={`text-2xs rounded px-1.5 py-0.5 font-medium ${cronTypeChipClass(run.cronType)}`}
                    >
                        {cronTypeLabel(run.cronType)}
                    </span>
                    {/* outcome */}
                    <span
                        className={`text-2xs font-mono tracking-wide uppercase ${outcomeTextClass(visualState)}`}
                    >
                        {run.outcome ?? run.status}
                    </span>
                    {/* duration */}
                    <span className="ml-auto font-mono text-xs text-neutral-400">
                        {formatDuration(run.durationMs)}
                    </span>
                </div>
                {/* summary */}
                {summary && (
                    <p
                        className={`text-xs leading-relaxed ${hasAlert ? 'text-red-400' : 'text-neutral-400'}`}
                    >
                        {summary}
                    </p>
                )}
            </button>

            {/* Drill-down */}
            {expanded && (
                <div className="border-line border-t">
                    {isAnalysisCronType(run.cronType) && (
                        <AnalysisSummaryDetails summary={run.summary} />
                    )}
                    <DecisionsList runId={run.runId} />
                </div>
            )}
        </li>
    );
}

// ─── CronRunsPage ─────────────────────────────────────────────────────────────

export function CronRunsPage() {
    const [typeFilter, setTypeFilter] = useState<CronTypeFilter>('all');
    const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
    const [datePreset, setDatePreset] = useState<DatePreset>('7d');

    const { data, isLoading, error } = useQuery({
        queryKey: ['cron-runs', typeFilter, statusFilter, datePreset] as const,
        queryFn: ({ queryKey: [, qType, qStatus, qDatePreset], signal }) => {
            const { from, to } = getDateRange(qDatePreset);
            return api.getCronRuns(
                {
                    type: qType !== 'all' ? qType : undefined,
                    status: qStatus !== 'all' ? qStatus : undefined,
                    from,
                    to,
                },
                signal,
            );
        },
        refetchInterval: 30_000,
    });

    const runs = data?.runs ?? [];

    return (
        <div className="space-y-4">
            {/* Header */}
            <div className="flex items-center justify-between">
                <h1 className="text-lg font-semibold">크론 감사</h1>
                {!isLoading && !error && (
                    <span className="text-xs text-neutral-500">{runs.length}건</span>
                )}
            </div>

            {/* Filter bar */}
            <div className="space-y-2">
                {/* Cron type pills */}
                <div className="flex flex-wrap gap-1.5" role="group" aria-label="크론 유형 필터">
                    {(
                        [
                            ['all', '전체'],
                            ['execute', '실행'],
                            ['review', 'AI 리뷰'],
                            ['reconcile', '정합'],
                        ] as const
                    ).map(([value, label]) => (
                        <button
                            key={value}
                            type="button"
                            onClick={() => setTypeFilter(value)}
                            className={`min-h-[44px] rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                                typeFilter === value
                                    ? 'bg-fill-strong text-ink active:bg-fill-press'
                                    : 'active:bg-fill-strong text-neutral-400 hover:text-neutral-200'
                            }`}
                            aria-pressed={typeFilter === value}
                        >
                            {label}
                        </button>
                    ))}
                </div>

                {/* Status segment + date preset row */}
                <div className="flex flex-wrap items-center gap-3">
                    <div className="flex flex-wrap gap-1.5" role="group" aria-label="상태 필터">
                        {(
                            [
                                ['all', '전체'],
                                ['completed', '완료'],
                                ['skipped', '스킵'],
                                ['error', '에러'],
                                ['running', '실행중'],
                            ] as const
                        ).map(([value, label]) => (
                            <button
                                key={value}
                                type="button"
                                onClick={() => setStatusFilter(value)}
                                className={`min-h-[44px] rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                                    statusFilter === value
                                        ? 'bg-fill-strong text-ink active:bg-fill-press'
                                        : 'active:bg-fill-strong text-neutral-400 hover:text-neutral-200'
                                }`}
                                aria-pressed={statusFilter === value}
                            >
                                {label}
                            </button>
                        ))}
                    </div>

                    {/* divider */}
                    <span className="bg-fill-strong h-4 w-px" aria-hidden="true" />

                    {/* Date preset */}
                    <div className="flex gap-1.5" role="group" aria-label="기간 필터">
                        {(
                            [
                                ['today', '오늘'],
                                ['7d', '7일'],
                                ['30d', '30일'],
                            ] as const
                        ).map(([value, label]) => (
                            <button
                                key={value}
                                type="button"
                                onClick={() => setDatePreset(value)}
                                className={`min-h-[44px] rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                                    datePreset === value
                                        ? 'bg-fill-strong text-ink active:bg-fill-press'
                                        : 'active:bg-fill-strong text-neutral-400 hover:text-neutral-200'
                                }`}
                                aria-pressed={datePreset === value}
                            >
                                {label}
                            </button>
                        ))}
                    </div>
                </div>
            </div>

            {/* Content */}
            {isLoading ? (
                <LoadingSkeleton />
            ) : error ? (
                <ErrorMessage error={error as Error} />
            ) : runs.length === 0 ? (
                <EmptyState message="해당 조건의 크론 실행 기록이 없습니다" />
            ) : (
                <ul className="space-y-2">
                    {runs.map((run) => (
                        <RunRow key={run.id} run={run} />
                    ))}
                </ul>
            )}
        </div>
    );
}
