import { minutesUntilUsMarketClose } from '@y0ngha/siglens-core';
import { configuredBrokers } from '../../lib/broker-context.js';
import { fetchStockSplits } from '../../lib/data/fmp-splits.js';
import { fetchLivePriceDetail, type LivePriceDetail } from '../../lib/data/live-price.js';
import type { Db } from '../../lib/db/index.js';
import { isUsHolding, type BrokerHoldingLike } from '../../lib/db/holdings-sync.js';
import { getManualNetBySymbol } from '../../lib/db/manual-orders.js';
import {
    enqueueNotification,
    getNotificationConfig,
    getOpenPositions,
} from '../../lib/db/queries.js';
import {
    applyStockSplit,
    getPriceMarks,
    hasRecentSplit,
    setPriceMarks,
    type PriceMark,
    type SplitChanges,
} from '../../lib/db/stock-splits.js';
import { etDateOf, etDayStart, etMinutesOfDay, regularSession } from '../../lib/market-session.js';
import { createEmailDispatcher } from '../../lib/notification/dispatch.js';
import { makeEmailGate } from '../../lib/notification/gate.js';
import {
    isJump,
    priceFactor,
    shareFactor,
    splitBehind,
    splitName,
    type StockSplit,
} from '../../lib/strategy/stock-split.js';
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
const BROKER_LAG_DAYS = 10;
/**
 * 벌어진 까닭을 가릴 수 없는 동안(분할 목록이 안 읽힌다, 날짜가 이르다, 오늘 체결이 아직 없다) 개장 뒤 이만큼은 가격으로 판단하지
 * 않는다. 넘으면 진짜로 움직인 것으로 본다. 그것 때문에 손절을 하루 종일 막을 수는 없다(루트 원칙 7).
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
/** 이때부터 반영한 분할이면 아직 수량을 바꾸지 않은 증권사가 있을 수 있다. */
const lagStart = (now: Date) => new Date(now.getTime() - BROKER_LAG_DAYS * DAY_MS);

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
 * 마지막으로 본 날이나 그 앞으로 적힌 분할은 대개 이미 지난 일이다. 그것까지 받으면 분할 며칠 뒤의 진짜 폭락이 분할로 읽혀
 * 손절이 멈춘다. 날짜만 하루 이르게 적힌 것이면 공급자의 전일 종가도 새 기준으로 온다. 다만 첫 체결 뒤에 늦게 바뀌므로, 우리가
 * 이미 반영한 분할이 아니면 그때까지는 가릴 수 없다.
 */
async function explain(
    db: Db,
    symbol: string,
    mark: PriceMark,
    { price, previousClose }: { price: number; previousClose?: number | null },
    now: Date,
): Promise<StockSplit | 'unsure' | null> {
    let listed: StockSplit[];
    try {
        listed = await fetchStockSplits(symbol);
    } catch (err) {
        console.warn('[splits] 분할 목록 조회 실패', symbol, String(err));
        return 'unsure';
    }
    const near = listed.filter(
        (s) =>
            s.date >= dayAfter(mark.at, -LISTED_EARLY_DAYS) &&
            s.date <= dayAfter(now, LISTED_LATE_DAYS),
    );
    const seenOn = etDateOf(mark.at);
    const certain = near.filter(
        (s) =>
            s.date > seenOn ||
            (previousClose != null && splitBehind(mark.price, previousClose, [s]) != null),
    );
    const split = splitBehind(mark.price, price, certain);
    if (split || !splitBehind(mark.price, price, near)) return split;
    return (await hasRecentSplit(db, symbol, lagStart(now))) ? null : 'unsure';
}

const usd = (n: number) => `$${n.toFixed(2)}`;

