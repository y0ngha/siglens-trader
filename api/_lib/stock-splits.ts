import { isEtRegularSessionOpen, minutesUntilUsMarketClose } from '@y0ngha/siglens-core';
import { activeBroker, configuredBrokers } from '../../lib/broker-context.js';
import { fetchStockSplits } from '../../lib/data/fmp-splits.js';
import { fetchLivePriceDetail, type LivePriceDetail } from '../../lib/data/live-price.js';
import type { Db } from '../../lib/db/index.js';
import {
    heldBefore,
    isUsHolding,
    type BrokerHoldingLike,
    type HeldThen,
} from '../../lib/db/holdings-sync.js';
import { getManualShares } from '../../lib/db/manual-orders.js';
import {
    enqueueNotification,
    getConfigValue,
    getNotificationConfig,
    getOpenPositions,
} from '../../lib/db/queries.js';
import {
    applyStockSplit,
    getPriceMarks,
    markBrokerSettled,
    setPriceMarks,
    splitsAppliedSince,
    type AppliedSplit,
    type PriceMark,
} from '../../lib/db/stock-splits.js';
import {
    etDateOf,
    etDayStart,
    etMinutesOfDay,
    lastRegularSession,
    regularSession,
    sessionAt,
} from '../../lib/market-session.js';
import { createEmailDispatcher } from '../../lib/notification/dispatch.js';
import { makeEmailGate } from '../../lib/notification/gate.js';
import {
    isJump,
    nearer,
    priceFactor,
    shareFactor,
    splitBehind,
    splitName,
    type StockSplit,
} from '../../lib/strategy/stock-split.js';
import { getHoldings } from '../../lib/trading/account.js';
import { splitPaperHolding } from '../../lib/trading/paper.js';
import { sleep } from '../../lib/sleep.js';
import { withDeadline } from '../cron/_analysis-io.js';
import { readDigestHour } from './digest-hour.js';
import { extendedPrice } from './extended-price.js';
import { regularQuote } from './regular-quote.js';
import { nextSession } from './session.js';

/**
 * 주식 분할을 알아보고 장부에 반영한다. 분할로 바뀐 가격에 봇의 재난 손절이나 예약이 나가면 안 된다.
 *
 * 근거는 둘 가운데 하나다. 어느 쪽이든 분할 목록(FMP)에도 있어야 한다: 목록은 날짜가 틀리거나 하지 않은 분할을 적기도 하고,
 * 가격이나 수량만 보면 진짜 급락이나 직접 산 주식을 분할로 읽는다.
 * - **가격**(`settleSplits`): 앞 장에서 우리가 본 가격과 오늘 장의 첫 가격이 분할만큼 벌어졌다.
 * - **증권사의 수량**(`settleSplitsByHoldings`): 보유 수량이 장부에서 분할만큼 바뀌었다. 장이 열리기 전에 먼저 바뀌기도 한다.
 */
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** 목록의 날짜는 실제와 하루 다르기도 하다. 주말을 끼면 사흘이다. */
const LISTED_EARLY_DAYS = 3;
const LISTED_LATE_DAYS = 1;
/** 증권사가 새 수량을 반영하는 데 걸리는 날의 상한. */
const BROKER_LAG_DAYS = 5;
/**
 * 벌어진 까닭을 가릴 수 없는 동안(분할 목록이 안 읽힌다, 목록의 날짜가 하루 다르다, 오늘 체결이 아직 없다) 개장 뒤 이만큼은
 * 가격으로 판단하지 않는다. 넘으면 진짜로 움직인 것으로 본다. 그것 때문에 손절을 하루 종일 막을 수는 없다(루트 원칙 7).
 */
const HOLD_MS = HOUR_MS / 2;
/** 마감까지 이 분 이하로 남은 때 본 가격이면 그 장의 종가와 견줄 만하다. */
const NEAR_CLOSE_MINUTES = 30;
/** 예약을 걸 때 분할 목록을 기다리는 시간. */
const LIST_WAIT_MS = 3000;
/**
 * FMP는 분당 호출 한도를 넘으면 분이 바뀌고 몇 초 뒤까지 모두 거절한다(2026-12-25 실측: 매 분 48초부터 8초까지). 크론은 매 분 같은 때
 * 돌아 늘 그 사이에 걸릴 수 있어, 그때를 넘겨 한 번 더 묻는다.
 */
