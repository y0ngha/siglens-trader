import crypto from 'node:crypto';
import {
    isEtRegularSessionOpen,
    isUsTradingDay,
    minutesUntilUsMarketClose,
} from '@y0ngha/siglens-core';
import { verifyCronSecret } from '../_lib/cron-auth.js';
import { getDb } from '../_lib/db.js';
import { readBotBudget } from '../_lib/bot-budget.js';
import { getAvailableCashUsd } from '../_lib/cash.js';
import { readDryRunCostBps, readMrParams } from '../_lib/mr-config.js';
import {
    getEnabledWatchlist,
    getConfigValue,
    getOpenPositions,
    getPendingOrders,
    getTodayTradeCount,
    getTodayInflightOrderCount,
    getTodayRealizedPnl,
    getNeedsReviewSymbols,
    expireOldPendingOrders,
    getPendingSubmittedOrders,
    getNotificationConfig,
    enqueueNotification,
    startCronRun,
    finishCronRun,
    finalizeStaleCronRuns,
    insertCronDecisions,
    hasDecisionPhaseSince,
    setPositionStopPrice,
    getSymbolsSoldSince,
    getLatestSizing,
    getFirstSoftRegimeActiveSince,
    getNoPriceStreak,
} from '../../lib/db/queries.js';
import type { CronDecisionInput, CronRunFinish } from '../../lib/db/queries.js';
import {
    DEFAULT_EXECUTE_INTERVAL_MIN,
    isExecuteTick,
    parseExecuteInterval,
} from '../../lib/strategy/execute-interval.js';
import {
    ATR_PERIOD,
    evaluateRuleExit,
    holdDays,
    isEntrySignal,
    isStopHit,
    needsRegime,
    rankSignals,
    readRegime,
    readSymbol,
    softRegimeCap,
    stopPriceFor,
    wilderAtr,
    type DailyBar,
    type RegimeReading,
    type SymbolReading,
} from '../../lib/strategy/mean-reversion.js';
import { MAX_QUOTE_DIVERGENCE, todayUnrealizedChange } from '../../lib/strategy/daily-loss.js';
import { planEntry } from '../../lib/strategy/trade-plan.js';
import {
    accountEquity,
    carriedSlots,
    deriveSizing,
    slotsFromPrices,
    type Sizing,
    type SlotsReading,
} from '../../lib/strategy/sizing.js';
import {
    etDateOf,
    etDayStart,
    etMinutesOfDay,
    fetchDailyBars,
} from '../../lib/analysis/daily-bars.js';
import { fetchLivePriceDetail } from '../../lib/data/live-price.js';
import { sleep } from '../../lib/sleep.js';
import type { LivePriceDetail } from '../../lib/data/live-price.js';
import { isUsMarketOpen } from '../../lib/trading/account.js';
import { makeEmailGate } from '../../lib/notification/gate.js';
import { createEmailDispatcher } from '../../lib/notification/dispatch.js';
import { readDigestHour } from '../_lib/digest-hour.js';
import { DECISION_WINDOW_MIN, tradingDaysSince } from '../_lib/session.js';
import { NO_SPLITS, settleSplits, withPriorClose } from '../_lib/stock-splits.js';
import { acquireLockDetailed, claimOnce, releaseLock } from '../../lib/lock.js';
import { safeNumber } from '../../lib/validation.js';
import { executeEntry, executeExit, type OrderOutcome, type TradingMode } from './_orders.js';
import { runIndexDipTrack } from './_index-dip.js';
import { brokerKey, perBroker } from '../_lib/brokers.js';
import { activeBroker, configuredBrokers } from '../../lib/broker-context.js';
import {
    INDEX_DIP_GROUPS,
    INDEX_DIP_HOLD_DAYS,
    INDEX_DIP_LOSS_BREAKER_EXEMPT,
    INDEX_DIP_SYMBOLS,
    decideIndexDip,
    indexGroupOf,
    type IndexDipGroup,
    type IndexDipReading,
} from '../../lib/strategy/index-dip.js';
import {
    allocationShares,
    budgetCash,
    cashBracket,
    indexSleeve,
    largestIndexSlotShare,
} from '../../lib/strategy/allocation.js';

/**
 * execute 크론 — 일봉 RSI(2) 눌림매수(docs/specs/2026-09-24-daily-mean-reversion-design.md).
 *
 * 한 틱은 두 단계다(§4.1):
 * - **위험 단계**(매 틱): 킬 스위치, 일일 거래·손실 한도, 재난 손절, 비어 있는 손절가 채우기.
 * - **판단 단계**(장 마감 20분 전 창의 첫 틱, 하루 1회): 규칙 청산(MA5 회복·보유 기간)과 진입.
 *
 * 주문 실행은 `_orders.ts`가 한다 — 여기서는 무엇을 얼마나 할지만 정한다.
 *
 * 두 번째 트랙(지수 저가 마감)도 판단 틱에서 주문을 낸다 — 묶음(1배·3배)별 주문이 켜져 있을 때만
 * (`idx_orders_1x`·`idx_orders_3x`). 그 묶음의 심볼은 지수 규칙이 사고팔고 RSI(2)는 건드리지 않는다.
 * 총자산은 세 묶음이 겹치지 않게 나눠 쓴다(`lib/strategy/allocation.ts`). 판단 틱 끝의 `_index-dip.ts`는
 * 주문과 무관한 가상 장부다.
 */

type ExecuteDecision = CronDecisionInput & { symbol?: string; score: number };

/** 한 실행이 새 작업을 시작할 수 있는 마지막 시점(시작 + 900초). 락 TTL 1800초 안에 끝나게 한다. */
const RUN_DEADLINE_MS = 900_000;
/** 한도 초과 중 가격 없는 포지션을 강제 청산하려면 시세가 이만큼의 execute 런에서 **연속으로** 비어야 한다(이번 런 포함). */
const NO_PRICE_FORCED_EXIT_RUNS = 3;
/** 시세 프리페치에서 실패한 심볼을 한 번 더 받기 전 기다리는 시간 — FMP 429는 순간 버스트라 몇 초면 풀린다. */
const QUOTE_RETRY_DELAY_MS = 5_000;
/** 크게 벗어난 시세를 다시 받았을 때 "같은 값"으로 볼 허용 폭. */
const QUOTE_CONFIRM_TOLERANCE = 0.02;
const LOCK_TTL_SEC = 1800;
const LOCK_KEY = 'cron:execute:lock';

/** 국면 필터의 기준 지수. 관심종목에 없어도 판단 틱마다 조회한다. */
const REGIME_SYMBOL = 'SPY';

/** 같은 ET 날짜에 같은 경보 메일을 한 번만 — 여러 날 보유하는 전략에서는 매 틱 메일이 몇 시간씩 쌓인다(§4.5). */
const DAILY_MAIL_TTL_SEC = 86_400;

/**
 * 지금이 판단 창 안인가 — 거래일이고 마감까지 0분 초과 `DECISION_WINDOW_MIN`분 이하.
 * `minutesUntilUsMarketClose`는 공휴일에만 0을 주고 주말에는 평일 마감 시각을 기준으로 센다 —
 * 그래서 거래일 여부를 따로 본다.
 */
export function isInDecisionWindow(now: Date): boolean {
    if (!isUsTradingDay(now)) return false;
    const left = minutesUntilUsMarketClose(now, etMinutesOfDay(now));
    return left > 0 && left <= DECISION_WINDOW_MIN;
}

const TRADING_MODES = new Set<TradingMode>(['dry_run', 'semi_auto', 'auto']);

type Position = Awaited<ReturnType<typeof getOpenPositions>>[number];

/** 판단 감사 블록(§7). 어떤 수치로 그렇게 판단했는지가 행 하나로 재현돼야 한다. */
function mrDetail(
    reading: SymbolReading | null,
    regime: RegimeReading | null,
    extra: Record<string, unknown> = {},
) {
    return {
        mr: {
            price: reading?.price ?? null,
            rsi2: reading?.rsi2 ?? null,
            sma200: reading?.sma200 ?? null,
            sma5: reading?.sma5 ?? null,
            atr14: reading?.atrPrev ?? null,
            spyPrice: regime?.price ?? null,
            spySma200: regime?.sma200 ?? null,
            spySma50: regime?.sma50 ?? null,
            ...extra,
        },
    };
}

