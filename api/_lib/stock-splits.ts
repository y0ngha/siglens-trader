import { isEtRegularSessionOpen, minutesUntilUsMarketClose } from '@y0ngha/siglens-core';
import { activeBroker, configuredBrokers } from '../../lib/broker-context.js';
import { fetchStockSplits } from '../../lib/data/fmp-splits.js';
import type { LivePriceDetail } from '../../lib/data/live-price.js';
import type { ConditionalOrder } from '../../lib/db/conditional-orders.js';
import type { Db } from '../../lib/db/index.js';
import { isUsHolding, type BrokerHoldingLike } from '../../lib/db/holdings-sync.js';
import { getManualNetBySymbol } from '../../lib/db/manual-orders.js';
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
    rescaleOrders,
    setPriceMarks,
    splitsAppliedSince,
    splitsWithOldOrders,
    type AppliedSplit,
    type PriceMark,
} from '../../lib/db/stock-splits.js';
import { etDateOf, etDayStart, etMinutesOfDay, regularSession } from '../../lib/market-session.js';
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
import { readDigestHour } from './digest-hour.js';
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

/** 그날의 첫 장(데이장)이 여는 시각: 전날 20:00(ET). */
const dayStart = (day: Date) => etDayStart(day).getTime() - 4 * HOUR_MS;
const listedStart = (s: StockSplit) => dayStart(new Date(`${s.date}T17:00:00Z`));

/** `at` 앞의 마지막 정규장이 끝난 시각. */
function closeBefore(at: Date): Date {
    for (let days = 1; ; days++) {
        const close = nextSession(new Date(at.getTime() - days * DAY_MS), 'close');
        if (close < at) return close;
    }
}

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
): Promise<StockSplit | 'unsure' | null> {
    try {
        const near = (await fetchStockSplits(symbol)).filter(
            (s) =>
                s.date >= dayAfter(mark.at, -LISTED_EARLY_DAYS) &&
                s.date <= dayAfter(now, LISTED_LATE_DAYS),
        );
        const certain = near.filter(
            (s) =>
                (s.date > etDateOf(mark.at) && s.date <= etDateOf(now)) ||
                (previousClose != null && splitBehind(mark.price, previousClose, [s]) != null),
        );
        const split = splitBehind(mark.price, price, certain);
        if (split || !splitBehind(mark.price, price, near)) return split;
        return (await recentSplit(db, symbol, now)) ? null : 'unsure';
    } catch (err) {
        console.warn('[splits] 분할인지 확인하지 못함', symbol, String(err));
        return 'unsure';
    }
}

const asListed = (split: AppliedSplit): StockSplit => ({
    date: split.splitDate,
    numerator: Number(split.numerator),
    denominator: Number(split.denominator),
});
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

/** 분할을 봇 포지션과 적어 둔 가격에 반영한다. 바꾼 것을 메일에 적을 문장으로 돌려준다. 이미 반영한 분할이면 아무 일도 하지 않는다. */
async function reflect(
    db: Db,
    symbol: string,
    split: StockSplit,
    effectiveAt: Date,
    seenAt: Date | null,
): Promise<string[]> {
    const factors = { priceFactor: priceFactor(split), shareFactor: shareFactor(split) };
    const changes = await applyStockSplit(db, {
        symbol,
        ...split,
        ...factors,
        effectiveAt,
        seenAt,
    });
    if (!changes) return [];
    console.warn('[splits] 분할을 장부에 반영했다', { symbol, name: splitName(split), changes });
    if (configuredBrokers().includes('paper')) {
        // shortcut: 이 저장이 실패하면 가상 계좌의 보유는 옛 수량으로 남고, 분할 뒤 알아보기 전에 산 가상 주식도 함께 늘어난다.
        // 가짜 돈이라 그대로 둔다. 가상 계좌의 손익을 근거로 쓰게 되면 체결마다 시각을 보고 다시 계산한다.
        await splitPaperHolding(symbol, factors.priceFactor, factors.shareFactor).catch((err) =>
            console.error('[splits] 가상 계좌 반영 실패', symbol, err),
        );
    }
    const lines = changes.map(({ broker, from, to }) => {
        const stop =
            from.stopPrice == null || to.stopPrice == null
                ? ''
                : `, 재난 손절 ${usd(from.stopPrice)} → ${usd(to.stopPrice)}`;
        return `${broker} 봇 포지션: ${from.quantity}주 → ${to.quantity}주, 평단 ${usd(from.avgPrice)} → ${usd(to.avgPrice)}${stop}`;
    });
    return lines.length === 0 || factors.shareFactor === 1
        ? lines
        : [...lines, '증권사가 새 수량을 반영하기 전에는 이 종목을 팔지 않습니다.'];
}

