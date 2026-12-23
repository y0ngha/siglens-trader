import { activeBroker } from '../../lib/broker-context.js';
import { getActiveConditionalOrders, hasPriceExits } from '../../lib/db/conditional-orders.js';
import type { Db } from '../../lib/db/index.js';
import {
    heldBefore,
    HOLDINGS_QTY_EPSILON as EPSILON,
    isUsHolding,
    type BrokerHoldingLike,
    type HeldSnapshot,
    type HeldThen,
} from '../../lib/db/holdings-sync.js';
import {
    getManualNetBySymbol,
    getManualShares,
    getUnresolvedManualOrders,
} from '../../lib/db/manual-orders.js';
import { applyOutsideSales, getBookedSales, type OutsideSale } from '../../lib/db/outside-sales.js';
import { getConfigValue, getOpenPositions, getTrackedTossOrderIds } from '../../lib/db/queries.js';
import { splitsAppliedSince } from '../../lib/db/stock-splits.js';
import { acquireLockDetailed, releaseLock } from '../../lib/lock.js';
import { getHoldings, getSellableQuantity } from '../../lib/trading/account.js';
import { listBrokerOrders } from '../../lib/trading/orders.js';
import type { BrokerOrderSummary } from '../../lib/trading/types.js';
import { brokerKey } from './brokers.js';
import { EXECUTE_LOCK_KEY, unsettledBotSymbols } from './holdings-sync.js';

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
/** 보유가 체결을 조금 늦게 따라올 수 있어, 앞의 대조보다 이만큼 앞선 매도까지 본다. */
const LAG_MS = 30 * MINUTE_MS;
/** 앞의 대조가 이보다 오래됐으면 견주지 않고 지금부터 다시 센다. */
const MAX_GAP_MS = 7 * DAY_MS;
const LOCK_TTL_SEC = 60;

/** KST 달력 날짜 `YYYY-MM-DD`: 증권사 주문 목록의 기준. */
export const kstDate = (d: Date) =>
    new Date(d.getTime() + 9 * 3_600_000).toISOString().slice(0, 10);

/** 이 계좌에 앱에서 직접 산 주식이나 걸어 둔 예약이 있는가. 그것은 `dry_run`에서도 진짜라, 있으면 계좌를 본다. */
export const hasManualStake = async (db: Db) =>
    (await getManualNetBySymbol(db)).size > 0 || (await getActiveConditionalOrders(db)).length > 0;

/** `left`는 아직 장부에 올리지 않은 수량이다. */
type Sell = BrokerOrderSummary & { left: number };

/** 앱이 내지 않은 매도 가운데 `since`(앞의 대조) 뒤로 체결됐고 아직 올리지 않은 것, 최근 것부터. */
async function unbookedSells(db: Db, symbol: string, since: Date, now: Date): Promise<Sell[]> {
    // 목록의 날짜는 낸 날이다. 전날 밤에 걸어 둔 지정가가 오늘 체결되기도 한다.
    const from = kstDate(new Date(since.getTime() - DAY_MS));
    const orders = (await listBrokerOrders(symbol, from, kstDate(now))).filter(
        (o) => o.side === 'SELL' && o.filledQuantity > 0,
    );
    const ids = orders.map((o) => o.orderId);
    const [bot, booked] = await Promise.all([
        getTrackedTossOrderIds(db, ids),
        getBookedSales(db, ids),
    ]);
    const oldest = since.getTime() - LAG_MS;
    const time = (o: BrokerOrderSummary) => (o.filledAt ?? o.orderedAt).getTime();
    return orders
        .filter((o) => !bot.has(o.orderId))
        .map((o) => {
            const { quantity, seen } = booked.get(o.orderId) ?? {
                quantity: 0,
                seen: o.filledQuantity,
            };
            // 오래된 매도는 이미 보유에 나타났다. 다만 올릴 때보다 늘어난 것은 새로 체결된 것이다: 체결 시각은 나눠 체결된 것의 처음
            // 것일 수 있다. 메리츠의 당일 목록에는 시각이 아예 없다.
            const recent = !o.filledAt || o.filledAt.getTime() >= oldest;
            return { ...o, left: o.filledQuantity - (recent ? quantity : seen) };
        })
        .filter((o) => o.left > EPSILON)
        .sort((a, b) => time(b) - time(a));
}

/** 빠져나간 `gone`주를 최근의 매도부터 채운다. 그 가운데 `mine`주가 앱에서 산 몫이다. */
function allot(sells: readonly Sell[], gone: number, mine: number, since: Date): OutsideSale[] {
    const sales: OutsideSale[] = [];
    for (const { orderId, left, filledQuantity, avgFilledPrice, ...o } of sells) {
        if (gone < EPSILON) break;
        const quantity = Math.ceil(Math.min(left, gone) - EPSILON);
        const fromMine = Math.min(mine, quantity);
        gone -= left;
        mine -= fromMine;
        sales.push({
            orderId,
            quantity,
            mine: fromMine,
            filled: filledQuantity,
            price: avgFilledPrice,
            // 시각을 모르면, 앞의 대조 때까지는 팔지 않은 것이다.
            soldAt: o.filledAt ?? (o.orderedAt > since ? o.orderedAt : since),
        });
    }
    return sales;
}