async function tell(db: Db, symbol: string, name: string, changes: SplitChanges): Promise<void> {
    const lines = changes.positions.map(({ broker, from, to }) => {
        const stop =
            from.stopPrice == null || to.stopPrice == null
                ? ''
                : `, 재난 손절 ${usd(from.stopPrice)} → ${usd(to.stopPrice)}`;
        return `${broker} 봇 포지션: ${from.quantity}주 → ${to.quantity}주, 평단 ${usd(from.avgPrice)} → ${usd(to.avgPrice)}${stop}`;
    });
    if (changes.orders > 0) lines.push(`가격과 수량을 바꾼 예약: ${changes.orders}건`);
    if (changes.canceled > 0) {
        lines.push(`1주가 되지 않아 취소한 예약: ${changes.canceled}건`);
    }
    if (lines.length === 0) return;
    const email = (await getNotificationConfig(db)).find((n) => n.channel === 'email');
    await createEmailDispatcher({
        gate: makeEmailGate(email),
        to: email?.target,
        enqueue: (row) => enqueueNotification(db, row),
        digestHour: await readDigestHour(db),
    }).notifyError(
        `분할 반영: ${symbol} ${name}`,
        [...lines, '주문은 내지 않았습니다. 증권사의 수량은 하루이틀 늦게 바뀔 수 있습니다.'].join(
            '\n',
        ),
    );
}

async function reflect(
    db: Db,
    symbol: string,
    split: StockSplit,
    effectiveAt: Date,
    before: number | null,
): Promise<void> {
    const name = splitName(split);
    const factors = { priceFactor: priceFactor(split), shareFactor: shareFactor(split) };
    const changes = await applyStockSplit(db, {
        symbol,
        ...split,
        ...factors,
        effectiveAt,
        firstOpenAt: nextSession(effectiveAt, 'open'),
        before,
        name,
    });
    if (!changes) return;
    console.warn('[splits] 분할을 장부에 반영했다', { symbol, name, changes });
    // 장부는 이미 바뀌었다. 뒤의 둘이 실패해도 되돌리지 않는다.
    const after = [
        tell(db, symbol, name, changes),
        ...(configuredBrokers().includes('paper')
            ? [splitPaperHolding(symbol, factors.priceFactor, factors.shareFactor)]
            : []),
    ];
    for (const result of await Promise.allSettled(after)) {
        if (result.status === 'rejected') {
            console.error('[splits] 분할 뒤처리 실패', { symbol, error: String(result.reason) });
        }
    }
}

/**
 * 오늘 장의 시세로 분할을 알아보고 반영한다. 포지션이나 예약을 이 시세로 판단하기 **전에** 부르고, 부른 뒤에 장부를 다시 읽는다
 * (다른 크론이 먼저 반영했을 수 있다). 정규장이 열려 있을 때 부른다.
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
    const next: PriceMark[] = [];
    for (const [symbol, q] of quotes) {
        if (q?.price == null) continue;
        const { price, previousClose } = q;
        let mark = marks.get(symbol);
        if (q.at == null || q.at < openedAt) {
            // 오늘 체결이 아닌데 우리가 본 가격과 크게 다르면, 공급자가 첫 체결 전에 새 기준으로 바꿔 놓은 것이다.
            if (early && mark && isJump(mark.price, price)) hold.add(symbol);
            continue;
        }
        const at = new Date(q.at);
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
                        await reflect(db, symbol, split, effectiveAt, mark.price);
                    } catch (err) {
                        // 분할은 확실한데 장부를 고치지 못했다. 옛 손절가로 판단하면 헛손절이다.
                        console.error('[splits] 분할 반영 실패', symbol, err);
                        hold.add(symbol);
                        continue;
                    }
                    // 다른 크론이 먼저 반영했으면 적어 둔 가격이 오늘 것일 수도 있다.
                    mark = (await getPriceMarks(db, [symbol])).get(symbol);
                }
            }
            if (mark && mark.at.getTime() >= openedAt) prior = mark.priorClose;
            else prior = mark && isPriorClose(mark.at, now) ? mark.price : null;
        }
        if (prior != null) priorClose.set(symbol, prior);
        next.push({ symbol, price, at, priorClose: prior });
    }
    await setPriceMarks(db, next);
    return { hold, priorClose };
}

/**
 * 공급자의 전일 종가가 앞 장의 끝에 우리가 본 가격과 크게 다르면 기준이 다른 것이다: 분할 당일이거나, 하지 않은 분할을 과거
 * 가격에 반영한 것이다. 그때는 우리가 본 가격을 쓴다.
 */