const LIST_RETRY_MS = 8000;
/** 다시 묻는 것까지 이만큼만 기다린다. 넘으면 못 읽은 것이다: FMP가 멈췄다고 그 분의 손절이 모두 기다리면 안 된다. */
const LIST_TOTAL_MS = 15_000;
export const listedSplits = (symbol: string) =>
    withDeadline(
        fetchStockSplits(symbol).catch(async () => {
            await sleep(LIST_RETRY_MS);
            return fetchStockSplits(symbol);
        }),
        LIST_TOTAL_MS,
    );

type Quote = Pick<LivePriceDetail, 'price' | 'at' | 'previousClose'>;

export interface SplitReading {
    /** 하룻밤에 크게 벌어졌는데 분할인지 가리지 못한 종목. 이번 틱에는 그 가격으로 판단하지 않는다. */
    hold: ReadonlySet<string>;
    /** 앞 장이 끝날 무렵 우리가 본 가격(분할을 반영한 지금 기준). */
    priorClose: ReadonlyMap<string, number>;
}
export const NO_SPLITS: SplitReading = { hold: new Set(), priorClose: new Map() };

const dayAfter = (at: Date, days: number) => etDateOf(new Date(at.getTime() + days * DAY_MS));
const recentSplits = (db: Db, now: Date) =>
    splitsAppliedSince(db, new Date(now.getTime() - BROKER_LAG_DAYS * DAY_MS));
const recentSplit = async (db: Db, symbol: string, now: Date) =>
    (await recentSplits(db, now)).find((s) => s.symbol === symbol);
/** 주식 수가 바뀌는 분할인가. 분사는 가격만 내린다. */
const changesShares = (split: AppliedSplit) => Number(split.shareFactor) !== 1;

/** 그날의 첫 장(데이장)이 여는 시각: 전날 20:00(ET). */
const dayStart = (day: Date) => etDayStart(day).getTime() - 4 * HOUR_MS;
const listedStart = (s: StockSplit) => dayStart(new Date(`${s.date}T17:00:00Z`));

/** 바로 앞 장에서 본 가격인가. */
const isLastSession = (at: Date, now: Date) => etDateOf(nextSession(at, 'open')) === etDateOf(now);
/** 바로 앞 장의 끝 무렵에 본 가격인가. */
const isPriorClose = (at: Date, now: Date) =>
    minutesUntilUsMarketClose(at, etMinutesOfDay(at)) <= NEAR_CLOSE_MINUTES &&
    isLastSession(at, now);

/**
 * 마지막으로 본 가격과 오늘 가격이 벌어진 까닭. 분할이 아니면 null, 가릴 수 없으면 'unsure'다.
 *
 * 마지막으로 본 날 뒤로 오늘까지 적힌 분할만 믿는다. 그 앞으로 적힌 것은 대개 이미 지난 일이고 내일로 적힌 것은 아직 오지
 * 않았다. 그것까지 받으면 분할 전날이나 며칠 뒤의 진짜 폭락이 분할로 읽혀 손절이 멈춘다. 날짜만 다르게 적힌 것이면 공급자의
 * 전일 종가도 새 기준으로 온다. 다만 첫 체결 뒤에 늦게 바뀌므로, 우리가 이미 반영한 분할이 아니면 그때까지는 가릴 수 없다.
 */