/**
 * 결말이 나지 않은 봇 주문이나, 번호를 아직 받지 못한 수동 주문이 있는 종목. 보유와 장부 가운데 한쪽만 움직였을 수 있고, 증권사
 * 목록에는 앱 밖의 주문처럼 보인다.
 */
const inFlight = async (db: Db) =>
    new Set([
        ...(await unsettledBotSymbols(db)),
        ...(await getUnresolvedManualOrders(db))
            .filter((o) => !o.brokerOrderId)
            .map((o) => o.symbol),
    ]);

/** 지금 계좌에 있는 이 종목의 수량. 보유 목록이 잠깐 비어 올 수 있어, 매도 가능 수량까지 묻고 많은 쪽을 믿는다. */
async function sharesNow(symbol: string): Promise<number> {
    const [holdings, sellable] = await Promise.all([
        getHoldings(),
        getSellableQuantity(symbol).catch(() => null),
    ]);
    const row = holdings.find((h) => isUsHolding(h) && h.symbol.toUpperCase() === symbol);
    return Math.max(row?.quantity ?? 0, sellable ?? 0);
}

/** 매매 크론이 포지션을 보고 파는 사이에 장부를 바꾸지 않는다. 락을 못 잡으면 하지 않고 null이다. */
async function underExecuteLock<T>(fn: () => Promise<T>): Promise<T | null> {
    const key = brokerKey(EXECUTE_LOCK_KEY);
    const { token } = await acquireLockDetailed(key, LOCK_TTL_SEC);
    if (!token) return null;
    try {
        return await fn();
    } finally {
        await releaseLock(key, token).catch(() => {});
    }
}

/**
 * 증권사 앱에서 판 주식을 장부에 맞춘다: 봇 포지션을 줄이거나 닫고, 앱에서 산 몫을 줄이고, 내 주식이 남지 않은 종목의 손절과 익절을
 * 취소한다. 그 계좌의 컨텍스트에서, 보유를 장부와 견주기 **전에** 부른다.
 *
 * 앞의 대조 뒤로 **보유가 준 만큼에서 장부가 준 만큼을 빼면** 앱 밖에서 빠져나간 수량이다. 그것이 증권사의 주문 목록에 있는, 앱이
 * 내지 않은 매도 체결로 모두 설명될 때만 고친다. 보유 조회가 잠깐 비어 왔거나 분할, 종목 변경으로 사라진 것을 "팔았다"로 읽으면
 * 봇이 가진 주식을 잊어 손절이 꺼진다. 설명되지 않으면 앞의 기록을 그대로 넘겨 다음 런이 다시 보고, 그동안은 불일치로 메일이 간다.
 * 한 번 쓴 매도는 내역에 올려 다시 쓰지 않는다.
 *
 * 누구의 주식을 판 것인지는 알 수 없다. 앱 밖에서 산 것, 앱에서 산 것, 봇의 것 차례로 판 것으로 본다. `skip`은 지금 수량을 믿을 수
 * 없는 종목이다(증권사가 분할을 아직 반영하지 않았다, 수동 주문의 결말을 모른다).
 *
 * `lines`는 바꾼 것을 메일에 적을 문장, `held`는 `cron_runs.summary.held`에 남길 기록이다. 남겨야 다음 런이 견준다.
 */