export const withPriorClose = <Q extends { previousClose?: number | null }>(
    quote: Q,
    prior: number | undefined,
): Q =>
    prior != null && quote.previousClose != null && isJump(prior, quote.previousClose)
        ? { ...quote, previousClose: prior }
        : quote;

/** 적어 둔 가격이 없는 종목이면 지금 적는다. 밤에 건 예약이 다음 날 분할을 만나도 견줄 가격이 있어야 한다. */
export async function markPrice(db: Db, symbol: string): Promise<void> {
    if ((await getPriceMarks(db, [symbol])).size > 0) return;
    const { price, at } = await fetchLivePriceDetail(symbol, { log: false });
    if (price == null || at == null) return;
    await setPriceMarks(db, [{ symbol, price, at: new Date(at), priorClose: null }]);
}

/**
 * 증권사의 수량이 장부에서 분할만큼 바뀌었으면 반영한다. 그 계좌의 컨텍스트에서, 보유를 장부와 견주기 **전에** 부른다.
 *
 * 목록이 하루 이르게 적혀 있으면 여기서는 지나친다. 장이 열리면 가격으로 알아본다.
 *
 * 돌려주는 것은 장부에는 반영했는데 이 증권사가 아직 반영하지 않은 종목이다. 수량이 달라도 불일치가 아니니 알리지도 고치지도 않는다.
 */
export async function settleSplitsByHoldings(
    db: Db,
    holdings: readonly BrokerHoldingLike[],
    now: Date,
): Promise<ReadonlySet<string>> {
    const [open, manualNet] = await Promise.all([getOpenPositions(db), getManualNetBySymbol(db)]);
    const ledger = new Map(manualNet);
    for (const p of open) ledger.set(p.symbol, (ledger.get(p.symbol) ?? 0) + p.quantity);
    const lagging = new Set<string>();
    for (const [symbol, quantity] of ledger) {
        const held =
            holdings.find((h) => h.symbol.toUpperCase() === symbol && isUsHolding(h))?.quantity ??
            0;
        if (held <= 0 || !isJump(quantity, held)) continue;
        // 아직 오지 않은 분할은 보지 않는다. 그 전날 증권사 앱에서 두 배로 산 것을 분할로 읽으면 안 된다. 목록을 못 읽었으면
        // 지금까지처럼 수량 불일치로 남는다.
        const listed = (await fetchStockSplits(symbol).catch(() => [])).filter(
            (s) => s.date >= dayAfter(now, -BROKER_LAG_DAYS) && listedStart(s) <= now.getTime(),
        );
        const turnsInto = (s: StockSplit, from: number, to: number) =>
            shareFactor(s) !== 1 &&
            // 나누어떨어지지 않는 몫은 증권사가 현금으로 준다.
            Math.abs(from * shareFactor(s) - to) < (s.denominator === 1 ? 0.01 : 1.01);
        const mark = (await getPriceMarks(db, [symbol])).get(symbol);
        /** 적힌 날의 장을 우리가 보았는가. */
        const watched = (s: StockSplit) => mark != null && etDateOf(mark.at) >= s.date;
        const split = listed.find(
            (s) =>
                turnsInto(s, quantity, held) &&
                // 보았는데 가격이 벌어지지 않았으면 하지 않았거나 이미 지나간 분할이고, 수량은 증권사 앱에서 직접 산 것이다.
                // 벌어졌으면 그날 목록을 읽지 못해 지나친 것이다.
                (!watched(s) ||
                    (mark!.priorClose != null &&
                        splitBehind(mark!.priorClose, mark!.price, [s]) != null)),
        );
        if (split) {
            const before = watched(split) ? mark!.priorClose : mark?.price;
            await reflect(db, symbol, split, new Date(listedStart(split)), before ?? null);
        } else if (
            listed.some((s) => turnsInto(s, held, quantity)) &&
            (await hasRecentSplit(db, symbol, lagStart(now)))
        ) {
            lagging.add(symbol);
        }
    }
    return lagging;
}