async function explain(
    db: Db,
    symbol: string,
    mark: PriceMark,
    { price, previousClose }: { price: number; previousClose?: number | null },
    now: Date,
    listed: Promise<StockSplit[]>,
): Promise<StockSplit | 'unsure' | null> {
    try {
        const near = (await listed).filter(
            (s) =>
                s.date >= dayAfter(mark.at, -LISTED_EARLY_DAYS) &&
                s.date <= dayAfter(now, LISTED_LATE_DAYS),
        );
        /** 전일 종가까지 새 기준으로 와 있으면 날짜만 다르게 적힌 것이다. */
        const certain = (before: number | null | undefined) =>
            splitBehind(
                mark.price,
                price,
                near.filter(
                    (s) =>
                        (s.date > etDateOf(mark.at) && s.date <= etDateOf(now)) ||
                        (before != null && splitBehind(mark.price, before, [s]) != null),
                ),
            );
        const split = certain(previousClose);
        if (split || !splitBehind(mark.price, price, near)) return split;
        // 분할 당일에 전일 종가를 바꿔 주는 것을 확인한 곳은 FMP뿐이다. 증권사의 것이 늦으면 진짜 폭락으로 읽혀 손절이 나간다.
        const { previousClose: adjusted } = await fetchLivePriceDetail(symbol, { log: false });
        return (
            certain(adjusted) ?? ((await recentSplit(db, symbol, now)) ? null : ('unsure' as const))
        );
    } catch (err) {
        console.warn('[splits] 분할인지 확인하지 못함', symbol, String(err));
        return 'unsure';
    }
}

const titleOf = (symbol: string, split: StockSplit) => `${symbol} ${splitName(split)}`;
const usd = (n: number) => `$${n.toFixed(2)}`;

/** 무엇을 바꿨는지 메일로 알린다. 못 보내도 장부는 이미 바뀌었으니 기록만 남긴다. */
async function tell(db: Db, title: string, lines: string[]): Promise<void> {
    if (lines.length === 0) return;
    try {
        const email = (await getNotificationConfig(db)).find((n) => n.channel === 'email');
        await createEmailDispatcher({
            gate: makeEmailGate(email),
            to: email?.target,
            enqueue: (row) => enqueueNotification(db, row),
            digestHour: await readDigestHour(db),
        }).notifyError(`분할 반영: ${title}`, lines.join('\n'));
    } catch (err) {
        console.error('[splits] 분할 알림 실패', title, err);
    }
}

/** 분할을 장부에 반영한다. 메일에 적을 문장을 돌려준다. 이미 반영한 분할이면 null이다. */
async function reflect(
    db: Db,
    symbol: string,
    split: StockSplit,
    effectiveAt: Date,
    seenAt: Date | null,
): Promise<{ id: number; lines: string[] } | null> {
    const factors = { priceFactor: priceFactor(split), shareFactor: shareFactor(split) };
    const name = splitName(split);
    const applied = await applyStockSplit(db, {
        symbol,
        ...split,
        ...factors,
        name,
        effectiveAt,
        opensAt: nextSession(effectiveAt, 'open'),
        seenAt,
    });
    if (!applied) return null;
    console.warn('[splits] 분할을 장부에 반영했다', { symbol, name, ...applied });
    if (configuredBrokers().includes('paper')) {
        // shortcut: 이 저장이 실패하면 가상 계좌의 보유는 옛 수량으로 남고, 분할 뒤 알아보기 전에 산 가상 주식도 함께 늘어난다.
        // 가짜 돈이라 그대로 둔다. 가상 계좌의 손익을 근거로 쓰게 되면 체결마다 시각을 보고 다시 계산한다.
        await splitPaperHolding(symbol, factors.priceFactor, factors.shareFactor).catch((err) =>
            console.error('[splits] 가상 계좌 반영 실패', symbol, err),
        );
    }
    const { positions, orders } = applied;
    const lines = positions.map(({ broker, from, to }) => {
        const stop =
            from.stopPrice == null || to.stopPrice == null
                ? ''
                : `, 재난 손절 ${usd(from.stopPrice)} → ${usd(to.stopPrice)}`;
        return `${broker} 봇 포지션: ${from.quantity}주 → ${to.quantity}주, 평단 ${usd(from.avgPrice)} → ${usd(to.avgPrice)}${stop}`;
    });
    if (orders.changed > 0) lines.push(`가격과 수량을 바꾼 예약: ${orders.changed}건`);
    if (orders.canceled > 0) lines.push(`취소한 예약: ${orders.canceled}건`);
    if (lines.length > 0 && factors.shareFactor !== 1) {
        lines.push('증권사가 새 수량을 반영하기 전에는 이 종목을 팔지 않습니다.');
    }
    return { id: applied.id, lines };
}