/**
 * 반영한 분할의 종목에 걸려 있던 예약을 새 기준으로 바꾼다. 분할마다 한 번, 그 뒤 첫 장에서 한다: 장이 열리기 전에는 화면에 옛
 * 가격이 보일 수 있어, 미리 바꾸면 그 뒤에 건 예약이 옛 기준으로 남는다.
 */
async function settleReservations(
    db: Db,
    split: AppliedSplit,
    price: number,
    priorClose: number | undefined,
): Promise<string[]> {
    const listed = asListed(split);
    const factor = priceFactor(listed);
    // 앞 장의 가격이 아직 옛 기준이면(목록 장애로 늦게 알아본 날) 새 기준으로 바꿔 쓴다.
    const stale = priorClose != null && splitBehind(priorClose, price, [listed]) != null;
    const after = (priorClose ?? price) * (stale ? factor : 1);
    const lastClose = closeBefore(split.effectiveAt);
    const firstOpen = nextSession(split.effectiveAt, 'open');
    const isOld = (order: ConditionalOrder) => {
        const set = order.setAt ?? order.createdAt;
        if (set < lastClose || set >= firstOpen) return set < lastClose;
        // 분할 앞의 장이 끝나고 다음 장이 열리기 전에 걸었다. 화면의 가격이 언제 바뀌었는지는 알 수 없어, 걸 때의 가격으로 가른다.
        return order.refPrice == null
            ? set < split.effectiveAt
            : nearer(Number(order.refPrice), after, after / factor);
    };
    const { changed, canceled } = await rescaleOrders(db, split, factor, splitName(listed), isOld);
    return [
        ...(changed > 0 ? [`가격과 수량을 바꾼 예약: ${changed}건`] : []),
        ...(canceled > 0 ? [`1주가 되지 않아 취소한 예약: ${canceled}건`] : []),
    ];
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
    /** 분할마다 바꾼 것. 포지션과 예약을 한 메일로 알린다. */
    const changed = new Map<string, string[]>();
    for (const [symbol, q] of quotes) {
        if (q?.price == null) continue;
        const { price, previousClose } = q;
        let mark = marks.get(symbol);
        if (q.at == null || q.at < openedAt) {
            // 오늘 체결이 아닌데 우리가 본 가격과 크게 다르면, 공급자가 첫 체결 전에 새 기준으로 바꿔 놓은 것이다.
            if (early && mark && isJump(mark.price, price)) hold.add(symbol);
            continue;
        }
        let prior = mark?.priorClose ?? null;
        // 분할은 장과 장 사이에만 일어난다. 오늘 이미 본 종목은 견주지 않는다.
        if (!mark || mark.at.getTime() < openedAt) {
            if (mark && isJump(mark.price, price)) {
                const split = await explain(db, symbol, mark, { price, previousClose }, now);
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
                        changed.set(
                            titleOf(symbol, split),
                            await reflect(db, symbol, split, effectiveAt, mark.at),
                        );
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
    const unsettled = await splitsWithOldOrders(db, new Date(openedAt)).catch((err) => {
        console.error('[splits] 예약을 바꿀 분할을 읽지 못함', err);
        return [];
    });
    for (const split of unsettled) {
        const today = seen.get(split.symbol);
        if (!today) continue;
        try {
            const title = titleOf(split.symbol, asListed(split));
            changed.set(title, [
                ...(changed.get(title) ?? []),
                ...(await settleReservations(db, split, today.price, priorClose.get(split.symbol))),
            ]);
        } catch (err) {
            console.error('[splits] 예약 반영 실패', split.symbol, err);
            hold.add(split.symbol);
        }
    }
    // 여러 크론이 같은 순서로 적어야 서로 기다리다 멈추지 않는다. 못 적어도 여기까지 가린 것은 돌려준다.
    await setPriceMarks(
        db,
        [...seen.values()].sort((a, b) => (a.symbol < b.symbol ? -1 : 1)),
    ).catch((err) => console.error('[splits] 가격을 적지 못함', err));
    for (const [title, lines] of changed) await tell(db, title, lines);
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

/**
 * 증권사의 수량이 장부에서 분할만큼 바뀌었으면 반영한다. 그 계좌의 컨텍스트에서, 보유를 장부와 견주기 **전에** 부른다.
 *
 * 돌려주는 것은 장부에는 반영했는데 이 증권사가 아직 반영하지 않은 종목이다. 그 수량은 나누기 전의 것이라 불일치로 알리지도,
 * 장부를 거기에 맞추지도, 그것을 팔지도 않는다.
 */
export async function settleSplitsByHoldings(
    db: Db,
    holdings: readonly BrokerHoldingLike[],
    now: Date,
): Promise<ReadonlySet<string>> {
    const simulated =
        ((await getConfigValue<string>(db, 'trading_mode')) ?? 'dry_run') === 'dry_run';
    // `dry_run`의 포지션은 모의라 계좌에 없다.
    const open = simulated ? [] : await getOpenPositions(db);
    const ledger = new Map(await getManualNetBySymbol(db));
    for (const p of open) ledger.set(p.symbol, (ledger.get(p.symbol) ?? 0) + p.quantity);
    const recent = await recentSplits(db, now);
    const lagging = new Set<string>();
    for (const [symbol, quantity] of ledger) {
        const holding = holdings.find((h) => h.symbol.toUpperCase() === symbol && isUsHolding(h));
        const held = holding?.quantity ?? 0;
        const done = recent.find((s) => s.symbol === symbol && Number(s.shareFactor) !== 1);
        if (done) {
            // 한 번 새 수량을 본 증권사면, 그 뒤의 차이는 앱 밖에서 판 것이다.
            if (done.settledBrokers.includes(activeBroker())) continue;
            // 나누기 전의 수량에 더 가까우면 아직이다. 하나도 없으면 새 주식으로 바꾸는 중일 수 있다.
            const before = quantity / Number(done.shareFactor);
            if (held <= 0 || nearer(held, quantity, before)) lagging.add(symbol);
            else await markBrokerSettled(db, done.id);
            continue;
        }
        if (!holding || held <= 0 || !isJump(quantity, held)) continue;
        const bot = open.find((p) => p.symbol === symbol);
        const mark = (await getPriceMarks(db, [symbol])).get(symbol);
        /** 이미 시작한 분할인가. 봇의 주식이면 증권사의 평단으로 안다: 증권사 앱에서 더 산 것이면 평단은 그대로다. */
        const started = (s: StockSplit) => {
            if (!bot || !(holding.avgPrice > 0)) return listedStart(s) <= now.getTime();
            const avg = Number(bot.avgPrice);
            const upTo = isEtRegularSessionOpen(now) ? now : nextSession(now, 'open');
            return s.date <= etDateOf(upTo) && nearer(holding.avgPrice, avg, avg * priceFactor(s));
        };
        /**
         * 적힌 날의 장을 보았는데 가격이 벌어지지 않았으면 날짜가 하루 이른 것일 수 있다. 그러면 새 기준이 언제 시작되는지 모르니,
         * 다음 장이 열려 가격으로 알아볼 때까지 둔다.
         */
        const dated = (s: StockSplit) =>
            !mark ||
            etDateOf(mark.at) !== s.date ||
            (mark.priorClose != null && splitBehind(mark.priorClose, mark.price, [s]) != null);
        // 목록을 못 읽었으면 지금까지처럼 수량 불일치로 남는다. 이틀에 겹쳐 적혀 있으면 나중 것이 맞다.
        const listed = await fetchStockSplits(symbol).catch(() => []);
        const split = listed
            .sort((a, b) => (a.date < b.date ? 1 : -1))
            .find(
                (s) =>
                    s.date >= dayAfter(now, -BROKER_LAG_DAYS) &&
                    shareFactor(s) !== 1 &&
                    // 나누어떨어지지 않는 몫은 증권사가 현금으로 준다.
                    Math.abs(quantity * shareFactor(s) - held) <
                        (s.denominator === 1 ? 0.01 : 1.01) &&
                    started(s) &&
                    dated(s),
            );
        if (!split) continue;
        const effectiveAt = new Date(listedStart(split));
        const seenAt = mark && mark.at < effectiveAt ? mark.at : null;
        await tell(
            db,
            titleOf(symbol, split),
            await reflect(db, symbol, split, effectiveAt, seenAt),
        );
    }
    return lagging;
}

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
    const recent = await recentSplit(db, symbol, now);
    if (!recent && !mixed) return false;
    try {
        return (await settleSplitsByHoldings(db, await getHoldings(), now)).has(symbol);
    } catch (err) {
        if (recent) throw err;
        // 나눈 적이 없는 종목의 매도를 보유 조회 한 번의 실패로 막지 않는다.
        console.warn('[splits] 보유를 확인하지 못함', symbol, String(err));
        return false;
    }
}