export async function settleOutsideSales(
    db: Db,
    holdings: readonly BrokerHoldingLike[],
    skip: ReadonlySet<string>,
    now: Date,
): Promise<{ lines: string[]; held: HeldSnapshot }> {
    const mode = (await getConfigValue<string>(db, 'trading_mode')) ?? 'dry_run';
    const [positions, manual, last, unsettled] = await Promise.all([
        // `dry_run`의 포지션은 모의라 계좌에 없다.
        mode === 'dry_run' ? [] : getOpenPositions(db),
        getManualShares(db),
        heldBefore(db, now),
        inFlight(db),
    ]);
    const wait = new Set([...skip, ...unsettled]);
    const broker = activeBroker();
    const rows = new Map(holdings.filter(isUsHolding).map((h) => [h.symbol.toUpperCase(), h]));
    const lines: string[] = [];

    /** 앱 밖으로 빠져나간 `gone`주를 장부에 올린다. 남길 기록을 돌려준다: 끝났으면 지금 것, 다음에 다시 볼 것이면 앞의 것이다. */
    const settle = async (
        symbol: string,
        seen: HeldThen,
        then: HeldThen & { at: string },
        gone: number,
    ): Promise<HeldThen> => {
        const position = positions.find((p) => p.symbol === symbol);
        const [bot, mine] = [position?.quantity ?? 0, manual.get(symbol)?.net ?? 0];
        const short = Math.max(0, bot + mine - Math.floor(seen.quantity + EPSILON));
        const since = new Date(then.at);
        // 그사이 분할을 반영했으면 두 기록의 기준이 다르다.
        if ((await splitsAppliedSince(db, since)).some((s) => s.symbol === symbol)) return seen;
        const sells = await unbookedSells(db, symbol, since, now);
        // 판 뒤에 앱에서 산 주식은 그 매도의 것일 수 없다. 체결 시각을 모르면 가리지 못한다.
        const times = sells.map((o) => (o.filledAt ?? now).getTime());
        const lastSale = new Date(Math.max(since.getTime(), ...times));
        const owned = (await getManualShares(db, lastSale)).get(symbol)?.net ?? 0;
        const sold = Math.min(short, Math.ceil(gone - EPSILON));
        // 봇이 가진 것보다 많으면 나머지는 내 몫이다(증권사의 시계가 몇 초 앞설 수 있다).
        const fromBot = Math.min(bot, sold - Math.min(mine, owned, sold));
        const fromMine = sold - fromBot;
        /** 내 주식은 남지 않았는데 손절이나 익절이 걸려 있다. */
        const orphaned =
            seen.quantity - (bot - fromBot) < 1 && (await hasPriceExits(db, broker, symbol));

        // 앱은 정수 주로 센다. 소수로 판 것은 올려서 본다.
        const found = Math.ceil(sells.reduce((sum, o) => sum + o.left, 0) - EPSILON);
        const explained = found > gone - EPSILON;
        // 보유가 그대로면 다시 볼 것이 없다. 보유 동기화로 봇에게 넘겨 장부만 늘었을 뿐이다.
        const dropped = seen.quantity < then.quantity;
        if (!explained && (short > 0 || (orphaned && dropped))) return then;
        if (sells.length === 0) return seen;
        const sales = allot(sells, gone, fromMine, since);
        const change =
            position && fromBot > 0 ? { id: position.id, from: bot, to: bot - fromBot } : null;
        // 판 뒤에 새로 건 것은 둔다.
        const soldAt = Math.max(since.getTime(), ...sales.map((s) => s.soldAt.getTime()));
        const exitsBefore = orphaned ? new Date(soldAt) : null;
        // 고치기 직전에 다시 본다: 목록을 읽는 사이에 앱이 낸 주문이 섞였을 수 있고, 보유가 한 번 비어 왔을 수 있다.
        const apply = async () =>
            (await inFlight(db)).has(symbol) || (await sharesNow(symbol)) > seen.quantity + EPSILON
                ? null
                : applyOutsideSales(db, symbol, sales, change, exitsBefore);
        const canceled = change ? await underExecuteLock(apply) : await apply();
        if (canceled === null) return then;
        if (change) {
            lines.push(`${symbol}: 봇 포지션 ${bot}주 → ${change.to}주 (실현 손익에는 넣지 않음)`);
        }
        if (fromMine > 0) {
            lines.push(`${symbol}: 앱에서 산 주식 ${mine}주 → ${mine - fromMine}주`);
        }
        if (canceled > 0) lines.push(`${symbol}: 남은 손절, 익절 ${canceled}건 취소`);
        return { ...seen, ledger: seen.ledger - sold };
    };

    const held: HeldSnapshot = {};
    const ledger = new Map([...manual].map(([symbol, { flow }]) => [symbol, flow]));
    for (const p of positions) ledger.set(p.symbol, (ledger.get(p.symbol) ?? 0) + p.quantity);
    for (const symbol of new Set([
        ...rows.keys(),
        ...ledger.keys(),
        ...Object.keys(last?.held ?? {}),
    ])) {
        const { quantity = 0, avgPrice = 0 } = rows.get(symbol) ?? {};
        let entry: HeldThen = { quantity, avgPrice, ledger: ledger.get(symbol) ?? 0 };
        if (last) {
            const none: HeldThen = { quantity: 0, avgPrice: 0, ledger: 0 };
            const then = { at: last.at.toISOString(), ...(last.held[symbol] ?? none) };
            const gone = then.quantity - quantity - (then.ledger - entry.ledger);
            /** 앱이 판 것이 보유에 아직 나타나지 않았다. 한 번만 기다린다: 같은 사이에 앱 밖에서 샀을 수도 있다. */
            const late = gone < -EPSILON && entry.ledger < then.ledger && !last.held[symbol]?.at;
            if (now.getTime() - Date.parse(then.at) >= MAX_GAP_MS) {
                // 지금부터 다시 센다.
            } else if (wait.has(symbol) || late) {
                // 보유와 장부가 어긋난 채로 적으면, 다음 런이 재는 차이가 틀어진다.
                entry = then;
            } else if (gone > EPSILON) {
                // 한 종목의 실패가 다른 종목을 막지 않는다. 다음 런이 다시 본다.
                entry = await settle(symbol, entry, then, gone).catch((err) => {
                    console.warn('[outside-sales] 맞추지 못함', symbol, String(err));
                    return then;
                });
            }
        }
        // 넘겨받은 기록은 0주라도 남긴다. 버리면 견줄 시각이 밀려 판 것을 놓친다.
        if (entry.at || entry.quantity > 0 || entry.ledger !== 0) held[symbol] = entry;
    }
    return { lines, held };
}