/**
 * 오늘 장의 시세로 분할을 알아보고 반영한다. 포지션이나 예약을 이 시세로 판단하기 **전에** 부르고, 부른 뒤에 장부를 다시 읽는다
 * (다른 크론이 먼저 반영했을 수 있다). 정규장이 열려 있을 때, 어제 시각의 시세까지 거르지 않고 넘긴다.
 */
export async function settleSplits(
    db: Db,
    quotes: ReadonlyMap<string, Quote | null>,
    now: Date,
): Promise<SplitReading> {
    const openedAt = regularSession(now).start;
    const early = now.getTime() < openedAt + HOLD_MS;
    const marks = await getPriceMarks(db, [...quotes.keys()]);
    const hold = new Set<string>();
    const priorClose = new Map<string, number>();
    const seen = new Map<string, PriceMark>();
    const mails: Array<[title: string, lines: string[]]> = [];
    // 분할은 장과 장 사이에만 일어난다. 오늘 이미 본 종목은 견주지 않는다.
    const isNew = (mark: PriceMark | undefined) => !mark || mark.at.getTime() < openedAt;
    // 밤사이 크게 벌어진 종목의 목록은 한꺼번에 묻는다. 차례로 기다리면 나머지 종목의 손절이 그만큼씩 늦는다.
    const lists = new Map<string, Promise<StockSplit[]>>();
    for (const [symbol, q] of quotes) {
        const mark = marks.get(symbol);
        const isToday = q?.price != null && q.at != null && q.at >= openedAt;
        if (!isToday || !mark || !isNew(mark) || !isJump(mark.price, q.price!)) continue;
        const list = listedSplits(symbol);
        list.catch(() => {});
        lists.set(symbol, list);
    }
    for (const [symbol, q] of quotes) {
        if (q?.price == null) continue;
        const { price, previousClose } = q;
        let mark = marks.get(symbol);
        if (q.at == null || q.at < openedAt) {
            // 오늘 체결이 아닌데 우리가 본 가격과 크게 다르면, 공급자가 첫 체결 전에 새 기준으로 바꿔 놓은 것이다. 거래가 없었으니
            // 진짜로 움직였을 수 없어 첫 체결까지 기다린다. 시각을 모르는 시세는 거래가 있었는지 알 수 없어 30분까지만 기다린다.
            if (mark && isJump(mark.price, price) && (early || q.at != null)) hold.add(symbol);
            continue;
        }
        let prior = mark?.priorClose ?? null;
        if (isNew(mark)) {
            const listed = lists.get(symbol);
            if (mark && listed) {
                const split = await explain(
                    db,
                    symbol,
                    mark,
                    { price, previousClose },
                    now,
                    listed,
                );
                if (split === 'unsure' && early) {
                    hold.add(symbol);
                    continue;
                }
                if (split && split !== 'unsure') {
                    // 앞 장까지 옛 가격이었으면 오늘부터다. 오래 보지 못한 종목은 목록의 날짜를 따른다.
                    const today = dayStart(now);
                    const start = isLastSession(mark.at, now)
                        ? today
                        : Math.min(listedStart(split), today);
                    const effectiveAt = new Date(Math.max(start, mark.at.getTime()));
                    try {
                        const applied = await reflect(db, symbol, split, effectiveAt, mark.at);
                        if (applied) mails.push([titleOf(symbol, split), applied.lines]);
                        // 다른 크론이 먼저 반영했으면 적어 둔 가격이 오늘 것일 수도 있다.
                        mark = (await getPriceMarks(db, [symbol])).get(symbol);
                    } catch (err) {
                        // 분할은 확실한데 장부를 고치지 못했다. 옛 손절가로 판단하면 헛손절이다.
                        console.error('[splits] 분할 반영 실패', symbol, err);
                        hold.add(symbol);
                        continue;
                    }
                }
            }
            if (mark && mark.at.getTime() >= openedAt) prior = mark.priorClose;
            else prior = mark && isPriorClose(mark.at, now) ? mark.price : null;
        }
        if (prior != null) priorClose.set(symbol, prior);
        seen.set(symbol, { symbol, price, at: new Date(q.at), priorClose: prior });
    }
    // 여러 크론이 같은 순서로 적어야 서로 기다리다 멈추지 않는다. 못 적어도 여기까지 가린 것은 돌려준다.
    await setPriceMarks(
        db,
        [...seen.values()].sort((a, b) => (a.symbol < b.symbol ? -1 : 1)),
    ).catch((err) => console.error('[splits] 가격을 적지 못함', err));
    for (const [title, lines] of mails) await tell(db, title, lines);
    return { hold, priorClose };
}