async function handler(req: Request): Promise<Response> {
    if (!verifyCronSecret(req)) {
        return new Response('Unauthorized', { status: 401 });
    }

    const startedAt = new Date();
    const startedMs = startedAt.getTime();
    const cronRunId = `exec-${crypto.randomUUID()}`;
    const runDeadlineMs = startedMs + RUN_DEADLINE_MS;
    const db = getDb();
    const safe = (p: Promise<unknown>) => p.catch((e) => console.error('[cron-audit]', e));
    const elapsed = () => ({ durationMs: Date.now() - startedMs, finishedAt: new Date() });
    const todayEt = etDateOf(startedAt);

    // 실행 간격 게이트. 감사 행보다 **앞** — 건너뛴 틱까지 cron_runs에 남기면 잡음이 된다.
    // 설정 조회 실패는 기본값으로 진행한다. `?force=1`은 수동 트리거용 우회.
    const executeInterval = await getConfigValue<unknown>(db, 'execute_interval_min')
        .then(parseExecuteInterval)
        .catch(() => DEFAULT_EXECUTE_INTERVAL_MIN);
    const forceRun = new URL(req.url).searchParams.get('force') === '1';
    if (!forceRun && !isExecuteTick(startedAt, executeInterval)) {
        return Response.json({ skipped: true, reason: 'off_interval', executeInterval });
    }

    // 판단 틱인가 — 창 안이고 오늘 판단을 아직 끝내지 않았다. 조회 실패는 "아직 안 함"으로 본다:
    // 판단을 두 번 해도 열린 포지션·in-flight 매수 가드가 중복 주문을 막지만(§4.2), 판단을
    // 건너뛰면 그날이 통째로 사라진다.
    const decisionWindow = isInDecisionWindow(startedAt);
    const decisionTick =
        decisionWindow &&
        !(await hasDecisionPhaseSince(db, etDayStart(startedAt)).catch(() => false));

    // 판단 틱이 아니고 보유도 없으면 할 일이 없다 — 감사 행 없이 돌아간다(§4.1, 하루 50여 행의 잡음).
    // 조회가 실패하면 판단할 수 없으므로 정상 경로로 들어가 오류를 기록하게 한다.
    if (!decisionTick && !forceRun) {
        const held = await getOpenPositions(db).catch(() => null);
        if (held !== null && held.length === 0) {
            return Response.json({ skipped: true, reason: 'idle' });
        }
    }

    await safe(finalizeStaleCronRuns(db, startedAt));
    await safe(startCronRun(db, { runId: cronRunId, cronType: 'execute', startedAt }));

    let finishState: CronRunFinish | null = null;
    const decisions: ExecuteDecision[] = [];
    // 가상 트랙의 행은 따로 둔다 — `decisions`에 섞으면 요약·재시도 판정이 실제 판단과 구분되지 않는다.
    let indexDipRows: CronDecisionInput[] = [];

    try {
        if (!isEtRegularSessionOpen(new Date())) {
            finishState = { status: 'skipped', outcome: 'market_closed', ...elapsed() };
            return Response.json({ skipped: true, reason: 'market_closed' });
        }

        // 락 TTL은 한 실행의 최대 시간보다 커야 한다 — 만료되면 다음 틱이 락을 잡아 두 실행이 각자의
        // 노출·현금 스냅샷으로 같은 종목에 주문을 낸다. 실행 자체도 `RUN_DEADLINE_MS`에서 멈춘다.
        // 락은 계좌별이다 — 두 계좌의 런은 서로의 장부를 건드리지 않는다.
        const lockKey = brokerKey(LOCK_KEY);
        const lock = await acquireLockDetailed(lockKey, LOCK_TTL_SEC);
        const lockToken = lock.token;
        if (!lockToken) {
            // Redis 장애는 경합이 아니다 — `skipped`로 남기면 침묵 감시가 경보를 내지 않는다.
            finishState =
                lock.reason === 'unavailable'
                    ? {
                          status: 'error',
                          outcome: 'locked',
                          error: 'lock backend unavailable',
                          ...elapsed(),
                      }
                    : { status: 'skipped', outcome: 'locked', ...elapsed() };
            return Response.json({ skipped: true, reason: 'another_execution_in_progress' });
        }

        try {
            const emailNotif = (await getNotificationConfig(db)).find((n) => n.channel === 'email');
            const dispatcher = createEmailDispatcher({
                gate: makeEmailGate(emailNotif),
                to: emailNotif?.target,
                enqueue: (row) => enqueueNotification(db, row),
                digestHour: await readDigestHour(db),
            });
            const notifyError = (subject: string, body: string) =>
                dispatcher.notifyError(subject, body).catch((e) => console.error('[email]', e));
            /** 같은 날 같은 경보는 한 번만. */
            const notifyOncePerDay = async (key: string, subject: string, body: string) => {
                if (await claimOnce(brokerKey(`mail:${key}:${todayEt}`), DAILY_MAIL_TTL_SEC)) {
                    await notifyError(subject, body);
                }
            };

            // 킬 스위치 — 운영자의 "아무것도 건드리지 마라". 청산까지 멈추는 유일한 차단기다.
            const tradingEnabled = (await getConfigValue<boolean>(db, 'trading_enabled')) ?? true;
            if (!tradingEnabled) {
                finishState = { status: 'skipped', outcome: 'trading_disabled', ...elapsed() };
                return Response.json({ skipped: true, reason: 'trading_disabled' });
            }

            await expireOldPendingOrders(db);

            const rawMode = (await getConfigValue<string>(db, 'trading_mode')) ?? 'dry_run';
            // 모르는 모드는 dry_run으로 — 손상된 행 때문에 실주문이 나가는 쪽보다 안전하다.
            const tradingMode: TradingMode = TRADING_MODES.has(rawMode as TradingMode)
                ? (rawMode as TradingMode)
                : 'dry_run';
            const exitPolicyNote =
                tradingMode === 'auto'
                    ? '보유 포지션의 청산 신호는 계속 처리되어 전량 시장가로 청산됩니다 (킬 스위치를 켜면 청산도 즉시 중단됩니다).'
                    : tradingMode === 'semi_auto'
                      ? '보유 포지션의 청산은 자동 실행되지 않고 승인 대기열에만 등록됩니다. 대시보드에서 승인해야 체결됩니다.'
                      : '※ dry_run 시뮬레이션: 위 손익은 모의 포지션 기준이며, 청산도 시뮬레이션으로만 기록됩니다 (실제 주문 없음). 실계좌 사고가 아닙니다.';

            const params = await readMrParams(db);
            const dryRunCostBps = await readDryRunCostBps(db);

            // in-flight 주문을 열린 포지션보다 먼저 읽는다(A7) — 둘 사이에 reconcile 지연 체결
            // 복구가 끼어들면(주문을 지우고 포지션을 만듦) 순서가 반대였을 때 그 심볼이 이번
            // 런의 두 스냅샷 어디에도 없어 물타기 가드가 통째로 비어 버린다.
            const pendingSubmittedOrders = await getPendingSubmittedOrders(db);
            // 승인 대기도 같다. 시세를 받는 동안 승인되면 대기 목록에도 아래 포지션에도 없어, 묶인 돈이 모자라게 세어진다.
            const approvals = await getPendingOrders(db);
            let openPositions = await getOpenPositions(db);
            const watchlistItems = decisionTick ? await getEnabledWatchlist(db) : [];
            // 지수 트랙이 주문을 내는 묶음. 그 묶음의 심볼은 지수 규칙의 것이다 — RSI(2)의 진입·청산·손절이 보지 않는다.
            const idxTrackOn = (await getConfigValue<unknown>(db, 'idx_track_enabled')) !== false;
            const idxLive: Record<IndexDipGroup, boolean> = {
                '1x': idxTrackOn && (await getConfigValue<unknown>(db, 'idx_orders_1x')) !== false,
                '3x': idxTrackOn && (await getConfigValue<unknown>(db, 'idx_orders_3x')) !== false,
            };
            const idxGroup = (sym: string): IndexDipGroup | null => {
                const group = indexGroupOf(sym);
                return group && idxLive[group] ? group : null;
            };
            const allocation = allocationShares({
                etfPct: await getConfigValue<unknown>(db, 'alloc_etf_pct'),
                levPct: await getConfigValue<unknown>(db, 'alloc_lev_pct'),
                live: idxLive,
            });
            const stockItems = watchlistItems.filter((w) => !idxGroup(w.symbol));
            const idxSymbols = decisionTick ? INDEX_DIP_SYMBOLS.filter((sym) => idxGroup(sym)) : [];

            // --- 시세 프리페치. 판단 틱이면 관심종목과 국면 지수까지 ---
            const quotes = new Map<
                string,
                { price: number | null; previousClose: number | null; at?: number }
            >();
            const priceFailures = new Map<string, LivePriceDetail>();
            const symbols = new Set<string>();
            for (const p of openPositions) symbols.add(p.symbol);
            for (const o of pendingSubmittedOrders) symbols.add(o.symbol);
            if (decisionTick) {
                for (const w of watchlistItems) symbols.add(w.symbol);
                for (const sym of idxSymbols) symbols.add(sym);
                symbols.add(REGIME_SYMBOL);
            }
            // 마감으로 실행이 잘린 흔적. 시세 프리페치가 여기서 끊기면 판단 단계가 국면·후보
            // 시세 없이 도는 것과 같으므로, 판단 단계의 다른 마감 감지와 같은 플래그로 합친다(A3).
            let deadlineHit = false;
            let closeCutoffHit = false;
            for (const sym of symbols) {
                if (Date.now() > runDeadlineMs) {
                    deadlineHit = true;
                    console.warn('[execute] 시세 프리페치가 실행 마감으로 잘렸다');
                    break;
                }
                const detail = await fetchLivePriceDetail(sym).catch(
                    (err): LivePriceDetail => ({
                        source: 'fmp_quote',
                        price: null,
                        reason: 'request_failed',
                        error: err instanceof Error ? err.message : String(err),
                    }),
                );
                quotes.set(sym, {
                    price: detail.price && detail.price > 0 ? detail.price : null,
                    previousClose: detail.previousClose ?? null,
                    at: detail.at,
                });
                if (!(detail.price && detail.price > 0)) priceFailures.set(sym, detail);
            }
            // 실패한 심볼은 잠시 뒤 한 번 더 받는다. fmpGet의 429 재시도(~2초)로는 분 단위 한도가
            // 안 풀린 적이 있다(2026-10-16) — 가격 공백은 손절 판정 누락·강제 청산으로 이어진다.
            if (priceFailures.size > 0 && !deadlineHit) {
                await sleep(QUOTE_RETRY_DELAY_MS);
                for (const sym of [...priceFailures.keys()]) {
                    if (Date.now() > runDeadlineMs) {
                        deadlineHit = true;
                        break;
                    }
                    const detail = await fetchLivePriceDetail(sym).catch(
                        (err): LivePriceDetail => ({
                            source: 'fmp_quote',
                            price: null,
                            reason: 'request_failed',
                            error: err instanceof Error ? err.message : String(err),
                        }),
                    );
                    if (detail.price && detail.price > 0) {
                        quotes.set(sym, {
                            price: detail.price,
                            previousClose: detail.previousClose ?? null,
                            at: detail.at,
                        });
                        priceFailures.delete(sym);
                    } else {
                        priceFailures.set(sym, detail);
                    }
                }
            }
            // 판단 틱의 시세는 오늘 종가 자리에 들어가 매수·SMA5 청산을 정한다. 전일 종가에서 25% 넘게
            // 벗어난 값은 한 번 더 받아, 두 값이 서로 맞을 때만 쓴다(진짜 급등락은 두 번 다 같다).
            // 안 맞으면 그 심볼은 시세 없음으로 둔다 — 보유면 `mr_data_error`로 다음 틱이 다시 보고,
            // 감시 종목이면 이번 틱에 사지 않는다. 위험 틱의 손절은 따로 재조회로 확인한다.
            if (decisionTick) {
                for (const [sym, qv] of quotes) {
                    if (
                        qv.price === null ||
                        qv.previousClose === null ||
                        Math.abs(qv.price / qv.previousClose - 1) <= MAX_QUOTE_DIVERGENCE
                    ) {
                        continue;
                    }
                    if (Date.now() > runDeadlineMs) {
                        deadlineHit = true;
                        break;
                    }
                    const again = await fetchLivePriceDetail(sym).catch(
                        (): LivePriceDetail => ({ source: 'fmp_quote', price: null }),
                    );
                    if (
                        again.price != null &&
                        again.price > 0 &&
                        Math.abs(again.price / qv.price - 1) <= QUOTE_CONFIRM_TOLERANCE
                    ) {
                        continue;
                    }
                    quotes.set(sym, { price: null, previousClose: qv.previousClose });
                    priceFailures.set(sym, {
                        source: 'fmp_quote',
                        price: null,
                        reason: 'unconfirmed_divergence',
                        error: `quote ${qv.price} vs prev close ${qv.previousClose}, re-fetch ${again.price ?? 'failed'}`,
                    });
                }
            }
            // 주식 분할 — 이 시세로 포지션을 판단하기 전에 장부를 새 기준으로 맞춘다. 10:1 분할로 가격이 1/10이 됐다고 재난
            // 손절이 나가면 안 된다. 살피지 못했다고 청산을 멈추지는 않는다(원칙 7).
            const splits = await settleSplits(db, quotes, new Date()).catch((err) => {
                console.error('[execute] 분할 확인 실패', err);
                return NO_SPLITS;
            });
            for (const [sym, prior] of splits.priorClose) {
                quotes.set(sym, withPriorClose(quotes.get(sym)!, prior));
            }
            // 가리지 못한 종목의 가격은 이번 틱에 쓰지 않는다. 다음 틱이 다시 본다.
            for (const sym of splits.hold) quotes.set(sym, { price: null, previousClose: null });
            // 다른 계좌의 런이나 예약 감시가 먼저 반영했을 수도 있으니 늘 다시 읽는다. 앞에서 읽은 것만 본다: 그사이 새로 생긴
            // 포지션은 시세가 없다. 병합으로 1주가 되지 않은 포지션은 닫혔으니 빠진다.
            const current = new Map((await getOpenPositions(db)).map((p) => [p.id, p]));
            openPositions = openPositions.flatMap((p) => current.get(p.id) ?? []);
            const priceOf = (sym: string) => quotes.get(sym)?.price ?? 0;

            // 노출 한도의 단위는 **투입 원가**다 — 평가액이면 가격이 내릴수록 예산이 커진다.
            const costBasisOf = (p: { avgPrice: unknown; quantity: number }) =>
                safeNumber(Number(p.avgPrice), 0) * p.quantity;
            // 묶음별로 따로 센다 — 개별종목 한도(`sizing.maxTotalExposure`)에 지수 ETF가 섞이지 않게.
            let currentExposure = 0;
            const idxExposure: Record<IndexDipGroup, number> = { '1x': 0, '3x': 0 };
            const addExposure = (sym: string, delta: number) => {
                const group = idxGroup(sym);
                if (group) idxExposure[group] = Math.max(0, idxExposure[group] + delta);
                else currentExposure = Math.max(0, currentExposure + delta);
            };
            for (const p of openPositions) addExposure(p.symbol, costBasisOf(p));
            // in-flight 매수(`error` 포함 — 브로커가 갖고 있을 수 있다)와 semi_auto 승인 대기 매수도 노출이다.
            let pendingBuyExposure = 0;
            const pendingBuyExposureMissingPrice: string[] = [];
            for (const order of pendingSubmittedOrders) {
                if (order.side !== 'buy') continue;
                const px = priceOf(order.symbol);
                if (px > 0) {
                    pendingBuyExposure += px * order.quantity;
                    addExposure(order.symbol, px * order.quantity);
                } else pendingBuyExposureMissingPrice.push(order.symbol);
            }
            for (const pending of approvals) {
                if (pending.side !== 'buy' || pending.status !== 'pending') continue;
                const limit = safeNumber(Number(pending.priceLimit), 0);
                const px = limit > 0 ? limit : priceOf(pending.symbol);
                if (px > 0) {
                    pendingBuyExposure += px * pending.quantity;
                    addExposure(pending.symbol, px * pending.quantity);
                } else pendingBuyExposureMissingPrice.push(pending.symbol);
            }

            // --- 사이징 — 칸 수와 금액 한도를 총자산에서 도출한다(docs/specs/2026-10-05-equity-scaled-sizing-design.md).
            // 차단기 **앞**에서 한다: 일일 손실 한도가 총자산과 칸 수에서 나온다.
            // 세 모드 모두 "지금 쓸 수 있는 돈"(auto·semi_auto = 브로커 잔고, dry_run = 예치금 + 원장).
            // 계좌에 봇 예산이 있으면 그 계좌에 예산에서 남은 만큼만 있는 것으로 본다(`budgetCash`). 예산이나 나가 있는 매수의 금액을
            // 모르면 현금도 모르는 것으로 둔다.
            const accountCash = await getAvailableCashUsd(db, tradingMode);
            const invested = openPositions.reduce((sum, p) => sum + costBasisOf(p), 0);
            const botBudget = await readBotBudget(db, tradingMode).catch((err) => {
                console.error('[execute] 봇 예산 조회 실패: 이번 틱은 사지 않는다', err);
                return undefined;
            });
            /** 예산 0은 이 계좌의 신규 진입을 끈 것이다. */
            const entriesOff = botBudget?.usd === 0;
            const cashAfter = (committed: number): number | null =>
                botBudget === undefined
                    ? null
                    : budgetCash(
                          accountCash,
                          botBudget,
                          pendingBuyExposureMissingPrice.length > 0 ? null : committed,
                      );
            let remainingBuyingPower: number | null = cashAfter(invested + pendingBuyExposure);
            // 총자산 = 현금 + 보유 평가액(실시간 가격). 런 시작 시점에 한 번 고정한다 — 이번
            // 런의 청산 대금·매수 지출로 칸 크기가 흔들리지 않게. 보유 종목 시세가 하나라도 비면 이번
            // 틱의 총자산은 **모르는 것**으로 둔다: 평단으로 채우면 눌린 포지션만큼 부풀어 손실 한도·칸이
            // 커진다(2026-10-16 $4,079 → $4,300). 손실 한도는 마지막 기록으로 재고, 진입은 하지 않는다 —
            // 판단 틱이면 그 포지션의 `mr_data_error`로 'done'이 남지 않아 창의 다음 틱이 다시 본다.
            // 현금 구간(옵션, 기본 ON) — 런 시작 현금이 작으면 그 현금을 작은 계좌로 보고 지수 묶음 하나에만 쓴다
            // (`cashBracket`). 판단 틱의 진입 예산만 바꾼다 — 청산·손실 한도·칸 수 기록은 설정 배분 그대로다(원칙 7).
            const runStartCash = remainingBuyingPower;
            const bracket =
                decisionTick && (await getConfigValue<unknown>(db, 'alloc_cash_bracket')) !== false
                    ? cashBracket(runStartCash, idxLive)
                    : null;
            const heldPriceMissing = openPositions.some((p) => priceOf(p.symbol) <= 0);
            const equityWith = (cash: number | null) =>
                heldPriceMissing
                    ? null
                    : accountEquity(
                          cash,
                          openPositions.map((p) => ({
                              quantity: p.quantity,
                              avgPrice: safeNumber(Number(p.avgPrice), 0),
                              price: priceOf(p.symbol),
                          })),
                      );
            // 예산에서 나가 있는 매수를 빼지 않는다 — 그 돈도 봇의 것이다. 빼면 판단을 다시 하는 틱마다 칸과 한도가 줄어든다.
            const equity = equityWith(cashAfter(invested));
            // 칸 수의 출처: 판단 틱이고 총자산을 알면 감시 종목 시세로 새로 계산한다. 아니면 마지막 판단
            // 기록을 이어 쓴다(§4) — 위험 틱은 감시 종목 시세를 받지 않는다. 총자산을 모르는 판단 틱도
            // 이어 쓴다: 0으로 계산하면 K=1이 나와 손실 한도가 8배 느슨해진다.
            const lastPriced = await getLatestSizing(db, { pricedOnly: true }).catch((err) => {
                console.error('[execute] 지난 사이징 기록 조회 실패: 칸 수 기본값', err);
                return null;
            });
            const idxSlotShare = largestIndexSlotShare(allocation);
            // 총자산을 모르면(브로커 잔고 조회 실패) 손실 한도는 마지막 판단 기록의 총자산으로 잰다.
            // 그것도 없으면 손실 검사를 건너뛴다 — 그 상태의 판단 틱은 진입 자체를 하지 않는다(§5).
            const sizeBy = (
                total: number | null,
                last: { equity: number | null; slots: number } | null,
            ) => {
                const reading: SlotsReading =
                    decisionTick && total !== null
                        ? slotsFromPrices(
                              total * allocation.stock,
                              stockItems.map((w) => quotes.get(w.symbol)?.price ?? null),
                              stockItems.length,
                              last?.slots ?? null,
                          )
                        : carriedSlots(last?.slots ?? null);
                const derive = (value: number): Sizing =>
                    deriveSizing(value, reading, allocation.stock, idxSlotShare);
                const known = total === null ? null : derive(total);
                return {
                    reading,
                    sizing: known,
                    lossLimit:
                        known?.dailyLossLimit ??
                        (last?.equity != null ? derive(last.equity).dailyLossLimit : null),
                };
            };
            // 예산이 정하는 것은 진입뿐이다. 강제 청산의 문턱은 예산이 없을 때의 총자산으로 잰다 — 예산으로 작아진 한도로 재면 없던
            // 매도가 생긴다(원칙 7).
            const lastOwn = lastPriced?.sizing ?? null;
            const lastAccount = lastOwn?.account ?? lastOwn;
            const {
                reading: slotsReading,
                sizing,
                lossLimit,
            } = sizeBy(equity, botBudget === null ? lastAccount : lastOwn);
            const account =
                botBudget === null ? null : sizeBy(equityWith(accountCash), lastAccount);
            // 예산이 0이면 막을 진입이 없다. 재면 "진입을 막고 있다"는 틀린 메일만 간다.
            const maxDailyLoss: number | null = entriesOff ? null : lossLimit;

            // --- 차단기. 새 리스크만 막고 리스크 축소(청산)는 막지 않는다(원칙 7) ---
            let entryBlock: {
                outcome: 'daily_trade_limit' | 'daily_loss_limit' | 'market_status_unavailable';
            } | null = null;

            const maxTradesPerDay = (await getConfigValue<number>(db, 'max_trades_per_day')) ?? 20;
            const [todayTradeCount, todayInflightCount] = await Promise.all([
                getTodayTradeCount(db),
                getTodayInflightOrderCount(db),
            ]);
            const tradeLimitHit = todayTradeCount + todayInflightCount >= maxTradesPerDay;
            if (tradeLimitHit) entryBlock = { outcome: 'daily_trade_limit' };

            const todayPnl = await getTodayRealizedPnl(db, tradingMode);
            // 미실현 항은 **오늘 변동분**이다(§4.5) — 누적이면 눌린 포지션 하나가 며칠씩 진입을 막는다.
            const change =
                openPositions.length === 0
                    ? null
                    : todayUnrealizedChange(
                          openPositions.map((p) => ({
                              symbol: p.symbol,
                              quantity: p.quantity,
                              avgPrice: safeNumber(Number(p.avgPrice), 0),
                              openedDate: etDateOf(p.openedAt),
                          })),
                          quotes,
                          todayEt,
                      );
            const exceeds = (limit: number | null) =>
                limit !== null &&
                (todayPnl < -limit || (change !== null && todayPnl + change.total < -limit));
            const forcedExitLimit = account ? account.lossLimit : maxDailyLoss;
            const forceFullExit = exceeds(forcedExitLimit);
            let unrealizedToday = 0;
            const lossLimitText = maxDailyLoss === null ? '' : maxDailyLoss.toFixed(2);
            // 차단은 틱마다 다시 재는 그 틱의 판정이고 메일은 하루 1통이다 — "오늘 내내 금지"로 읽히지 않게.
            const lossRecheckNote =
                '한도는 execute 틱마다 다시 계산합니다. 마감 20분 전 판단 틱에서 한도 안으로 돌아와 있으면 그날 진입은 정상적으로 이뤄집니다(이 메일은 하루 한 번만 보냅니다).' +
                (INDEX_DIP_LOSS_BREAKER_EXEMPT.some((g) => idxLive[g])
                    ? '\n1배 지수 ETF 묶음의 진입은 이 한도로 막지 않습니다.'
                    : '');
            if (maxDailyLoss !== null && todayPnl < -maxDailyLoss) {
                await notifyOncePerDay(
                    'daily-loss',
                    '일일 손실 한도 초과',
                    `오늘 실현 손실($${Math.abs(todayPnl).toFixed(2)})이 한도($${lossLimitText})를 넘어 지금은 신규 진입을 막고 있습니다.\n${lossRecheckNote}\n${exitPolicyNote}`,
                );
                entryBlock = { outcome: 'daily_loss_limit' };
            } else if (change !== null) {
                unrealizedToday = change.total;
                if (change.divergent.length > 0) {
                    await notifyOncePerDay(
                        'quote-divergence',
                        `시세 이상 (${change.divergent.length}건, ${tradingMode})`,
                        `실시간 호가가 기준가(전일 종가 또는 오늘 진입가)에서 25% 넘게 벗어나 일일 손실 계산에서 변동 0으로 두었습니다. 시세 피드 확인이 필요합니다.\n\n${change.divergent.join(', ')}`,
                    );
                }
                const total = todayPnl + unrealizedToday;
                if (maxDailyLoss !== null && total < -maxDailyLoss) {
                    await notifyOncePerDay(
                        'daily-loss',
                        '일일 손실 한도 초과 (미실현 포함)',
                        `오늘 실현 손실($${Math.abs(todayPnl).toFixed(2)}) + 오늘 미실현 변동($${Math.abs(unrealizedToday).toFixed(2)}) = 총 $${Math.abs(total).toFixed(2)}이 한도($${lossLimitText})를 넘어 지금은 신규 진입을 막고 있습니다.\n${lossRecheckNote}\n${exitPolicyNote}`,
                    );
                    entryBlock = { outcome: 'daily_loss_limit' };
                }
            }

            // 예산이 0이면 막을 진입이 없어 위의 메일이 가지 않는다. 계좌의 한도를 넘은 것은 그래도 알린다.
            if (forceFullExit && entryBlock?.outcome !== 'daily_loss_limit') {
                const loss = Math.abs(Math.min(todayPnl, todayPnl + unrealizedToday));
                await notifyOncePerDay(
                    'daily-loss',
                    '일일 손실 한도 초과',
                    `오늘 봇의 손실($${loss.toFixed(2)})이 계좌의 한도($${(forcedExitLimit ?? 0).toFixed(2)})를 넘었습니다.\n${exitPolicyNote}`,
                );
            }

            // 보유도 없고 판단 틱도 아니면 차단기는 그냥 건너뜀이다.
            if (entryBlock && openPositions.length === 0 && !decisionTick) {
                finishState = { status: 'skipped', outcome: entryBlock.outcome, ...elapsed() };
                return Response.json({ skipped: true, reason: `${entryBlock.outcome}_reached` });
            }

            // 예정 외 휴장(국가 애도의 날 등)은 규칙으로 알 수 없으니 실주문 경로만 브로커에게 직접 묻는다.
            // 조회가 실패하면 **진입만** 막고 청산(재난 손절·규칙 청산)은 돈다(원칙 7) — 종전엔 틱 전체를
            // 건너뛰어 손절까지 멈췄다. 정말 휴장이면 매도 주문은 브로커가 거부할 뿐이다. 판단 단계는
            // 'done'을 남기지 않아 창의 다음 틱이 진입을 다시 본다.
            let marketStatusUnknown = false;
            if (tradingMode !== 'dry_run') {
                let marketOpen: boolean;
                try {
                    marketOpen = await isUsMarketOpen(todayEt);
                } catch (err) {
                    const message = err instanceof Error ? err.message : String(err);
                    await notifyOncePerDay(
                        'market-status',
                        '미국장 상태 조회 실패',
                        `브로커 시장 캘린더 조회에 실패했습니다. 이 틱은 신규 진입을 막고 청산(손절 포함)만 처리합니다.\n오류: ${message}`,
                    );
                    marketStatusUnknown = true;
                    marketOpen = true;
                    entryBlock ??= { outcome: 'market_status_unavailable' };
                }
                if (!marketOpen) {
                    finishState = { status: 'skipped', outcome: 'us_market_holiday', ...elapsed() };
                    return Response.json({ skipped: true, reason: 'us-market-holiday' });
                }
            }

            // 장부와 브로커가 어긋난 채 사람 손을 기다리는 심볼 — 신규 진입만 막는다. 조회 실패는 삼킨다.
            const needsReviewSymbols = new Set(
                await getNeedsReviewSymbols(db, new Date(startedMs - 86_400_000)).catch((err) => {
                    console.error('[execute] needs_review 조회 실패: 진입 가드 미적용', err);
                    return [] as string[];
                }),
            );

            const orderCtx = { db, tradingMode, cronRunId, dispatcher, notifyError, dryRunCostBps };
            const killSwitchOff = async () =>
                !((await getConfigValue<boolean>(db, 'trading_enabled')) ?? true);
            /** 청산 공통 경로 — 결과를 결정 행으로 남긴다. */
            const exitPosition = async (
                position: Position,
                action: string,
                reason: string,
                isStopLoss: boolean,
                detail: Record<string, unknown>,
            ): Promise<OrderOutcome> => {
                const outcome = await executeExit(orderCtx, {
                    position,
                    quantity: position.quantity,
                    price: priceOf(position.symbol),
                    reason,
                    isStopLoss,
                });
                addExposure(position.symbol, outcome.exposureDelta);
                // 소프트 국면 캡의 칸은 매도가 실제로 나갔을 때만 비운다 — 거절·수동확인·승인 대기 매도는
                // 포지션이 그대로 남는다.
                if (
                    outcome.executed ||
                    outcome.action === 'order_submitted' ||
                    outcome.action === 'order_partial'
                ) {
                    slotFreedSymbols.add(position.symbol);
                }
                decisions.push({
                    symbol: position.symbol,
                    action: outcome.action ?? action,
                    score: 0,
                    executed: outcome.executed,
                    reason,
                    detail: { ...detail, ...(outcome.order ? { order: outcome.order } : {}) },
                });
                return outcome;
            };

            /**
             * 진입 하나를 내고 그 돈을 현금과 노출에서 뺀다. 던지면 나갔는지 모르는 것이라 나간 것으로 보고 뺀다: 안 빼면 다음 신호가
             * 같은 돈을 또 쓴다. 계좌에 예산 밖의 달러가 있으면 증권사도 막아 주지 않는다.
             */
            const enter = async (
                entry: Omit<Parameters<typeof executeEntry>[1], 'remainingBuyingPower'>,
            ): Promise<OrderOutcome> => {
                const spend = (exposure: number, cash: number) => {
                    addExposure(entry.symbol, exposure);
                    if (remainingBuyingPower !== null) {
                        remainingBuyingPower = Math.max(0, remainingBuyingPower - cash);
                    }
                };
                try {
                    const outcome = await executeEntry(orderCtx, {
                        ...entry,
                        remainingBuyingPower,
                    });
                    spend(outcome.exposureDelta, outcome.cashDebit);
                    return outcome;
                } catch (err) {
                    spend(entry.price * entry.quantity, entry.price * entry.quantity);
                    throw err;
                }
            };

            // 이 실행에서 청산(또는 청산 주문)한 종목 — 같은 틱에 다시 사지 않는다(백테스트도 청산 다음 날부터).
            const exitedSymbols = new Set<string>();
            /** 청산이 실제로 나가 소프트 국면 캡의 칸을 비운 종목(`exitedSymbols`의 부분집합). */
            const slotFreedSymbols = new Set<string>();
            let stopBackfilled = 0;

            // =====================================================================
            // 위험 단계 — 매 틱
            // =====================================================================
            for (const position of openPositions) {
                if (Date.now() > runDeadlineMs) {
                    deadlineHit = true;
                    decisions.push({ symbol: position.symbol, action: 'run_deadline', score: 0 });
                    continue;
                }
                try {
                    // 이미 나간 매도 주문(또는 semi_auto 승인 대기)이 있으면 또 내지 않는다.
                    const hasPendingSell = pendingSubmittedOrders.some(
                        (o) =>
                            o.symbol === position.symbol &&
                            o.side === 'sell' &&
                            ['submitted', 'pending', 'partial'].includes(o.status),
                    );
                    const hasPendingApprovalSell =
                        tradingMode === 'semi_auto' &&
                        (await getPendingOrders(db)).some(
                            (o) =>
                                o.symbol === position.symbol &&
                                o.side === 'sell' &&
                                o.status === 'pending',
                        );
                    if (hasPendingSell || hasPendingApprovalSell) {
                        exitedSymbols.add(position.symbol);
                        decisions.push({
                            symbol: position.symbol,
                            action: 'pending_sell_in_progress',
                            score: 0,
                        });
                        continue;
                    }

                    // 손절가를 채우기 전에 본다. 평단은 옛 기준인데 일봉은 이미 새 기준일 수 있다.
                    if (splits.hold.has(position.symbol)) {
                        // 시세가 없는 것이 아니다. 한도를 넘긴 날의 강제 청산이 이것을 시세 공백으로 세면 안 된다.
                        decisions.push({
                            symbol: position.symbol,
                            action: 'skipped_split',
                            score: 0,
                        });
                        await notifyOncePerDay(
                            `split-${position.symbol}`,
                            `분할 확인 중: ${position.symbol}`,
                            `${position.symbol} 가격이 하룻밤에 크게 바뀌었는데 주식 분할인지 아직 확인하지 못했습니다. 확인되거나 개장 뒤 30분이 지날 때까지 손절을 판단하지 않습니다. 오늘 거래가 없는 종목이면 첫 거래까지 기다립니다.`,
                        );
                        continue;
                    }

                    // 재난 손절가가 비어 있으면 채운다 — 승인·복구 경로로 열린 포지션이다(§4.2).
                    // `params.stopAtr > 0` 가드가 없으면 손절 없는 포지션(`mr_stop_atr = 0`)까지
                    // 매 틱 일봉을 받아 온다 — 어차피 `stopPriceFor`가 배수 0이면 null을 주므로 헛수고다.
                    // 지수 트랙의 포지션은 손절이 없다(5거래일 보유가 규칙의 전부) — 채우지 않고, 묶음이 꺼져 있던 동안
                    // RSI(2) 규칙이 채워 둔 값도 보지 않는다.
                    const byIndex = idxGroup(position.symbol) !== null;
                    let stopPrice =
                        position.stopPrice == null || byIndex
                            ? null
                            : safeNumber(Number(position.stopPrice), 0) || null;
                    if (stopPrice === null && params.stopAtr > 0 && !byIndex) {
                        const bars = await fetchDailyBars(position.symbol, null, startedAt);
                        const openedDate = etDateOf(position.openedAt);
                        const atr = bars
                            ? wilderAtr(
                                  bars.filter((b) => b.date < openedDate),
                                  ATR_PERIOD,
                              )
                            : null;
                        const computed = stopPriceFor(
                            safeNumber(Number(position.avgPrice), 0),
                            atr,
                            params.stopAtr,
                        );
                        if (computed !== null) {
                            await setPositionStopPrice(db, position.id, computed).catch((err) =>
                                console.error('[execute] 손절가 채우기 실패', position.symbol, err),
                            );
                            stopPrice = computed;
                            stopBackfilled++;
                        } else {
                            // 일봉 실패든 ATR 계산 불가든 손절이 계속 비어 있다 — 조용히 두면
                            // 재난 손절이 다음 계산 성공 전까지 꺼진 채로 남는다(A6).
                            decisions.push({
                                symbol: position.symbol,
                                action: 'stop_backfill_failed',
                                score: 0,
                                detail: { reason: bars ? 'atr_unavailable' : 'bars_unavailable' },
                            });
                            await notifyOncePerDay(
                                `stop-backfill-${position.symbol}`,
                                `재난 손절가 계산 실패: ${position.symbol}`,
                                `${position.symbol} 포지션의 재난 손절가를 채우지 못했습니다(일봉 또는 ATR 계산 불가). 손절이 비어 있는 상태이니 수동 확인이 필요합니다.`,
                            );
                        }
                    }

                    const price = priceOf(position.symbol);
                    if (price <= 0) {
                        // auto는 시장가라 가격 없이도 청산할 수 있다 — 한도 초과 중이면 평가할 수 없는
                        // 포지션은 나간다. dry_run(현재가로 기록)·semi_auto(지정가 대기)는 가격 없이는 못 한다.
                        // 한 틱의 조회 실패(429 등)로는 팔지 않는다 — 직전 런들에서도 연속으로 비어 있었을 때만.
                        // 2026-10-16 FMP 429 한 번에 ARM·LRCX·AMAT를 시장가로 판 사고 뒤에 넣었다.
                        const noPriceStreak =
                            forceFullExit && tradingMode === 'auto'
                                ? await getNoPriceStreak(
                                      db,
                                      position.symbol,
                                      cronRunId,
                                      startedAt,
                                      NO_PRICE_FORCED_EXIT_RUNS - 1,
                                  ).catch((err) => {
                                      console.error(
                                          '[execute] 시세 공백 연속 조회 실패: 강제 청산 보류',
                                          err,
                                      );
                                      return 0;
                                  })
                                : 0;
                        if (
                            forceFullExit &&
                            tradingMode === 'auto' &&
                            noPriceStreak >= NO_PRICE_FORCED_EXIT_RUNS - 1
                        ) {
                            if (await killSwitchOff()) {
                                decisions.push({
                                    symbol: position.symbol,
                                    action: 'trading_disabled_mid_loop',
                                    score: 0,
                                });
                                continue;
                            }
                            exitedSymbols.add(position.symbol);
                            await exitPosition(
                                position,
                                'mr_forced_exit',
                                `일일 손실 한도 초과: 가격 없이 시장가 전량 청산 (시세 공백 ${NO_PRICE_FORCED_EXIT_RUNS}틱 연속)`,
                                true,
                                {},
                            );
                            continue;
                        }
                        decisions.push({
                            symbol: position.symbol,
                            action: 'skipped_no_price',
                            score: 0,
                            detail: {
                                priceSource: priceFailures.get(position.symbol) ?? null,
                                ...(forceFullExit ? { noPriceStreak: noPriceStreak + 1 } : {}),
                            },
                        });
                        await notifyOncePerDay(
                            `no-price-${position.symbol}`,
                            `가격 데이터 없음: ${position.symbol}`,
                            `${position.symbol} 포지션의 현재 가격을 확인할 수 없어 손절 판정을 건너뛰었습니다. 수동 확인이 필요합니다.`,
                        );
                        continue;
                    }

                    // 재난 손절가는 **진입 시점에 고정**된다(A4) — `mr_stop_atr`는 신규 진입과
                    // 위의 백필(비어 있는 손절)에만 적용된다. 이미 손절가가 있는 포지션은 그 값을
                    // 그대로 매 틱 비교할 뿐이라, 운영 중 `mr_stop_atr`를 0으로 바꿔도 이미 걸린
                    // 손절은 사라지지 않는다 — 없애려면 포지션을 직접 청산해야 한다.
                    if (isStopHit(price, stopPrice)) {
                        // 시세 한 점으로 전량을 팔지 않는다 — 다시 받아 그 값도 손절 아래일 때만 판다.
                        // 재조회가 실패하면 그대로 판다(청산은 막지 않는다, 원칙 7).
                        const confirm = await fetchLivePriceDetail(position.symbol).catch(
                            (): LivePriceDetail => ({ source: 'fmp_quote', price: null }),
                        );
                        if (
                            confirm.price != null &&
                            confirm.price > 0 &&
                            !isStopHit(confirm.price, stopPrice)
                        ) {
                            decisions.push({
                                symbol: position.symbol,
                                action: 'stop_unconfirmed',
                                score: 0,
                                detail: { mr: { price, confirmPrice: confirm.price, stopPrice } },
                            });
                            await notifyOncePerDay(
                                `stop-unconfirmed-${position.symbol}`,
                                `손절 시세 불일치: ${position.symbol}`,
                                `${position.symbol} 시세가 손절가($${stopPrice!.toFixed(2)}) 아래($${price.toFixed(2)})로 왔지만 재조회 값($${confirm.price.toFixed(2)})은 위라서 이번 틱에는 팔지 않았습니다. 시세 피드 확인이 필요합니다.`,
                            );
                            continue;
                        }
                        if (await killSwitchOff()) {
                            decisions.push({
                                symbol: position.symbol,
                                action: 'trading_disabled_mid_loop',
                                score: 0,
                            });
                            continue;
                        }
                        exitedSymbols.add(position.symbol);
                        await exitPosition(
                            position,
                            'mr_stop_atr',
                            `재난 손절 (손절 $${stopPrice!.toFixed(2)}, 현재 $${price.toFixed(2)})`,
                            true,
                            { mr: { price, stopPrice } },
                        );
                    }
                } catch (err) {
                    await notifyError(position.symbol, String(err));
                    decisions.push({ symbol: position.symbol, action: 'error', score: 0 });
                }
            }

            // =====================================================================
            // 판단 단계 — 하루 1회
            // =====================================================================
            let decisionPhaseDone = false;
            // 주문을 내는 지수 묶음의 데이터가 비었다 — RSI(2)의 `mr_data_error`처럼 창의 다음 틱이 다시 본다.
            let idxRetry = false;
            // 소프트 국면 캡의 그날 판독 + 컷 수 — 켜져 있을 때만 런 요약에 남긴다(원칙 3).
            let softRegimeSummary: Record<string, unknown> | null = null;
            if (decisionTick) {
                // A1: 이 시각 이후 매도된(또는 매도 진행 중인) 심볼 — 오늘 재매수 금지. 위험
                // 단계의 exitedSymbols는 "이번 런"만 보므로, 앞선 틱의 재난 손절이나 판단 도중
                // 죽은 런이 이미 낸 매도를 놓친다. 조회가 실패하면 그날 진입 전체를 막는다(fail-closed).
                let soldTodaySymbols: Set<string>;
                let soldTodayQueryFailed = false;
                try {
                    soldTodaySymbols = await getSymbolsSoldSince(db, etDayStart(startedAt));
                } catch (err) {
                    console.error(
                        '[execute] getSymbolsSoldSince 조회 실패: 오늘 진입 전체 차단',
                        err,
                    );
                    soldTodaySymbols = new Set();
                    soldTodayQueryFailed = true;
                }
                // A5a — 마감 1분 이내로는 새 주문을 내지 않는다. 판단 시점이 아니라 **제출 시점**의
                // 현재 시각으로 매번 다시 잰다.
                const closeCutoffNow = () =>
                    minutesUntilUsMarketClose(new Date(), etMinutesOfDay(new Date())) <= 1;

                const stillHeld = openPositions.filter((p) => !exitedSymbols.has(p.symbol));
                const heldSymbols = new Set(stillHeld.map((p) => p.symbol));
                const barSymbols = new Set<string>([
                    REGIME_SYMBOL,
                    ...stillHeld.map((p) => p.symbol),
                    ...watchlistItems.map((w) => w.symbol),
                    ...idxSymbols,
                ]);
                const barsBySymbol = new Map<string, DailyBar[] | null>(
                    await Promise.all(
                        [...barSymbols].map(
                            async (sym) =>
                                [
                                    sym,
                                    await fetchDailyBars(
                                        sym,
                                        quotes.get(sym)?.price ?? null,
                                        startedAt,
                                    ),
                                ] as const,
                        ),
                    ),
                );
                const spyBars = barsBySymbol.get(REGIME_SYMBOL) ?? null;
                // A2: 실시간 SPY 가격이 없으면 `fetchDailyBars`가 전일 종가 계열을 그대로 돌려준다
                // (오늘 봉을 합성하지 못했으므로) — 국면 필터가 켜진 채로 그 계열을 읽으면 어제
                // 종가로 오늘 국면을 판단하게 된다. 필터가 켜져 있을 때는 국면 자체를 불가로
                // 본다(fail-closed) — 이미 있는 SPY `mr_data_error` 분기를 그대로 태운다.
                //
                // 소프트 캡도 같은 SPY를 쓰므로 캡이 켜져 있으면 SPY 계열이 어제 종가로 읽히지 않게 국면을
                // 불가(null)로 본다. 하드 필터가 켜져 있으면 fail-closed(진입 없음, `mr_data_error`)이고,
                // 캡만 켜져 있으면 캡을 활성으로 가정해 여유 안에서 진행한다(`softRegimeCap`).
                const regimeUnavailable = needsRegime(params) && priceOf(REGIME_SYMBOL) <= 0;
                const regime = spyBars && !regimeUnavailable ? readRegime(spyBars) : null;

                // --- 규칙 청산: 평가할 수 있으면 평가를 따르고, 못 하면(한도 초과 중) 나간다 ---
                for (const position of stillHeld) {
                    if (Date.now() > runDeadlineMs) {
                        deadlineHit = true;
                        decisions.push({
                            symbol: position.symbol,
                            action: 'run_deadline',
                            score: 0,
                        });
                        continue;
                    }
                    // A5a — 마감 1분 이내는 이 런에서 더 주문을 내지 않는다(규칙 청산·강제 청산 공용).
                    if (closeCutoffHit || closeCutoffNow()) {
                        closeCutoffHit = true;
                        decisions.push({
                            symbol: position.symbol,
                            action: 'close_cutoff',
                            score: 0,
                        });
                        continue;
                    }
                    try {
                        const price = priceOf(position.symbol);
                        const idxOwner = idxGroup(position.symbol);
                        // 지수 규칙의 청산은 날짜만 본다. auto의 시장가 매도에는 가격도 필요 없다 — 손절이 없는 규칙의 유일한
                        // 청산이 시세 공백에 막히면 안 된다(원칙 7). 다른 모드는 가격이 있어야 기록하거나 승인을 올린다.
                        const needsPrice = !idxOwner || tradingMode !== 'auto';
                        if (price <= 0 && needsPrice) {
                            // 실시간 가격이 없으면 일봉의 마지막 봉이 어제다 — 어제 종가로 오늘을 판단하지 않는다.
                            // (auto + 한도 초과는 위험 단계에서 이미 시장가로 나갔다.)
                            decisions.push({
                                symbol: position.symbol,
                                action: 'mr_data_error',
                                score: 0,
                                detail: { reason: 'no_live_price' },
                            });
                            continue;
                        }
                        if (idxOwner) {
                            // 지수 트랙의 포지션 — 5거래일째에 판다. MA5 회복·보유 기간 규칙은 적용하지 않는다.
                            // 일봉이 없으면 달력으로 센다 — 손절이 없는 규칙이라 이 청산이 데이터 공백에 막히면 안 된다(원칙 7).
                            // 시세가 없어도 그렇다: 오늘 봉이 빠진 일봉으로 세면 하루가 모자라 매도가 다음 날로 밀린다.
                            const idxBars =
                                price > 0 ? (barsBySymbol.get(position.symbol) ?? null) : null;
                            const idxHeld = idxBars
                                ? holdDays(idxBars, etDateOf(position.openedAt))
                                : tradingDaysSince(position.openedAt, startedAt);
                            const idxDetail = {
                                idx: {
                                    date: etDateOf(startedAt),
                                    price: price > 0 ? price : null,
                                    group: idxOwner,
                                    holdDays: idxHeld,
                                    ...(idxBars ? {} : { holdDaysSource: 'calendar' }),
                                },
                            };
                            if (idxHeld < INDEX_DIP_HOLD_DAYS) {
                                decisions.push({
                                    symbol: position.symbol,
                                    action: 'idx_keep',
                                    score: 0,
                                    detail: idxDetail,
                                });
                                continue;
                            }
                            if (await killSwitchOff()) {
                                decisions.push({
                                    symbol: position.symbol,
                                    action: 'trading_disabled_mid_loop',
                                    score: 0,
                                });
                                continue;
                            }
                            exitedSymbols.add(position.symbol);
                            await exitPosition(
                                position,
                                'idx_exit',
                                `지수 저가 마감: 보유 ${idxHeld}거래일 도달 (한도 ${INDEX_DIP_HOLD_DAYS})`,
                                false,
                                idxDetail,
                            );
                            continue;
                        }
                        const bars = barsBySymbol.get(position.symbol) ?? null;
                        const reading = bars ? readSymbol(bars) : null;
                        const openedDate = etDateOf(position.openedAt);
                        if (!bars || !reading) {
                            // 일봉 공백은 대개 일시적이다 — 판단을 'done'으로 남기지 않아 창의 다음 틱이
                            // 재시도하고, 재난 손절은 위험 단계가 실시간 가격으로 매 틱 계속 본다.
                            // 한도 초과 중이어도 일봉 없다고 팔지 않는다(종전엔 강제 청산했다).
                            decisions.push({
                                symbol: position.symbol,
                                action: 'mr_data_error',
                                score: 0,
                                detail: {
                                    reason: bars ? 'insufficient_history' : 'bars_unavailable',
                                },
                            });
                            continue;
                        }
                        const held = holdDays(bars, openedDate);
                        const exit = evaluateRuleExit({
                            reading,
                            holdDays: held,
                            entryDate: openedDate,
                            maxHoldDays: params.maxHoldDays,
                        });
                        const detail = mrDetail(reading, regime, {
                            holdDays: held,
                            stopPrice:
                                position.stopPrice == null ? null : Number(position.stopPrice),
                        });
                        if (!exit) {
                            decisions.push({
                                symbol: position.symbol,
                                action: 'mr_hold',
                                score: reading.rsi2,
                                detail,
                            });
                            continue;
                        }
                        if (await killSwitchOff()) {
                            decisions.push({
                                symbol: position.symbol,
                                action: 'trading_disabled_mid_loop',
                                score: reading.rsi2,
                            });
                            continue;
                        }
                        exitedSymbols.add(position.symbol);
                        await exitPosition(
                            position,
                            `mr_exit_${exit.kind}`,
                            exit.reason,
                            false,
                            detail,
                        );
                    } catch (err) {
                        await notifyError(position.symbol, String(err));
                        decisions.push({ symbol: position.symbol, action: 'error', score: 0 });
                    }
                }

                // --- 진입 ---
                // 소프트 국면 캡 — 열린 포지션 = 오늘 청산을 반영한 보유 + 아직 포지션이 아닌 in-flight 매수
                // (auto 미체결·semi_auto 승인 대기). 안 세면 체결 전 주문이 칸을 두 번 쓴다.
                const inFlightBuySymbols = new Set<string>();
                for (const o of pendingSubmittedOrders) {
                    if (o.side === 'buy') inFlightBuySymbols.add(o.symbol);
                }
                for (const a of approvals) {
                    if (a.side === 'buy' && a.status === 'pending')
                        inFlightBuySymbols.add(a.symbol);
                }
                // 장부와 브로커가 어긋나 사람 손을 기다리는 심볼은 브로커에 살아 있을 수 있다 — 칸을 차지한다.
                for (const sym of needsReviewSymbols) inFlightBuySymbols.add(sym);
                // 오늘 청산이 실제로 나간 종목만 뺀다(거절·수동확인·승인 대기 매도, 앞선 틱의 미체결 매도는 계속 보유).
                // 소프트 캡이 세는 것은 개별종목이다 — 지수 트랙의 보유·주문은 뺀다.
                const heldAfterExits = openPositions.filter(
                    (p) => !slotFreedSymbols.has(p.symbol) && !idxGroup(p.symbol),
                );
                const openCount =
                    heldAfterExits.length +
                    [...inFlightBuySymbols].filter(
                        (sym) => !idxGroup(sym) && !heldAfterExits.some((p) => p.symbol === sym),
                    ).length;
                // 오늘 첫 실제 판독을 재사용한다 — 판단이 재시도되는 날 SPY가 50일선을 오가도 캡이 뒤집히지 않는다.
                // 조회 실패는 재사용 없음(지금 판독)으로 처리한다.
                const lockedActive = params.softRegimeEnabled
                    ? await getFirstSoftRegimeActiveSince(db, etDayStart(startedAt)).catch(
                          (err) => {
                              console.error(
                                  '[execute] 소프트 캡 첫 판독 조회 실패: 재사용 없음',
                                  err,
                              );
                              return null;
                          },
                      )
                    : null;
                const softRegime = softRegimeCap(regime, params, openCount, lockedActive);
                let softRegimeAdmitted = 0;
                let softRegimeCut = 0;
                const softRegimeExtra = () =>
                    softRegime.enabled
                        ? {
                              softRegime: {
                                  active: softRegime.active,
                                  spyPrice: softRegime.spyPrice,
                                  spySma50: softRegime.spySma50,
                                  cap: softRegime.cap,
                                  openPositions: softRegime.openPositions,
                                  room: softRegime.room,
                                  assumed: softRegime.assumed,
                                  locked: softRegime.locked,
                                  ...(softRegime.assumed
                                      ? {
                                            regime: 'unavailable',
                                            reason: 'spy_unavailable_assume_active',
                                        }
                                      : {}),
                              },
                          }
                        : {};
                // 현금 0으로 흘리면 "현금 구간", "예산 부족"처럼 까닭이 아닌 말이 남는다.
                if (entriesOff) decisions.push({ action: 'skip_bot_budget', score: 0 });
                // ── 지수 트랙 진입 — 묶음마다 자기 몫 안에서. 개별종목보다 먼저 낸다(백테스트와 같은 순서).
                // 구간이 걸린 틱은 런 시작 현금이 새 계좌다 — 묶음 상한은 이번 런에 산 것만 세고, 이미 든 포지션은 그 밖이다.
                const idxExposureBase: Record<IndexDipGroup, number> =
                    bracket === null ? { '1x': 0, '3x': 0 } : { ...idxExposure };
                for (const group of ['1x', '3x'] as const) {
                    if (!idxLive[group] || entriesOff) continue;
                    const members: readonly string[] = INDEX_DIP_GROUPS[group];
                    // 구간의 묶음이 현금을 전부 받고 다른 묶음의 예산은 0이다(`idx_skip_budget`).
                    const [sleeveBase, sleeveShare] =
                        bracket === null
                            ? [equity, allocation[group]]
                            : [runStartCash, bracket === group ? 1 : 0];
                    const sleeve =
                        equity === null || sleeveBase === null
                            ? null
                            : indexSleeve(
                                  sleeveBase,
                                  sleeveShare,
                                  members.map((sym) => priceOf(sym)),
                                  members.length,
                              );
                    const idxSignals: Array<{
                        symbol: string;
                        rsi2: number;
                        reading: IndexDipReading;
                    }> = [];
                    for (const symbol of members) {
                        // 보유 중이거나 오늘 판 종목은 다시 사지 않는다. 판 기록을 못 읽었으면 사지 않는 쪽이다.
                        if (heldSymbols.has(symbol) || exitedSymbols.has(symbol)) continue;
                        if (soldTodayQueryFailed || soldTodaySymbols.has(symbol)) continue;
                        const bars =
                            priceOf(symbol) > 0 ? (barsBySymbol.get(symbol) ?? null) : null;
                        if (!bars) {
                            idxRetry = true;
                            decisions.push({
                                symbol,
                                action: 'idx_data_error',
                                score: 0,
                                detail: {
                                    reason:
                                        priceOf(symbol) > 0 ? 'bars_unavailable' : 'no_live_price',
                                    live: true,
                                },
                            });
                            continue;
                        }
                        const decided = decideIndexDip({
                            bars,
                            today: etDateOf(startedAt),
                            open: null,
                            lastExitDate: null,
                        });
                        if (decided.action === 'idx_data_error') {
                            // 오늘 봉의 고가·저가를 못 받았으면(공급자의 quote 실패) 신호를 판단할 수 없다 — 기록하고 다시 본다.
                            // 일봉 수 부족은 다시 봐도 같으므로 기록만 한다.
                            if (decided.reason === 'no_today_range') idxRetry = true;
                            decisions.push({
                                symbol,
                                action: 'idx_data_error',
                                score: 0,
                                detail: { reason: decided.reason, live: true },
                            });
                            continue;
                        }
                        if (decided.action === 'idx_buy') {
                            idxSignals.push({
                                symbol,
                                rsi2: decided.reading.rsi2,
                                reading: decided.reading,
                            });
                        }
                    }
                    // 일일 손실 차단기만 선 날은 면제 묶음(1배)의 진입을 막지 않는다 — 눌린 날이 이 규칙이 사는
                    // 날이다(`INDEX_DIP_LOSS_BREAKER_EXEMPT`). 거래 한도·시장 상태 조회 실패가 겹치면 그대로 막는다.
                    const lossExempt =
                        INDEX_DIP_LOSS_BREAKER_EXEMPT.includes(group) &&
                        entryBlock?.outcome === 'daily_loss_limit' &&
                        !tradeLimitHit &&
                        !marketStatusUnknown;
                    for (const { symbol, reading } of rankSignals(idxSignals)) {
                        const detail = {
                            idx: { date: etDateOf(startedAt), ...reading, group },
                            ...(lossExempt ? { breakerExempt: 'daily_loss_limit' } : {}),
                        };
                        if (Date.now() > runDeadlineMs) {
                            deadlineHit = true;
                            decisions.push({
                                symbol,
                                action: 'run_deadline',
                                score: reading.rsi2,
                                detail,
                            });
                            continue;
                        }
                        if (closeCutoffHit || closeCutoffNow()) {
                            closeCutoffHit = true;
                            decisions.push({
                                symbol,
                                action: 'close_cutoff',
                                score: reading.rsi2,
                                detail,
                            });
                            continue;
                        }
                        try {
                            if (entryBlock && !lossExempt) {
                                decisions.push({
                                    symbol,
                                    action: 'idx_skip_breaker',
                                    score: reading.rsi2,
                                    detail: { ...detail, blockedBy: entryBlock.outcome },
                                });
                                continue;
                            }
                            if (inFlightBuySymbols.has(symbol)) {
                                decisions.push({
                                    symbol,
                                    action: 'pending_order_in_progress',
                                    score: reading.rsi2,
                                    detail,
                                });
                                continue;
                            }
                            if (sleeve === null) {
                                idxRetry = true;
                                decisions.push({
                                    symbol,
                                    action: 'idx_data_error',
                                    score: reading.rsi2,
                                    detail: { ...detail, reason: 'equity_unavailable' },
                                });
                                continue;
                            }
                            const plan = planEntry({
                                price: reading.price,
                                fraction: 1,
                                maxPositionSize: sleeve.slotBudget,
                                maxTotalExposure: sleeve.budget,
                                currentExposure: idxExposure[group] - idxExposureBase[group],
                                existingSymbolExposure: 0,
                                availableCash: remainingBuyingPower,
                                slotBudget: sleeve.slotBudget,
                            });
                            const budget = {
                                fullBudget: plan.fullBudget,
                                limitedBy: plan.limitedBy,
                                equity,
                                sleeve: sleeve.budget,
                                slots: sleeve.slots,
                                slotBudget: sleeve.slotBudget,
                                ...(bracket ? { cashBracket: bracket } : {}),
                            };
                            if (plan.quantity === 0) {
                                decisions.push({
                                    symbol,
                                    action: 'idx_skip_budget',
                                    score: reading.rsi2,
                                    detail: { ...detail, budget },
                                });
                                continue;
                            }
                            if (await killSwitchOff()) {
                                decisions.push({
                                    symbol,
                                    action: 'trading_disabled_mid_loop',
                                    score: reading.rsi2,
                                    detail,
                                });
                                continue;
                            }
                            const reason = `지수 저가 마감: 200일선 위, 당일 위치 ${(reading.ibs * 100).toFixed(0)}%, RSI(2) ${reading.rsi2.toFixed(1)} (현재 $${reading.price.toFixed(2)})`;
                            const outcome = await enter({
                                symbol,
                                quantity: plan.quantity,
                                price: reading.price,
                                reason,
                                stopPrice: null,
                                score: reading.rsi2,
                            });
                            decisions.push({
                                symbol,
                                action: outcome.action ?? 'idx_entry',
                                score: reading.rsi2,
                                executed: outcome.executed,
                                reason,
                                detail: {
                                    ...detail,
                                    budget: { ...budget, quantity: plan.quantity },
                                    ...(outcome.order ? { order: outcome.order } : {}),
                                },
                            });
                        } catch (err) {
                            await notifyError(symbol, String(err));
                            decisions.push({
                                symbol,
                                action: 'error',
                                score: reading.rsi2,
                                detail,
                            });
                        }
                    }
                }

                const notHeldOrExited = entriesOff
                    ? []
                    : stockItems.filter(
                          (w) => !heldSymbols.has(w.symbol) && !exitedSymbols.has(w.symbol),
                      );
                // A1: 오늘 이미 팔렸거나 매도 진행 중인 심볼은 다시 사지 않는다(§3 "물타기 없음" —
                // 백테스트도 청산 다음 날부터 재진입했다). 조회가 실패하면 오늘 진입 전체를 막는다.
                let candidates = notHeldOrExited;
                if (soldTodayQueryFailed) {
                    // 후보가 없어도(전부 보유 중이라도) 조회 실패 자체를 기록해야 `hadDataError`가
                    // true가 되어 그날이 재시도된다 — 후보 수로 게이팅하면 조용히 성공 처리된다.
                    candidates = [];
                    decisions.push({
                        action: 'mr_data_error',
                        score: 0,
                        detail: { reason: 'sold_today_query_failed' },
                    });
                } else if (soldTodaySymbols.size > 0) {
                    candidates = [];
                    for (const w of notHeldOrExited) {
                        if (soldTodaySymbols.has(w.symbol)) {
                            decisions.push({
                                symbol: w.symbol,
                                action: 'mr_hold',
                                score: 0,
                                detail: mrDetail(null, regime, { reason: 'sold_today' }),
                            });
                        } else {
                            candidates.push(w);
                        }
                    }
                }
                // RSI(2) 트랙을 껐으면 신규 진입만 멈춘다 — 위의 손절·규칙 청산은 이미 돌았다(원칙 7).
                if (
                    candidates.length > 0 &&
                    (await getConfigValue<unknown>(db, 'mr_enabled')) === false
                ) {
                    decisions.push({
                        action: 'mr_track_off',
                        score: 0,
                        detail: mrDetail(null, regime, { candidates: candidates.length }),
                    });
                    candidates = [];
                }
                // 내일이 휴장(주말·공휴일)이면 신규 진입을 내지 않는다 — 주말을 낀 보유를 줄인다. 진입 전용(원칙 7).
                if (
                    candidates.length > 0 &&
                    !isUsTradingDay(new Date(startedAt.getTime() + 86_400_000)) &&
                    (await getConfigValue<unknown>(db, 'mr_weekend_entry_block')) !== false
                ) {
                    decisions.push({
                        action: 'mr_skip_weekend',
                        score: 0,
                        detail: mrDetail(null, regime, { candidates: candidates.length }),
                    });
                    candidates = [];
                }
                // 현금 구간이 걸린 틱은 그 현금을 지수 묶음 하나에만 쓴다 — 개별종목 신규 진입은 없다. 진입 전용(원칙 7).
                if (candidates.length > 0 && bracket !== null) {
                    decisions.push({
                        action: 'mr_skip_cash_bracket',
                        score: 0,
                        detail: mrDetail(null, regime, {
                            candidates: candidates.length,
                            cashBracket: bracket,
                            cash: runStartCash,
                        }),
                    });
                    candidates = [];
                }
                // 캡만 켜져 있고(하드 필터 꺼짐) SPY를 못 읽고 재사용할 오늘 판독도 없으면, 진입 전체를 막지 않고
                // 캡을 활성으로 가정해 여유(cap − 열린 포지션) 안에서 진행한다. 이 행은 `mr_data_error`라 진입이
                // 하나도 없었으면 판단을 'done'으로 남기지 않아 다음 틱이 실제 SPY로 재시도한다(아래 hadDataError).
                if (candidates.length > 0 && !params.regimeFilter && softRegime.assumed) {
                    decisions.push({
                        symbol: REGIME_SYMBOL,
                        action: 'mr_data_error',
                        score: 0,
                        detail: {
                            regime: 'unavailable',
                            assumedCap: true,
                            ...softRegimeExtra(),
                        },
                    });
                }
                if (candidates.length > 0 && params.regimeFilter && regime === null) {
                    // SPY를 못 읽으면 그날 진입은 없다(fail-closed, §3). 고장과 "신호 없음"을 구분한다.
                    decisions.push({
                        symbol: REGIME_SYMBOL,
                        action: 'mr_data_error',
                        score: 0,
                        detail: { regime: 'unavailable' },
                    });
                } else if (candidates.length > 0 && params.regimeFilter && regime && !regime.up) {
                    decisions.push({
                        action: 'mr_regime_off',
                        score: 0,
                        detail: mrDetail(null, regime, { candidates: candidates.length }),
                    });
                } else {
                    const signals: Array<{ symbol: string; reading: SymbolReading; rsi2: number }> =
                        [];
                    for (const item of candidates) {
                        if (priceOf(item.symbol) <= 0) {
                            // 실시간 가격 없이는 오늘 봉이 없다 — 어제 종가로 신호를 내지 않는다.
                            decisions.push({
                                symbol: item.symbol,
                                action: 'mr_data_error',
                                score: 0,
                                detail: { reason: 'no_live_price' },
                            });
                            continue;
                        }
                        const bars = barsBySymbol.get(item.symbol) ?? null;
                        if (!bars) {
                            decisions.push({
                                symbol: item.symbol,
                                action: 'mr_data_error',
                                score: 0,
                                detail: { reason: 'bars_unavailable' },
                            });
                            continue;
                        }
                        const reading = readSymbol(bars);
                        if (!reading) {
                            decisions.push({
                                symbol: item.symbol,
                                action: 'mr_hold',
                                score: 0,
                                detail: { mr: { insufficientHistory: true } },
                            });
                            continue;
                        }
                        if (isEntrySignal(reading, regime, params)) {
                            signals.push({ symbol: item.symbol, reading, rsi2: reading.rsi2 });
                        } else {
                            decisions.push({
                                symbol: item.symbol,
                                action: 'mr_hold',
                                score: reading.rsi2,
                                detail: mrDetail(reading, regime),
                            });
                        }
                    }

                    const ranked = rankSignals(signals);
                    for (const [index, signal] of ranked.entries()) {
                        const { symbol, reading } = signal;
                        const rank = index + 1;
                        const stopPrice = stopPriceFor(
                            reading.price,
                            reading.atrPrev,
                            params.stopAtr,
                        );
                        // A10: 이 심볼에 진입 신호가 있었음을 남긴다 — `executeEntry`가 아래에서
                        // 최종 action을 주문 결과(`order_submitted`·`needs_review`·`already_open` …)로
                        // 덮어써도 리뷰 크론이 `detail.mr.signal`로 이 결정 행을 여전히 찾을 수 있다.
                        const detail = mrDetail(reading, regime, {
                            rank,
                            stopPrice,
                            signal: true,
                            ...softRegimeExtra(),
                        });
                        if (Date.now() > runDeadlineMs) {
                            deadlineHit = true;
                            decisions.push({
                                symbol,
                                action: 'run_deadline',
                                score: reading.rsi2,
                                detail,
                            });
                            continue;
                        }
                        // A5a — 마감 1분 이내는 이 런에서 더 매수 주문을 내지 않는다.
                        if (closeCutoffHit || closeCutoffNow()) {
                            closeCutoffHit = true;
                            decisions.push({
                                symbol,
                                action: 'close_cutoff',
                                score: reading.rsi2,
                                detail,
                            });
                            continue;
                        }
                        // executeEntry를 시작했는가 — 던진 뒤에도 주문이 브로커에 나갔을 수 있다.
                        let entryCallStarted = false;
                        try {
                            if (entryBlock) {
                                decisions.push({
                                    symbol,
                                    action: 'mr_skip_breaker',
                                    score: reading.rsi2,
                                    detail: { ...detail, blockedBy: entryBlock.outcome },
                                });
                                continue;
                            }
                            // in-flight 매수(`error` 포함)가 있으면 또 사지 않는다 — 판단이 재시도될 때
                            // auto는 체결 전이라 포지션이 아직 없다. 이 가드가 멱등의 한 축이다(§4.2).
                            const hasPendingBuy = pendingSubmittedOrders.some(
                                (o) => o.symbol === symbol && o.side === 'buy',
                            );
                            if (hasPendingBuy || needsReviewSymbols.has(symbol)) {
                                decisions.push({
                                    symbol,
                                    action: 'pending_order_in_progress',
                                    score: reading.rsi2,
                                    detail: {
                                        ...detail,
                                        needsReview: needsReviewSymbols.has(symbol),
                                    },
                                });
                                continue;
                            }
                            if (
                                tradingMode === 'semi_auto' &&
                                (await getPendingOrders(db)).some(
                                    (o) => o.symbol === symbol && o.status === 'pending',
                                )
                            ) {
                                decisions.push({
                                    symbol,
                                    action: 'pending_exists',
                                    score: reading.rsi2,
                                    detail,
                                });
                                continue;
                            }
                            // 소프트 국면 캡 — 여유(cap − 열린 포지션)를 이미 쓴 뒤의 신호는 잘린다. 순위(RSI(2) 낮은 순)
                            // 는 그대로라 캡은 뒤쪽 신호만 자른다. 예산·잔고 거절은 칸을 쓰지 않는다.
                            // 총자산 확인보다 앞에 둔다 — 캡에 막힌 신호가 `equity_unavailable`로 재시도를 만들면 안 된다.
                            if (softRegime.active && softRegimeAdmitted >= (softRegime.room ?? 0)) {
                                softRegimeCut += 1;
                                decisions.push({
                                    symbol,
                                    action: 'mr_skip_soft_regime',
                                    score: reading.rsi2,
                                    detail: mrDetail(reading, regime, {
                                        rank,
                                        stopPrice,
                                        signal: true,
                                        reason: 'soft_regime_cap',
                                        ...softRegimeExtra(),
                                    }),
                                });
                                continue;
                            }
                            // 총자산을 모르면 칸 크기도 한도도 모른다 — 사지 않는다(fail-closed, 사이징 스펙 §5).
                            // `mr_data_error`라 멱등 행이 남지 않고 창의 다음 틱이 재시도한다.
                            if (sizing === null) {
                                decisions.push({
                                    symbol,
                                    action: 'mr_data_error',
                                    score: reading.rsi2,
                                    detail: { ...detail, reason: 'equity_unavailable' },
                                });
                                continue;
                            }
                            const plan = planEntry({
                                price: reading.price,
                                fraction: 1,
                                maxPositionSize: sizing.maxPositionSize,
                                maxTotalExposure: sizing.maxTotalExposure,
                                currentExposure,
                                existingSymbolExposure: 0,
                                availableCash: remainingBuyingPower,
                                slotBudget: sizing.slotBudget,
                            });
                            const budgetDetail = {
                                fullBudget: plan.fullBudget,
                                limitedBy: plan.limitedBy,
                                equity: sizing.equity,
                                slots: sizing.slots,
                                slotsSource: sizing.slotsSource,
                                coverage: sizing.coverage,
                                slotBudget: sizing.slotBudget,
                            };
                            if (plan.quantity === 0) {
                                decisions.push({
                                    symbol,
                                    action: 'mr_skip_budget',
                                    score: reading.rsi2,
                                    detail: { ...detail, budget: budgetDetail },
                                });
                                continue;
                            }
                            if (await killSwitchOff()) {
                                decisions.push({
                                    symbol,
                                    action: 'trading_disabled_mid_loop',
                                    score: reading.rsi2,
                                    detail,
                                });
                                continue;
                            }
                            const reason = `RSI(2) ${reading.rsi2.toFixed(1)} < ${params.rsiEntry}, 200일선 위 눌림 (현재 $${reading.price.toFixed(2)}, SMA200 $${reading.sma200.toFixed(2)})`;
                            entryCallStarted = true;
                            const outcome = await enter({
                                symbol,
                                quantity: plan.quantity,
                                price: reading.price,
                                reason,
                                stopPrice,
                                score: reading.rsi2,
                            });
                            // 주문이 나가 칸을 쓴 진입만 센다(체결·접수·승인 대기). 거절·잔고 부족은 칸이 아니다.
                            if (
                                outcome.executed ||
                                outcome.exposureDelta > 0 ||
                                outcome.cashDebit > 0
                            ) {
                                softRegimeAdmitted += 1;
                            }
                            decisions.push({
                                symbol,
                                action: outcome.action ?? 'mr_buy',
                                score: reading.rsi2,
                                executed: outcome.executed,
                                reason,
                                detail: {
                                    ...detail,
                                    budget: { ...budgetDetail, quantity: plan.quantity },
                                    ...(outcome.order ? { order: outcome.order } : {}),
                                },
                            });
                        } catch (err) {
                            // 주문 호출이 던진 뒤에는 "나갔는지" 모른다(결말 미확정) — 칸을 보수적으로 쓴 것으로 센다.
                            // 안 세면 다음 신호가 여유를 그대로 보고 캡을 넘겨 산다. executeEntry 이전의 던짐(승인 대기
                            // 조회 실패 등)은 주문이 나갔을 수 없으므로 세지 않는다.
                            if (entryCallStarted) softRegimeAdmitted += 1;
                            await notifyError(symbol, String(err));
                            decisions.push({
                                symbol,
                                action: 'error',
                                score: reading.rsi2,
                                detail,
                            });
                        }
                    }
                }
                // 판단이 진짜 끝났다고 볼 수 있을 때만 멱등 행을 남긴다(A3) — 아니면 재시도할 다음
                // 틱이 "오늘은 이미 끝났다"고 믿어 그날 판단이 통째로 사라진다. 넷 다 확인한다:
                // 실행 마감(시세 프리페치가 잘린 경우 포함, deadlineHit에 합쳐져 있다), 마감 1분
                // 컷오프, 국면 필요·불가(이미 `mr_data_error` 행으로 남는다), 그리고 이번 런에서
                // 어떤 형태로든 `mr_data_error`가 하나라도 났는가 — 데이터 실패가 있었다는 뜻이므로
                // 다음 틱이 다시 시도해야 한다.
                if (softRegime.enabled) {
                    softRegimeSummary = {
                        ...softRegimeExtra().softRegime,
                        signalsCut: softRegimeCut,
                    };
                }
                // 가정한 캡(SPY 결측)으로 이미 진입이 나갔다면 그 행은 재시도 사유가 아니다 — 재시도하면 같은 날
                // 두 번째 판단이 이미 낸 진입 위에 또 진입한다. 진입이 없었으면 다음 틱이 실제 SPY로 다시 본다.
                const hadDataError = decisions.some(
                    (d) =>
                        d.action === 'mr_data_error' &&
                        !(
                            (d.detail as { assumedCap?: boolean } | undefined)?.assumedCap ===
                                true && softRegimeAdmitted > 0
                        ),
                );
                decisionPhaseDone =
                    !deadlineHit &&
                    !closeCutoffHit &&
                    !hadDataError &&
                    !idxRetry &&
                    !marketStatusUnknown;
            }

            // 두 번째 트랙 — 실주문이 모두 끝난 뒤에 돈다. 실패해도 이 런의 결과와 재시도 판정은 그대로다.
            // 가상 장부는 계좌와 무관한 하나의 기록이라 첫 번째 계좌의 런만 쓴다 — 계좌마다 쓰면 같은 신호가 두 번 접힌다.
            if (decisionTick && !deadlineHit && activeBroker() === configuredBrokers()[0]) {
                try {
                    if ((await getConfigValue<unknown>(db, 'idx_track_enabled')) !== false) {
                        indexDipRows = await runIndexDipTrack(db, startedAt);
                    }
                } catch (err) {
                    console.error('[execute] 지수 트랙 기록 실패', err);
                    indexDipRows = [{ action: 'idx_data_error', detail: { reason: String(err) } }];
                }
            }

            if (deadlineHit) {
                await notifyError(
                    '실행 시간 초과: 일부 종목 미처리',
                    `실행이 ${Math.round(RUN_DEADLINE_MS / 60_000)}분을 넘겨 남은 종목을 처리하지 않고 종료했습니다.\n` +
                        `다음 틱과 동시 실행되는 것을 막기 위한 정상 동작이지만, 반복되면 원인(대개 FMP 지연) 확인이 필요합니다.`,
                );
            }

            const decisionsByAction = decisions.reduce<Record<string, number>>((acc, d) => {
                acc[d.action] = (acc[d.action] ?? 0) + 1;
                return acc;
            }, {});
            finishState = {
                status: 'completed',
                outcome: entryBlock ? entryBlock.outcome : 'completed',
                summary: {
                    symbolsEvaluated: decisions.length,
                    decisionsByAction,
                    decisionTick,
                    ...(decisionPhaseDone ? { decisionPhase: 'done' } : {}),
                    pendingBuyExposure,
                    pendingBuyExposureMissingPrice,
                    todayRealizedPnl: todayPnl,
                    todayUnrealizedChange: unrealizedToday,
                    // 이번 런의 묶음별 몫(총자산 대비) — 주문을 내지 않는 지수 묶음은 0이다.
                    allocation,
                    // 현금 구간이 걸렸으면 그 묶음과 기준 현금 — 이 틱의 진입 예산은 위 몫이 아니라 이 현금에서 나왔다.
                    ...(bracket ? { cashBracket: { group: bracket, cash: runStartCash } } : {}),
                    // 계좌의 봇 예산과 이미 묶인 돈. 아래 총자산이 계좌의 달러보다 작은 까닭이다.
                    ...(botBudget
                        ? { botBudget: { ...botBudget, committed: invested + pendingBuyExposure } }
                        : {}),
                    // 이번 런이 쓴 사이징 — 위험 틱·승인이 이어 쓰고 대시보드가 보여 준다(§4).
                    sizing: {
                        ...(sizing ?? {
                            equity: null,
                            slots: slotsReading.slots,
                            slotsSource: slotsReading.source,
                            coverage: slotsReading.coverage,
                            priceCount: slotsReading.priceCount,
                            slotBudget: null,
                            maxPositionSize: null,
                            maxTotalExposure: null,
                            dailyLossLimit: maxDailyLoss,
                        }),
                        ...(account?.sizing
                            ? {
                                  account: {
                                      equity: account.sizing.equity,
                                      slots: account.sizing.slots,
                                  },
                              }
                            : {}),
                    },
                    ...(softRegimeSummary ? { softRegime: softRegimeSummary } : {}),
                    ...(stopBackfilled > 0 ? { stopBackfilled } : {}),
                    ...(deadlineHit ? { runDeadlineHit: true } : {}),
                    ...(closeCutoffHit ? { closeCutoffHit: true } : {}),
                    ...(entryBlock
                        ? {
                              exitOnly: true,
                              entriesBlockedBy: entryBlock.outcome,
                          }
                        : {}),
                    ...(entryBlock || forceFullExit ? { exitsForcedFull: forceFullExit } : {}),
                },
                ...elapsed(),
            };
            return Response.json({
                cronRunId,
                tradingMode,
                decisionTick,
                ...(entryBlock ? { entriesBlockedBy: entryBlock.outcome } : {}),
                decisions: decisions.map((d) => ({
                    symbol: d.symbol,
                    action: d.action,
                    ...(d.executed !== undefined ? { executed: d.executed } : {}),
                })),
            });
        } finally {
            await releaseLock(lockKey, lockToken).catch((e) => console.error('[lock-release]', e));
        }
    } catch (e) {
        finishState = {
            status: 'error',
            error: e instanceof Error ? e.message : String(e),
            ...elapsed(),
        };
        throw e;
    } finally {
        if (finishState) {
            await safe(finishCronRun(db, cronRunId, finishState));
            await safe(
                insertCronDecisions(db, cronRunId, 'execute', [
                    ...decisions.map((d) => ({
                        symbol: d.symbol,
                        action: d.action,
                        score: d.score,
                        executed: d.executed ?? false,
                        reason: d.reason,
                        detail: d.detail,
                    })),
                    ...indexDipRows,
                ]),
            );
        }
    }
}

// Named HTTP-method export — `server/app.ts` mounts it and node-cron calls it in-process.
export const GET = perBroker(handler);