/**
 * 공급자의 전일 종가와 앞 장의 끝에 우리가 본 가격이 크게 다르면 어느 하나는 기준이 다르거나 틀렸다(분할 당일, 하지 않은 분할을
 * 과거 가격에 반영했다, 어제 마지막 시세가 깨졌다). 지금 가격에 가까운 쪽을 쓴다.
 */
export const withPriorClose = <Q extends { price?: number | null; previousClose?: number | null }>(
    quote: Q,
    prior: number | undefined,
): Q =>
    prior != null &&
    quote.price != null &&
    quote.previousClose != null &&
    isJump(prior, quote.previousClose) &&
    nearer(quote.price, quote.previousClose, prior)
        ? { ...quote, previousClose: prior }
        : quote;

/**
 * 예약을 건 종목의 마지막 정규장 가격을 적어 둔다. 밤에 건 예약이 다음 날 분할을 만나도 견줄 가격이 있어야 한다. 장중에는 예약
 * 감시가 매분 적는다.
 */
export async function markPrice(db: Db, symbol: string, quote: Quote): Promise<void> {
    const { price, at, previousClose } = quote;
    if (price == null || at == null || isEtRegularSessionOpen(new Date())) return;
    // 첫 체결 전에 새 기준으로 바뀌어 온 가격일 수 있다. 하루에 그만큼 움직인 종목과 가를 수 없어 적지 않는다.
    if (previousClose == null || isJump(previousClose, price)) return;
    const mark = (await getPriceMarks(db, [symbol])).get(symbol);
    if (mark && etDateOf(mark.at) >= etDateOf(new Date(at))) return;
    await setPriceMarks(db, [{ symbol, price, at: new Date(at), priorClose: null }]);
}

const holdingOf = (holdings: readonly BrokerHoldingLike[], symbol: string) =>
    holdings.find((h) => h.symbol.toUpperCase() === symbol && isUsHolding(h));

/**
 * 이 보유가 아직 나누기 전의 것인가. `before`는 분할 앞의 마지막 대조, `ledger`는 지금 장부의 수량이다.
 *
 * 앱에서 사고판 것까지 더해 수량이 맞으면 나눈 것이다. 맞지 않으면 앱 밖에서 사고판 것이 있다: 팔아도 그대로인 평단으로 가른다.
 * 앱에서 더 샀으면 평단이 섞이니 수량이 가까운 쪽으로 본다.
 */
function isUnsplit(
    before: HeldThen,
    holding: BrokerHoldingLike | undefined,
    ledger: number,
    factor: number,
): boolean {
    // 하나도 없으면 새 주식으로 바꾸는 중일 수 있다.
    if (!holding || holding.quantity <= 0) return true;
    const traded = ledger - before.ledger * factor;
    const split = before.quantity * factor + traded;
    // 나누어떨어지지 않는 몫은 증권사가 현금으로 준다. 몇 주뿐이면 옛 수량과도 한 주 안이라 이것으로는 모른다.
    const fits = (quantity: number) => Math.abs(holding.quantity - quantity) < 1;
    if (fits(split) && !fits(before.quantity)) return false;
    // 봇 몫과 내 몫에서 따로 버린 소수 때문에, 사고판 것이 없어도 두 주까지 어긋난다.
    return Math.abs(traded) < 2 && before.avgPrice > 0 && holding.avgPrice > 0
        ? nearer(holding.avgPrice, before.avgPrice / factor, before.avgPrice)
        : nearer(holding.quantity, split, before.quantity + traded);
}

/**
 * 증권사의 수량이 장부에서 분할만큼 바뀌었으면 반영한다. 그 계좌의 컨텍스트에서, 보유를 장부와 견주기 **전에** 부른다.
 *
 * 돌려주는 것은 장부에는 반영했는데 이 증권사가 아직 반영하지 않은 종목이다. 그 수량은 나누기 전의 것이라 불일치로 알리지도,
 * 장부를 거기에 맞추지도, 그것을 팔지도 않는다.
 *
 * `only`를 주면 그 종목만 본다. 파는 길이다: 상관없는 종목 때문에 늦어지면 안 되고, 분할일 수 있는데 목록을 읽지 못했으면 던진다.
 */
export async function settleSplitsByHoldings(
    db: Db,
    holdings: readonly BrokerHoldingLike[],
    now: Date,
    only?: string,
): Promise<ReadonlySet<string>> {
    const simulated =
        ((await getConfigValue<string>(db, 'trading_mode')) ?? 'dry_run') === 'dry_run';
    // `dry_run`의 포지션은 모의라 계좌에 없다.
    const open = simulated ? [] : await getOpenPositions(db);
    const manual = await getManualShares(db);
    const botOf = (symbol: string) => open.find((p) => p.symbol === symbol);
    const ledger = new Map([...manual].flatMap(([s, { net }]) => (net > 0 ? [[s, net]] : [])));
    for (const p of open) ledger.set(p.symbol, (ledger.get(p.symbol) ?? 0) + p.quantity);
    const wanted = (symbol: string) => !only || symbol === only;
    const recent = (await recentSplits(db, now)).filter(changesShares);
    const behind = new Set<string>();
    for (const { id, symbol, effectiveAt, shareFactor: factor, settledBrokers } of recent) {
        // 한 번 새 수량을 본 증권사면, 그 뒤의 차이는 분할 때문이 아니다.
        if (!wanted(symbol) || settledBrokers.includes(activeBroker())) continue;
        // 장부와 견주지 않는다. 앱 밖에서 사고판 주식은 장부에 없다. 견줄 기록이 없으면 아직이라고 하지 않는다: 모르는 채로
        // 손절을 며칠씩 막을 수는 없다(루트 원칙 7).
        const before = (await heldBefore(db, effectiveAt))?.held[symbol];
        const holding = holdingOf(holdings, symbol);
        if (
            before &&
            before.quantity > 0 &&
            isUnsplit(
                before,
                holding,
                (botOf(symbol)?.quantity ?? 0) + (manual.get(symbol)?.flow ?? 0),
                Number(factor),
            )
        ) {
            behind.add(symbol);
        } else {
            await markBrokerSettled(db, id);
        }
    }
    for (const [symbol, quantity] of ledger) {
        if (!wanted(symbol) || recent.some((s) => s.symbol === symbol)) continue;
        const holding = holdingOf(holdings, symbol);
        const held = holding?.quantity ?? 0;
        if (!holding || held <= 0 || !isJump(quantity, held)) continue;
        const bot = botOf(symbol);
        const mark = (await getPriceMarks(db, [symbol])).get(symbol);
        /** 증권사의 평단도 이만큼 바뀌었는가. 증권사 앱에서 더 산 것이면 평단은 그대로다. 봇의 주식이 없으면 모른다. */
        const repriced = (factor: number) =>
            bot && holding.avgPrice > 0
                ? nearer(holding.avgPrice, Number(bot.avgPrice), Number(bot.avgPrice) * factor)
                : undefined;
        /** 이미 시작한 분할인가. */
        const started = (s: StockSplit) => {
            const changed = repriced(priceFactor(s));
            if (changed === undefined) return listedStart(s) <= now.getTime();
            const upTo = isEtRegularSessionOpen(now) ? now : nextSession(now, 'open');
            return changed && s.date <= etDateOf(upTo);
        };
        /**
         * 적힌 날의 장을 보았는데 가격이 벌어지지 않았으면 날짜가 하루 이른 것일 수 있다. 그러면 새 기준이 언제 시작되는지 모르니,
         * 다음 장이 열려 가격으로 알아볼 때까지 둔다.
         */
        const dated = (s: StockSplit) =>
            !mark ||
            etDateOf(mark.at) !== s.date ||
            (mark.priorClose != null && splitBehind(mark.priorClose, mark.price, [s]) != null);
        const listed = await fetchStockSplits(symbol).catch((err) => {
            if (only && repriced(quantity / held)) throw err;
            // 목록을 못 읽었으면 지금까지처럼 수량 불일치로 남는다.
            return [];
        });
        // 이틀에 겹쳐 적혀 있으면 나중 것이 맞다.
        const begun = listed
            .filter(
                (s) =>
                    s.date >= dayAfter(now, -BROKER_LAG_DAYS) &&
                    shareFactor(s) !== 1 &&
                    started(s) &&
                    dated(s),
            )
            .sort((a, b) => (a.date < b.date ? 1 : -1));
        const split = begun.find(
            (s) =>
                // 나누어떨어지지 않는 몫은 증권사가 현금으로 준다.
                Math.abs(quantity * shareFactor(s) - held) < (s.denominator === 1 ? 0.01 : 1.01),
        );
        if (!split) {
            // 평단은 새 기준인데 수량이 맞지 않는다: 앱 밖에서 산 주식이 섞여 있다. 장이 열려 가격으로 알 때까지, 몇 주가 봇의
            // 것인지 셀 수 없다.
            if (only && bot && begun.length > 0) throw new Error(MIXED_SPLIT);
            continue;
        }
        const effectiveAt = new Date(listedStart(split));
        const seenAt = mark && mark.at < effectiveAt ? mark.at : null;
        const applied = await reflect(db, symbol, split, effectiveAt, seenAt);
        if (!applied) continue;
        await markBrokerSettled(db, applied.id);
        await tell(db, titleOf(symbol, split), applied.lines);
    }
    return behind;
}

const MIXED_SPLIT =
    '주식 분할이 반영되는 중이라 봇의 주식과 가를 수 없습니다. 장이 열린 뒤 다시 시도하세요';
/** 장부에 반영한 분할을 증권사가 아직 반영하지 않아 팔 수 없을 때 하는 말. */
export const AWAITING_SPLIT = '증권사가 아직 주식 분할을 반영하지 않았습니다.';

/**
 * 장부에 반영한 분할을 이 계좌의 증권사가 아직 반영하지 않았는가. 그동안 증권사의 1주는 나누기 전의 1주라, 새 가격에 팔면 안
 * 되고 수량을 장부와 견줄 수도 없다. 증권사가 먼저 반영한 분할이면 여기서 장부에 반영한다.
 *
 * 최근에 나눈 종목이 아니면 증권사에 묻지 않는다. 봇의 주식과 섞여 있으면(`mixed`) 묻는다.
 */
export async function isAwaitingSplit(db: Db, symbol: string, mixed = false): Promise<boolean> {
    const now = new Date();
    const last = await recentSplit(db, symbol, now);
    const recent = last && changesShares(last) ? last : undefined;
    if (recent ? recent.settledBrokers.includes(activeBroker()) : !mixed) return false;
    let holdings: readonly BrokerHoldingLike[];
    try {
        holdings = await getHoldings();
    } catch (err) {
        if (recent) throw err;
        // 나눈 적이 없는 종목의 매도를 보유 조회 한 번의 실패로 막지 않는다.
        console.warn('[splits] 보유를 확인하지 못함', symbol, String(err));
        return false;
    }
    return (await settleSplitsByHoldings(db, holdings, now, symbol)).has(symbol);
}

/** 분할 목록을 읽는 법. 화면은 `quickly`로 묻고, 크론은 FMP가 거절하는 때를 넘겨 다시 묻는다(`listedSplits`). */
type ReadSplits = (symbol: string) => Promise<StockSplit[]>;
const quickly: ReadSplits = (symbol) => withDeadline(fetchStockSplits(symbol), LIST_WAIT_MS);

/** 이 무렵으로 목록에 적혔는데 아직 장부에 반영하지 않은 분할이 있는가. 목록을 못 읽으면 던진다. */
export async function isSplitPending(
    db: Db,
    symbol: string,
    now: Date,
    read: ReadSplits = quickly,
): Promise<boolean> {
    if (await recentSplit(db, symbol, now)) return false;
    const next = isEtRegularSessionOpen(now) ? now : nextSession(now, 'open');
    // 목록의 날짜는 하루 다르기도 하다. 앞 장의 날짜부터 다음 장의 이튿날까지 본다.
    const from = etDateOf(new Date(lastRegularSession(next).start));
    const to = dayAfter(next, LISTED_LATE_DAYS);
    return (await read(symbol)).some(
        (s) => s.date >= from && s.date <= to && isJump(1, priceFactor(s)),
    );
}

/**
 * 정규장이 열리기 전에(데이장, 프리장) 이 종목의 지정가를 내면 안 되는가. 분할은 그날의 데이장부터 새 기준인데, 예약을 새 기준으로 바꾸는 것은
 * 정규장의 첫 체결을 본 뒤다(`settleSplits`). 옛 기준의 가격으로 내면 곧바로 체결될 수 있다.
 *
 * 이 장의 체결이 앞 장에서 우리가 본 가격에서 분할만큼 벌어졌으면 정규장을 기다린다. 가까우면 기준이 그대로인 것이라 목록을 묻지 않는다: FMP가
 * 답하지 않는다고 주문이 밀리면 안 된다. 체결이나 적어 둔 가격이 없으면 이 무렵으로 적힌 분할이 있는지 본다. 읽지 못했으면 던진다.
 */
export async function mayBeSplit(
    db: Db,
    symbol: string,
    now: Date,
    read: ReadSplits = quickly,
): Promise<boolean> {
    const session = sessionAt(now);
    // 애프터장은 정규장과 같은 날이다.
    if (session.kind !== 'day' && session.kind !== 'pre') return false;
    const latest = await extendedPrice(symbol, session);
    // 예약이 걸린 종목의 가격은 장중에 매 분, 밤에 건 것은 걸 때 적는다.
    const mark = (await getPriceMarks(db, [symbol])).get(symbol);
    if (latest && mark && mark.at.getTime() >= lastRegularSession(now).start) {
        return isJump(mark.price, latest.price);
    }
    if (await isSplitPending(db, symbol, now, read)) return true;
    if (!latest) return false;
    const { price: close } = await regularQuote(symbol);
    if (close == null) throw new Error('마지막 종가를 읽지 못했습니다');
    return isJump(close, latest.price);
}

const NEAR_SPLIT = '주식 분할 전후입니다. 예약은 개장 30분 뒤부터 걸거나 고칠 수 있습니다.';

/**
 * 분할 때문에 이 종목의 예약을 받을 수 없으면 그 까닭, 받아도 되면 null.
 *
 * 분할 전 장이 끝나고 다음 장이 열릴 때까지는 화면의 가격과 보유 수량이 **따로** 바뀐다. 그때 정한 "5주, 95달러"는 어느 쪽이 새
 * 기준인지 알 수 없다. 이미 걸려 있는 것은 분할을 반영할 때 함께 바뀐다.
 */
export async function splitRefusal(
    db: Db,
    symbol: string,
    side: string,
    now: Date,
): Promise<string | null> {
    const open = isEtRegularSessionOpen(now);
    try {
        const recent = await recentSplit(db, symbol, now);
        if (recent) {
            if (now < nextSession(recent.effectiveAt, 'open')) return NEAR_SPLIT;
            // 증권사가 아직이면 화면의 보유 수량은 옛것이다.
            return side === 'sell' && (await isAwaitingSplit(db, symbol)) ? AWAITING_SPLIT : null;
        }
        if (open && now.getTime() >= regularSession(now).start + HOLD_MS) return null;
        return (await isSplitPending(db, symbol, now)) ? NEAR_SPLIT : null;
    } catch (err) {
        // 확인 하나가 실패했다고 예약을 못 걸게 하지 않는다. 분할이었으면 증권사에 내기 전에 다시 보고(`mayBeSplit`), 장부에 반영할 때
        // 그 무렵에 정한 예약을 취소하고 알린다.
        console.warn('[splits] 예약을 받아도 되는지 확인하지 못함', symbol, String(err));
        return null;
    }
}
