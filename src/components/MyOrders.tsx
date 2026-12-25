import { Fragment, useEffect, useRef, useState } from 'react';
import {
    useMutation,
    useMutationState,
    useQueryClient,
    type QueryClient,
} from '@tanstack/react-query';
import {
    api,
    ApiError,
    brokerLabel,
    type Account,
    type AccountHolding,
    type BrokerReservation,
    type ConditionalOrder,
    type ManualOrder,
    type OutsideOrder,
    type OutsideOrders,
} from '@/lib/api';
import { PriceField } from '@/components/PriceField';
import { Row, Stepper } from '@/components/Stepper';
import {
    dropOrder,
    dropOutside,
    dropReservation,
    putOrder,
    putReservation,
    refreshMine,
    TRADING,
} from '@/lib/refresh';
import { APPEAR_MS, useConfirm } from '@/lib/useConfirm';
import { FIRST_PAGE, useConditions, useManualOrders, useOutsideOrders } from '@/lib/useMyOrders';
import { isOldQuote, useQuote, useStale } from '@/lib/useQuote';
import {
    briefReservation,
    brokerReservationText,
    describeExits,
    describeReservation,
    endedText,
    errorText,
    exitsOf,
    goesAsLimit,
    hasNoStop,
    isLiveOrder,
    isMet,
    isNoAnswer,
    myAvgPrice,
    myShare,
    orderStatus,
    outsideOrderText,
    pricePresets,
    priceRole,
    priceText,
    reasonText,
    recentEvents,
    reservationName,
    reservationOf,
    reservedAction,
    restsAtBroker,
    shortDateTime,
    sideLabel,
    sideTone,
    signed,
    signedUsd,
    stopFallsShort,
    tone,
    untilText,
    usd,
    whereText,
    withoutReserved,
    type Side,
} from '@/lib/trade';

const ALL = 200;

export type ListTab = 'open' | 'holdings' | 'history';

/**
 * 대기, 보유, 내역. 대기 주문과 예약은 여기서 바로 고치고 취소한다. 대기에는 증권사 앱에서 낸 주문도 있다.
 *
 * 대기와 내역은 모든 계좌의 것이고(행에 계좌 이름이 있다), 보유는 고른 계좌의 것이다.
 */
export function MyOrders({
    account,
    accounts = [account],
    chosenTab,
    onTab,
    onPick,
    onLate,
}: {
    account: Account;
    /** 모든 계좌. 예약에 팔 주식이 남아 있는지 본다. */
    accounts?: Account[];
    /** 아직 고르지 않았으면 null. 대기 주문이 있으면 대기, 없으면 보유를 보여준다. */
    chosenTab: ListTab | null;
    onTab: (tab: ListTab) => void;
    /** 그 계좌에서 그 종목을 연다. */
    onPick: (symbol: string, broker: string) => void;
    onLate?: LateNotice;
}) {
    const [limit, setLimit] = useState(FIRST_PAGE);
    const orders = useManualOrders(limit);
    const conditions = useConditions();
    const outside = useOutsideOrders();
    const mine = withoutReserved(orders.data ?? [], conditions.data ?? []);
    const live = mine.filter(isLiveOrder);
    const reserved = (conditions.data ?? []).filter((c) => c.status === 'active');
    const waiting =
        live.length +
        reserved.length +
        (outside.data?.orders.length ?? 0) +
        (outside.data?.reserved.length ?? 0);
    const tab = chosenTab ?? (waiting > 0 ? 'open' : 'holdings');
    const failures = recentEvents(orders.data ?? [], conditions.data ?? []).filter(
        (e) => e.kind === 'failed',
    ).length;
    const isUnread = orders.isError || conditions.isError;

    return (
        <section className="border-line bg-card rounded-lg border p-3">
            <div className="flex gap-1" role="tablist" aria-label="내 주문">
                {(
                    [
                        ['open', `대기${waiting > 0 ? ` ${waiting}` : ''}`],
                        ['holdings', '보유'],
                        ['history', failures > 0 ? `내역 (실패 ${failures})` : '내역'],
                    ] as const
                ).map(([value, text]) => (
                    <button
                        key={value}
                        type="button"
                        role="tab"
                        aria-selected={tab === value}
                        onClick={() => onTab(value)}
                        className={`min-h-11 flex-1 rounded text-sm ${
                            value === 'history' && failures > 0
                                ? 'text-red-400'
                                : tab === value
                                  ? 'text-neutral-100'
                                  : 'text-neutral-500'
                        } ${tab === value ? 'bg-fill-strong font-medium' : ''}`}
                    >
                        {text}
                    </button>
                ))}
            </div>
            {tab === 'open' && (
                <OpenOrders
                    accounts={accounts}
                    onPick={onPick}
                    onLate={onLate}
                    // 마지막 하나를 취소해도 목록이 저절로 보유로 넘어가지 않는다. 결과를 적을 자리가 사라진다.
                    onCancel={() => onTab('open')}
                />
            )}
            {tab === 'holdings' && (
                <Holdings
                    account={account}
                    reserved={
                        conditions.data ? reserved.filter((c) => c.broker === account.broker) : null
                    }
                    onPick={(symbol) => onPick(symbol, account.broker)}
                />
            )}
            {tab === 'history' && (
                <>
                    <ReadFailure orders={orders.isError} conditions={conditions.isError} />
                    {(orders.data || !isUnread) && (
                        <History
                            orders={mine.filter((o) => !isLiveOrder(o))}
                            conditions={conditions.data ?? []}
                            onMore={
                                limit === FIRST_PAGE && (orders.data?.length ?? 0) >= FIRST_PAGE
                                    ? () => setLimit(ALL)
                                    : null
                            }
                        />
                    )}
                </>
            )}
        </section>
    );
}

function ReadFailure({
    orders,
    conditions,
    outside = null,
}: {
    orders: boolean;
    conditions: boolean;
    /** 앱에서 낸 주문을 읽지 못한 증권사의 이름. */
    outside?: string | null;
}) {
    if (!orders && !conditions && !outside) return null;
    return (
        <p role="alert" className="mt-2 text-xs text-yellow-500">
            {[
                orders && '주문 내역을 불러오지 못했습니다.',
                conditions && '예약을 불러오지 못했습니다.',
                outside && `${outside} 앱에서 낸 주문을 불러오지 못했습니다.`,
            ]
                .filter(Boolean)
                .join(' ')}
        </p>
    );
}

/**
 * 모든 계좌에 걸어 둔 주문과 예약. 증권사 앱에서 낸 것도 있다. 아래 목록과, 차트나 분석을 보다가 여는 창이 같이 쓴다. 못 읽었거나 아직
 * 읽는 중이면 "없습니다"라고 하지 않는다: 답을 받지 못한 주문이 나갔는지 보려고 여는 목록이다.
 */
export function OpenOrders({
    accounts,
    onPick,
    onLate,
    onCancel,
}: {
    accounts: Account[];
    onPick: (symbol: string, broker: string) => void;
    onLate?: LateNotice;
    /** 취소를 눌렀다. */
    onCancel?: () => void;
}) {
    const orders = useManualOrders();
    const conditions = useConditions();
    const outside = useOutsideOrders();
    const isRead = orders.data != null && conditions.data != null && outside.data != null;
    const unread = outside.isError
        ? '증권사'
        : outside.data?.failed.map(brokerLabel).join(', ') || null;
    const failed = orders.isError || conditions.isError || unread != null;
    return (
        <>
            <ReadFailure orders={orders.isError} conditions={conditions.isError} outside={unread} />
            <Waiting
                orders={withoutReserved(orders.data ?? [], conditions.data ?? []).filter(
                    isLiveOrder,
                )}
                reservations={(conditions.data ?? []).filter((c) => c.status === 'active')}
                outside={outside.data?.orders}
                brokerReservations={outside.data?.reserved}
                accounts={accounts}
                onPick={onPick}
                onLate={onLate}
                onCancel={onCancel}
                empty={failed ? null : isRead ? '대기 중인 주문이 없습니다.' : '불러오는 중…'}
            />
        </>
    );
}

/** 실패했다고 말해도 되는가. 답을 받지 못한 것은 됐을 수도 있다. */
const unsure = (err: unknown, what: string) =>
    isNoAnswer(err)
        ? `답을 받지 못했습니다. ${what}됐을 수 있으니 목록을 확인하세요.`
        : errorText(err);

/** 매도 예약인데 그 계좌에 팔 주식이 없다. 보유를 못 읽었으면 없다고 하지 않는다. */
const nothingToSell = (r: ConditionalOrder, accounts: Account[]) => {
    const holdings = r.side === 'sell' && accounts.find((a) => a.broker === r.broker)?.holdings;
    return !!holdings && !holdings.some((h) => h.symbol === r.symbol && h.manualQuantity > 0);
};

type Notice = { ok: boolean; text: string };
/** 취소나 정정의 답이 목록을 닫은 뒤에 왔다. 못 했다는 말이 어디에도 보이지 않으면 취소된 줄 안다. */
type LateNotice = (notice: Notice) => void;
interface CancelTarget {
    order?: ManualOrder;
    reservation?: ConditionalOrder;
    outside?: OutsideOrder;
}
/** 못 했다는 말에 붙이는 이름. 여러 줄을 겹쳐 누를 수 있어, 붙이지 않으면 다른 줄의 일로 읽는다. */
const nameOf = ({ order, reservation, outside }: CancelTarget) =>
    reservation
        ? `${reservation.symbol} ${reservedAction(reservation)}`
        : `${(order ?? outside)!.symbol} ${sideLabel((order ?? outside)!.side)}`;
const orderKey = (o: ManualOrder) => `order-${o.id}`;
const reservationKey = (id: number) => `reservation-${id}`;
const outsideKey = (o: OutsideOrder) => `outside-${o.broker}-${o.orderId}`;
const keyOf = ({ order, reservation, outside }: CancelTarget) =>
    order ? orderKey(order) : reservation ? reservationKey(reservation.id) : outsideKey(outside!);

/** 보낸 취소의 `mutationKey`. */
const CANCELING = ['canceling'];
/**
 * 취소하고 있는 줄. 누른 그때부터 목록에서 사라질 때까지다. 대기 창과 아래 목록이 같은 주문을 따로 그리므로, 어느 쪽에서 눌렀든 둘 다
 * 그렇게 보인다.
 */
function useCanceling(): Set<string> {
    const sent = useMutationState({
        filters: { mutationKey: CANCELING, status: 'pending' },
        select: ({ state }) => (state.variables as CancelTarget[]).map(keyOf),
    });
    return new Set(sent.flat());
}

interface Canceled {
    /** 어떻게 됐는가. `asked`는 증권사가 요청만 받은 것이다: 아직 체결될 수 있어 취소했다고 하지 않는다. */
    outcome: 'canceled' | 'asked' | 'filled' | 'replaced';
    /** 거둔 수량. 그사이 체결된 것까지 취소했다고 하지 않는다. */
    quantity: number;
    /** 취소한 예약과, 증권사에서 아직 끝나지 않은 그 예약의 주문. */
    left?: { reservation: ConditionalOrder; placedId: number | null | undefined };
}
/** 끝난 주문이 어떻게 끝났는가. 정정된 것은 취소된 것이 아니다: 이은 주문이 살아 있다. */
const endOf = (o: ManualOrder): Canceled => {
    const quantity = o.quantity - o.filledQuantity;
    const outcome = o.status === 'replaced' ? 'replaced' : quantity > 0 ? 'canceled' : 'filled';
    return { outcome, quantity };
};
/** 하나를 취소하고, 확정됐으면 목록에서 바로 지운다. */
async function sendCancel(client: QueryClient, target: CancelTarget): Promise<Canceled> {
    const { order, reservation, outside } = target;
    if (outside) {
        const { quantity, pending } = await api.cancelOutsideOrder(outside);
        if (!pending) dropOutside(client, outside);
        return { outcome: pending ? 'asked' : 'canceled', quantity };
    }
    if (reservation) {
        const { order: ended, pending, placedId } = await api.cancelCondition(reservation.id);
        const { quantity } = ended;
        if (pending) {
            return { outcome: 'asked', quantity, left: { reservation: ended, placedId } };
        }
        dropReservation(client, ended);
        return { outcome: 'canceled', quantity };
    }
    try {
        const { order: latest } = await api.cancelOrder(order!.id);
        putOrder(client, latest);
        const end = endOf(latest);
        return isLiveOrder(latest) ? { ...end, outcome: 'asked' } : end;
    } catch (err) {
        // 그사이 체결됐으면 그렇다는 답과 함께 지금의 주문이 온다.
        if (err instanceof ApiError && err.order) putOrder(client, err.order);
        throw err;
    }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/**
 * 다시 읽는 것을 이만큼만 기다린다. 연결이 멈추면 버튼이 잠긴 채로 남는다. 서버는 목록을 주기 전에 증권사를 3초까지 기다리므로 그보다 길어야
 * 한다: 짧으면 느린 증권사의 답을 늘 버린다.
 */
const READ_MS = 5000;
/** 증권사가 취소를 받기만 했을 때 확정되기를 지켜보는 간격과 시간. */
const WATCH_EVERY_MS = 1000;
const WATCH_MS = 10_000;
/** 지켜볼 때 묻는 끝난 주문의 수. 모자라면 그사이 체결된 것이 밀려나 취소된 것으로 읽힌다. */
const WATCH_LIMIT = 200;
/** 못 읽었거나 늦으면 null이다. 사라진 것과 다르다. */
const readNow = <T,>(isNeeded: boolean, read: () => Promise<T>): Promise<T | null> =>
    isNeeded
        ? Promise.race([read(), sleep(READ_MS).then(() => null)]).catch(() => null)
        : Promise.resolve(null);
/** 요청만 된 취소가 지금 어떻게 됐는가. 아직 걸려 있거나 알 수 없으면 null. 끝났으면 목록에서도 바로 지운다. */
function settledNow(
    client: QueryClient,
    { order, outside }: CancelTarget,
    sent: Canceled,
    orders: ManualOrder[] | null,
    fromApps: OutsideOrders | null,
): Canceled | null {
    if (outside) {
        const isGone =
            fromApps != null &&
            !fromApps.failed.includes(outside.broker) &&
            !fromApps.orders.some((o) => outsideKey(o) === outsideKey(outside));
        if (!isGone) return null;
        dropOutside(client, outside);
        // 장부에 없는 주문이라, 사라진 것이 취소인지 체결인지 모른다. 요청했다고만 한다.
        return sent;
    }
    const id = order?.id ?? sent.left?.placedId;
    if (!orders || id == null) return null;
    const found = orders.find((o) => o.id === id);
    if (found && found.resolvedAt == null) return null;
    if (!found) {
        const of = order ? order.conditionId : sent.left!.reservation.id;
        // 예약이 건 지정가는 한 주도 체결되지 않고 끝나면 목록에 없다. 직접 낸 주문은 늘 있으므로 없으면 모르는 것이고, 그 예약의 다른 주문이
        // 살아 있으면 증권사 앱에서 정정해 이어진 것이다.
        if (of == null || orders.some((o) => o.conditionId === of && isLiveOrder(o))) return null;
    }
    if (sent.left) dropReservation(client, sent.left.reservation);
    if (!found) {
        if (order) dropOrder(client, order.id);
        return { ...sent, outcome: 'canceled' };
    }
    putOrder(client, found);
    return endOf(found);
}
/** 요청만 된 취소가 어떻게 끝나는지 지켜본다. 끝내 모르는 것은 `asked`로 남는다. */
async function watchCancels(
    client: QueryClient,
    sent: ReadonlyArray<readonly [CancelTarget, Canceled]>,
): Promise<Canceled[]> {
    const results = sent.map(([, result]) => result);
    let waiting = [...sent.keys()].filter((i) => results[i]!.outcome === 'asked');
    const end = Date.now() + WATCH_MS;
    while (waiting.length > 0 && Date.now() < end) {
        await sleep(WATCH_EVERY_MS);
        const isOutside = (i: number) => sent[i]![0].outside != null;
        const [orders, fromApps] = await Promise.all([
            readNow(!waiting.every(isOutside), () => api.getManualOrders(WATCH_LIMIT)),
            readNow(waiting.some(isOutside), () => api.getOutsideOrders()),
        ]);
        waiting = waiting.filter((i) => {
            const done = settledNow(client, sent[i]![0], results[i]!, orders, fromApps);
            if (done) results[i] = done;
            return !done;
        });
    }
    return results;
}

/** 줄의 자리가 바뀌면 이만큼 받지 않는다. 이어서 닿은 손가락이 그 자리에 온 다른 줄을 취소하지 않게 한다. */
const AFTER_MOVED_MS = 1000;
const JUST_TOLD_MS = 500;
interface QuantityChange {
    /** 고치기 시작할 때 보여준 남은 수량과, 그때까지 체결된 수량. */
    from: number;
    filled: number;
    to: number;
}

const NOTHING: never[] = [];

/** 대기 주문과 예약의 목록. 그 자리에서 고치고 취소한다. */
export function Waiting({
    orders,
    reservations,
    outside = NOTHING,
    brokerReservations = NOTHING,
    accounts = [],
    onPick,
    onLate,
    onCancel,
    empty = null,
    brief = false,
}: {
    orders: ManualOrder[];
    reservations: ConditionalOrder[];
    /** 증권사 앱에서 낸 주문. 취소와 가격 정정만 된다. */
    outside?: OutsideOrder[];
    /** 증권사 앱에서 맡겨 둔 예약주문. 보기만 한다. */
    brokerReservations?: BrokerReservation[];
    accounts?: Account[];
    /** 그 계좌에서 그 종목을 연다. 이미 그 종목을 보고 있으면 넘기지 않는다. */
    onPick?: (symbol: string, broker: string) => void;
    onLate?: LateNotice;
    onCancel?: () => void;
    /** 걸어 둔 것이 없을 때의 말. */
    empty?: string | null;
    /** 한 종목의 손절, 익절 창 안이다. 종목을 빼고 가격을 이름 옆에 적어 짧게 한다: 바로 아래가 고치는 칸이다. */
    brief?: boolean;
}) {
    const queryClient = useQueryClient();
    const [appearedAt] = useState(Date.now);
    /** 목록을 연 버튼을 두 번 두드렸을 수 있다. 방금 나타난 취소는 한 번 누르면 나가므로 잠깐 받지 않는다. */
    const isFresh = () => Date.now() - appearedAt < APPEAR_MS;
    const [notice, setNotice] = useState<Notice | null>(null);
    const mounted = useRef(true);
    const late = useRef(onLate);
    /** 방금 한 말. 마지막 줄이 사라지면서 이 목록도 닫히면 읽을 새가 없다: 밖에서 이어 말한다. */
    const told = useRef<{ at: number; result: Notice } | null>(null);
    useEffect(() => {
        late.current = onLate;
    }, [onLate]);
    useEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
            if (told.current && Date.now() - told.current.at < JUST_TOLD_MS) {
                late.current?.(told.current.result);
            }
        };
    }, []);
    const tell = (result: Notice) => {
        if (!mounted.current) return late.current?.(result);
        // 겹쳐 누른 것 가운데 앞의 것이 실패했으면, 뒤의 성공이 그 말을 덮지 않는다. 걸려 있는 주문을 취소된 줄 안다.
        const before = told.current?.result;
        const shown = before && !before.ok && result.ok ? before : result;
        told.current = { at: Date.now(), result: shown };
        setNotice(shown);
    };
    const clearNotice = () => {
        told.current = null;
        setNotice(null);
    };
    const [editing, setEditing] = useState<string | null>(null);
    // 취소나 정정이 늦었으면 이미 체결됐다. 그 결과까지 바로 보여야 한다.
    const refresh = () => void refreshMine(queryClient, TRADING);
    const sent = useCanceling();
    /** 취소하고 있는 줄인가. 예약을 취소하면, 증권사에 걸어 둔 그 예약의 주문이 확정될 때까지 따로 한 줄로 보인다. */
    const isCanceling = (target: CancelTarget) =>
        sent.has(keyOf(target)) || sent.has(reservationKey(target.order?.conditionId ?? NaN));
    const startCancel = () => {
        clearNotice();
        onCancel?.();
    };

    const cancel = useMutation({
        mutationKey: CANCELING,
        mutationFn: async ([target]: CancelTarget[]) => {
            const result = await sendCancel(queryClient, target!);
            return (await watchCancels(queryClient, [[target!, result]]))[0]!;
        },
        onMutate: startCancel,
        onSuccess: ({ outcome, quantity }, [target]) => {
            const { order: own, reservation, outside: other } = target!;
            const order = own ?? other;
            if (outcome === 'filled' || outcome === 'replaced') {
                const why = outcome === 'filled' ? '체결된 주문입니다.' : '정정된 주문입니다.';
                return tell({ ok: false, text: `${nameOf(target!)}: 이미 ${why}` });
            }
            // 무엇이 지워졌는지 가격까지 말한다. 비슷한 줄이 여럿이다.
            const what = order
                ? `${order.symbol} ${quantity}주 ${sideLabel(order.side)} 주문(${
                      order.limitPrice ? usd(Number(order.limitPrice)) : '시장가'
                  })`
                : `${reservation!.symbol} ${quantity}주 ${reservationName(reservation!)}(${describeReservation(reservation!)})`;
            tell({
                ok: true,
                text: `${what}${outcome === 'canceled' ? '을 취소했습니다.' : '의 취소를 요청했습니다.'}`,
            });
        },
        onError: (err, [target]) =>
            tell({ ok: false, text: `${nameOf(target!)}: ${unsure(err, '취소')}` }),
        onSettled: refresh,
    });
    const cancelAll = useMutation({
        mutationKey: CANCELING,
        mutationFn: async (targets: CancelTarget[]) => {
            // 한 건씩 낸다. 같은 종목의 취소가 겹치지 않고, 하나가 실패해도 나머지는 취소한다.
            const answered: Array<[CancelTarget, Canceled]> = [];
            let failed = 0;
            let unknown = 0;
            for (const target of targets) {
                try {
                    answered.push([target, await sendCancel(queryClient, target)]);
                } catch (err) {
                    if (isNoAnswer(err)) unknown++;
                    else failed++;
                }
            }
            const results = await watchCancels(queryClient, answered);
            const count = (...outcomes: Canceled['outcome'][]) =>
                results.filter((r) => outcomes.includes(r.outcome)).length;
            // 그사이 체결됐거나 정정돼 살아 있으면 취소하지 못한 것이다.
            return { failed: failed + count('filled', 'replaced'), unknown, asked: count('asked') };
        },
        onMutate: startCancel,
        onSuccess: ({ failed, unknown, asked }) => {
            const troubles = [
                failed > 0 && `${failed}건을 취소하지 못했습니다.`,
                unknown > 0 && `${unknown}건은 답을 받지 못했습니다. 취소됐을 수 있습니다.`,
            ].filter(Boolean);
            tell(
                troubles.length > 0
                    ? { ok: false, text: `${troubles.join(' ')} 목록을 확인하세요.` }
                    : asked > 0
                      ? { ok: true, text: '취소를 요청했습니다. 목록을 확인하세요.' }
                      : { ok: true, text: '모두 취소했습니다.' },
            );
        },
        onSettled: refresh,
    });
    /** 이미 취소하고 있는 것은 다시 취소하지 않는다. */
    const targets: CancelTarget[] = [
        ...orders.map((order) => ({ order })),
        ...outside.map((o) => ({ outside: o })),
        ...reservations.map((reservation) => ({ reservation })),
    ].filter((target) => !isCanceling(target));
    const keys = [
        ...orders.map(orderKey),
        ...outside.map(outsideKey),
        ...reservations.map((r) => reservationKey(r.id)),
        ...brokerReservations.map((r) => `broker-${r.broker}-${r.id}`),
    ];
    const rows = keys.length;
    // 남아 있는 줄의 자리가 바뀌었다: 위의 줄이 사라졌거나, 취소하는 예약의 주문이 맨 위에 새로 나타났다. 방금까지 누르던 자리에 다른 주문이
    // 와 있으므로 잠깐 받지 않는다.
    const [resting, setResting] = useState(false);
    const [keysBefore, setKeysBefore] = useState(keys);
    if (keys.join() !== keysBefore.join()) {
        setKeysBefore(keys);
        if (keysBefore.some((key, i) => keys.includes(key) && keys[i] !== key)) setResting(true);
    }
    useEffect(() => {
        if (!resting) return;
        const timer = setTimeout(() => setResting(false), AFTER_MOVED_MS);
        return () => clearTimeout(timer);
    }, [resting, keysBefore]);
    const all = useConfirm(() => cancelAll.mutate(targets), targets.map(keyOf).join());
    const stops = targets.filter(
        ({ reservation: r }) => r?.side === 'sell' && r.condition === 'price_lte',
    ).length;
    const fromApp = targets.filter((target) => target.outside).length;
    const brokers = [
        ...new Set(
            targets.map((t) => brokerLabel((t.order ?? t.outside ?? t.reservation)!.broker)),
        ),
    ];
    const included = [
        brokers.length > 1 && brokers.join(', '),
        stops > 0 && `손절 ${stops}건 포함`,
        fromApp > 0 && `증권사 앱에서 낸 ${fromApp}건 포함`,
    ].filter(Boolean);
    const amend = useMutation({
        mutationFn: async (change: {
            order?: ManualOrder;
            reservation?: ConditionalOrder;
            outside?: OutsideOrder;
            /** 바꾸지 않은 것은 null이다. */
            value: number | null;
            quantity: QuantityChange | null;
        }) => {
            const { order, reservation, value, quantity } = change;
            // 증권사가 접수만 했으면 아직 거절될 수 있다. 됐다고 하지 않는다.
            const asked = '정정을 요청했습니다. 목록에서 확인하세요.';
            if (order) {
                const { order: next, pending } = await api.amendOrder(order.id, {
                    limitPrice: value ?? Number(order.limitPrice),
                    ...(quantity && { quantity: quantity.to, filled: quantity.filled }),
                });
                putOrder(queryClient, next, order.id);
                // 새 주문이 없으면 고치는 사이 다 체결된 것이다.
                if (next.id === order.id && !isLiveOrder(next)) {
                    return endedText({ status: 'canceled' });
                }
                return pending ? asked : null;
            }
            if (change.outside) {
                const { pending } = await api.amendOutsideOrder(change.outside, value!);
                // 정정하면 주문 번호가 바뀌는데 답에는 없다. 목록에서 새 번호를 읽은 뒤에 됐다고 한다.
                await Promise.race([refreshMine(queryClient, ['open-orders']), sleep(READ_MS)]);
                return pending ? asked : null;
            }
            const { order: amended } = await api.amendCondition(reservation!.id, {
                ...(quantity && { quantity: quantity.to, filled: quantity.filled }),
                ...(value == null
                    ? {}
                    : reservation!.triggerBasis
                      ? { triggerPct: value }
                      : { triggerPrice: value }),
            });
            putReservation(queryClient, amended);
            return endedText(amended);
        },
        onMutate: clearNotice,
        onSuccess: (ended, change) => {
            setEditing(null);
            const text = change.reservation ? '수정했습니다.' : '정정했습니다.';
            tell({ ok: true, text: ended ?? text });
        },
        onError: (err, change) => {
            // 기존 주문은 취소되고 새 주문은 실패했을 수도 있다. 그러면 실패한 새 주문이 온다.
            if (change.order && err instanceof ApiError && err.order) {
                putOrder(queryClient, err.order, change.order.id);
            }
            const why = unsure(err, change.reservation ? '수정' : '정정');
            tell({ ok: false, text: `${nameOf(change)}: ${why}` });
        },
        onSettled: refresh,
    });
    /** 다른 줄은 취소 하나를 기다리는 동안에도 누를 수 있다. 그 줄만 잠근다(`isCanceling`). */
    const busy = resting || cancelAll.isPending || amend.isPending;

    return (
        <>
            {notice && (
                <p
                    role={notice.ok ? 'status' : 'alert'}
                    className={`mt-2 text-xs ${notice.ok ? 'text-green-400' : 'text-red-400'}`}
                >
                    {notice.text}
                </p>
            )}
            {rows === 0 && empty && (
                <p className="py-4 text-center text-xs text-neutral-500">{empty}</p>
            )}
            {rows > 0 && (
                <ul className="divide-line divide-y">
                    {orders.map((o) => {
                        const key = orderKey(o);
                        const rest = o.quantity - o.filledQuantity;
                        return (
                            <li key={key} className="py-2">
                                <WaitingRow
                                    symbol={o.symbol}
                                    side={o.side}
                                    quantity={o.quantity}
                                    main={o.limitPrice ? usd(Number(o.limitPrice)) : '시장가'}
                                    sub={[
                                        brokerLabel(o.broker),
                                        o.limitPrice ? '지정가' : null,
                                        o.filledQuantity > 0
                                            ? `${o.quantity}주 중 ${o.filledQuantity}주 체결`
                                            : o.amending
                                              ? '정정 확인 중'
                                              : orderStatus(o.status),
                                    ]}
                                    editLabel={o.limitPrice && !o.amending ? '정정' : null}
                                    editing={editing === key}
                                    onEdit={() => setEditing(editing === key ? null : key)}
                                    onCancel={() => !isFresh() && cancel.mutate([{ order: o }])}
                                    canceling={isCanceling({ order: o })}
                                    onPick={onPick && (() => onPick(o.symbol, o.broker))}
                                    busy={busy}
                                />
                                {editing === key && (
                                    <EditForm
                                        of={{ ...o, accounts }}
                                        field={{
                                            label: '가격',
                                            value: priceText(Number(o.limitPrice)),
                                        }}
                                        toward={o.side === 'buy' ? 1 : -1}
                                        quantity={rest}
                                        filled={o.chainFilled ?? o.filledQuantity}
                                        submitLabel="정정하기"
                                        busy={busy}
                                        sending={amend.isPending}
                                        onSubmit={(value, quantity) =>
                                            amend.mutate({ order: o, value, quantity })
                                        }
                                    />
                                )}
                            </li>
                        );
                    })}
                    {outside.map((o) => {
                        const key = outsideKey(o);
                        const { price, how } = outsideOrderText(o);
                        return (
                            <li key={key} className="py-2">
                                <WaitingRow
                                    symbol={o.symbol}
                                    side={o.side}
                                    quantity={o.quantity}
                                    main={price}
                                    sub={[
                                        `${brokerLabel(o.broker)} 앱에서 주문`,
                                        how,
                                        o.filledQuantity > 0
                                            ? `${o.quantity}주 중 ${o.filledQuantity}주 체결`
                                            : orderStatus('pending'),
                                    ]}
                                    editLabel={o.type === 'limit' ? '정정' : null}
                                    editing={editing === key}
                                    onEdit={() => setEditing(editing === key ? null : key)}
                                    onCancel={() => !isFresh() && cancel.mutate([{ outside: o }])}
                                    canceling={isCanceling({ outside: o })}
                                    onPick={onPick && (() => onPick(o.symbol, o.broker))}
                                    busy={busy}
                                />
                                {editing === key && (
                                    <EditForm
                                        of={{ ...o, accounts }}
                                        field={{ label: '가격', value: priceText(o.limitPrice!) }}
                                        toward={o.side === 'buy' ? 1 : -1}
                                        quantity={o.quantity - o.filledQuantity}
                                        priceOnly
                                        submitLabel="정정하기"
                                        busy={busy}
                                        sending={amend.isPending}
                                        onSubmit={(value, quantity) =>
                                            amend.mutate({ outside: o, value, quantity })
                                        }
                                    />
                                )}
                            </li>
                        );
                    })}
                    {reservations.map((r) => {
                        const key = reservationKey(r.id);
                        const pct = r.triggerPct == null ? null : Number(r.triggerPct);
                        return (
                            <li key={key} className="py-2">
                                <WaitingRow
                                    symbol={r.symbol}
                                    side={r.side}
                                    what={reservedAction(r)}
                                    // 가격칸의 익절과 같은 색이다.
                                    whatTone={restsAtBroker(r) ? 'text-green-400' : undefined}
                                    quantity={r.quantity}
                                    brief={brief}
                                    main={brief ? briefReservation(r) : describeReservation(r)}
                                    sub={[
                                        whereText(r),
                                        r.filledQuantity ? `${r.filledQuantity}주 체결됨` : null,
                                        untilText(r),
                                        // 짝이 같이 걸려 있을 때만 세트다. 혼자 걸린 것도 묶음 번호는 있다.
                                        reservations.some(
                                            (o) =>
                                                o.id !== r.id &&
                                                r.groupId &&
                                                o.groupId === r.groupId,
                                        )
                                            ? brief
                                                ? '세트'
                                                : '손절, 익절 세트'
                                            : null,
                                    ]}
                                    note={
                                        nothingToSell(r, accounts)
                                            ? '지금은 팔 주식이 없습니다. 다시 사면 이 예약이 나갈 수 있습니다.'
                                            : reasonText(r.note)
                                    }
                                    editLabel="수정"
                                    editing={editing === key}
                                    onEdit={() => setEditing(editing === key ? null : key)}
                                    onCancel={() =>
                                        !isFresh() && cancel.mutate([{ reservation: r }])
                                    }
                                    canceling={isCanceling({ reservation: r })}
                                    onPick={onPick && (() => onPick(r.symbol, r.broker))}
                                    busy={busy}
                                />
                                {editing === key && (
                                    <EditForm
                                        of={{ ...r, accounts }}
                                        field={
                                            pct != null
                                                ? {
                                                      label: pct > 0 ? '오르면 %' : '내리면 %',
                                                      value: String(Math.abs(pct)),
                                                      step: 0.5,
                                                  }
                                                : r.triggerPrice != null
                                                  ? {
                                                        label: restsAtBroker(r)
                                                            ? '가격'
                                                            : '조건 가격',
                                                        value: priceText(Number(r.triggerPrice)),
                                                    }
                                                  : null
                                        }
                                        quantity={r.quantity}
                                        filled={r.filledQuantity}
                                        submitLabel="수정하기"
                                        busy={busy}
                                        sending={amend.isPending}
                                        onSubmit={(value, quantity) =>
                                            amend.mutate({
                                                reservation: r,
                                                // 방향(오르면, 내리면)은 그대로 두고 크기만 바꾼다.
                                                value:
                                                    value != null && pct != null && pct < 0
                                                        ? -value
                                                        : value,
                                                quantity,
                                            })
                                        }
                                    />
                                )}
                            </li>
                        );
                    })}
                    {brokerReservations.map((r) => (
                        <li key={`broker-${r.broker}-${r.id}`} className="py-2">
                            <WaitingRow
                                symbol={r.symbol}
                                side={r.side}
                                quantity={r.quantity}
                                main={outsideOrderText(r).price}
                                sub={[
                                    `${brokerLabel(r.broker)} 예약주문`,
                                    outsideOrderText(r).how,
                                    brokerReservationText(r),
                                    r.filledQuantity > 0 ? `${r.filledQuantity}주 체결됨` : null,
                                    `취소는 ${brokerLabel(r.broker)} 앱에서`,
                                ]}
                                onPick={onPick && (() => onPick(r.symbol, r.broker))}
                                busy={busy}
                            />
                        </li>
                    ))}
                </ul>
            )}
            {(targets.length > 1 || cancelAll.isPending) && !brief && (
                <button
                    type="button"
                    disabled={busy}
                    onClick={all.press}
                    className={`mt-2 min-h-11 w-full rounded text-xs disabled:opacity-40 ${
                        all.armed ? 'bg-red-500 text-white' : 'bg-fill text-neutral-300'
                    }`}
                >
                    {cancelAll.isPending
                        ? '취소하는 중…'
                        : all.armed
                          ? `한 번 더 누르면 ${targets.length}건 모두 취소${
                                included.length > 0 ? ` (${included.join(', ')})` : ''
                            }`
                          : '전체 취소'}
                </button>
            )}
        </>
    );
}

function WaitingRow({
    symbol,
    side,
    what = sideLabel(side),
    whatTone = sideTone(side),
    quantity,
    main,
    sub,
    note,
    editLabel,
    editing = false,
    onEdit,
    onCancel,
    canceling = false,
    onPick,
    busy,
    brief = false,
}: {
    symbol: string;
    side: string;
    /** 가격까지 한 줄에 적는다. */
    brief?: boolean;
    /** 매수, 매도, 손절, 익절. */
    what?: string;
    whatTone?: string;
    quantity: number;
    main: string;
    sub: Array<string | null>;
    note?: string | null;
    editLabel?: string | null;
    editing?: boolean;
    onEdit?: () => void;
    /** 여기서 취소할 수 없는 것이면 없다. */
    onCancel?: () => void;
    /** 취소하고 있다. 목록에서 사라질 때까지 이 줄은 누를 수 없다. */
    canceling?: boolean;
    onPick?: () => void;
    busy: boolean;
}) {
    const name = `${symbol} ${what} ${quantity}주`;
    const button = 'min-h-11 min-w-12 shrink-0 rounded px-2 text-xs disabled:opacity-40';
    const facts = (
        <>
            <span className="block text-sm">
                <span className={whatTone}>{what}</span>{' '}
                <span className="font-medium tabular-nums">{brief ? main : symbol}</span> {quantity}
                주
            </span>
            {!brief && <span className="block text-neutral-200 tabular-nums">{main}</span>}
            <span className="text-2xs block text-neutral-400">
                {/* 줄은 사정과 사정 사이에서만 바뀐다. 날짜와 시각이 갈라지면 읽기 어렵다. */}
                {sub.filter(Boolean).map((part, i, all) => (
                    <Fragment key={i}>
                        {i > 0 && ' '}
                        <span className="inline-block">
                            {part}
                            {i < all.length - 1 && ','}
                        </span>
                    </Fragment>
                ))}
            </span>
            {note && <span className="text-2xs block text-yellow-500">{note}</span>}
        </>
    );
    return (
        <div className="flex items-center gap-1.5">
            {onPick ? (
                <button
                    type="button"
                    onClick={onPick}
                    aria-label={`${symbol} 열기`}
                    className="min-h-11 min-w-0 flex-1 text-left text-xs"
                >
                    {facts}
                </button>
            ) : (
                <div className="min-w-0 flex-1 text-xs">{facts}</div>
            )}
            {editLabel && (
                <button
                    type="button"
                    disabled={busy || canceling}
                    onClick={onEdit}
                    aria-label={`${name} ${editing ? '닫기' : editLabel}`}
                    className={`${button} bg-fill text-neutral-200 ${canceling ? 'invisible' : ''}`}
                >
                    {editing ? '닫기' : editLabel}
                </button>
            )}
            {/* 고치는 중에는 숨긴다. "닫기" 옆의 "취소"는 고치기를 그만두는 버튼으로 읽힌다. */}
            {/* "취소 중"은 버튼의 폭 그대로다. 누른 자리에서 바뀌고, 옆 글자가 줄을 바꾸지 않는다. */}
            {(canceling || !editing) &&
                onCancel &&
                (canceling ? (
                    <span className="flex min-h-11 min-w-12 shrink-0 items-center justify-center text-xs text-neutral-400">
                        취소 중
                    </span>
                ) : (
                    <button
                        type="button"
                        disabled={busy}
                        onClick={onCancel}
                        aria-label={`${name} 취소`}
                        className={`${button} bg-red-500/10 text-red-400`}
                    >
                        취소
                    </button>
                ))}
        </div>
    );
}

/** 가격을 이만큼 넘게 바꾸면 잘못 친 것일 수 있어 한 번 더 확인받는다. */
const BIG_CHANGE = 0.1;
/** 지정가가 체결되는 쪽으로 이만큼 움직이면 묻는다. 한두 칸 따라가는 정정은 한 번에 나가야 한다. */
const SOONER_CHANGE = 0.01;

/**
 * 대기 주문과 예약을 그 자리에서 고친다. 열어서 고치고 누르는 것이 두 단계라, 가격이 크게 바뀌거나 수량이 늘거나 지정가가
 * 체결되는 쪽으로 움직일 때만 확인을 또 받는다.
 */
function EditForm({
    of: { symbol, broker, side, condition, state, atMarket, accounts },
    field,
    toward,
    quantity,
    filled = 0,
    priceOnly = false,
    submitLabel,
    busy,
    sending,
    onSubmit,
}: {
    /** 고치는 것. 예약이면 `condition`이 있다. */
    of: {
        symbol: string;
        broker: string;
        side: Side;
        accounts: Account[];
    } & Partial<Pick<ConditionalOrder, 'condition' | 'state' | 'atMarket'>>;
    /** 가격이나 %. 장 시작, 장 마감 예약은 고칠 것이 수량뿐이라 null이다. */
    field: { label: string; value: string; step?: number } | null;
    /** 지정가가 어느 쪽으로 움직이면 바로 체결될 수 있나: 매수는 위(1), 매도는 아래(-1). 예약은 서버가 막아 준다. */
    toward?: 1 | -1;
    quantity: number;
    /** 이 주문이나 예약이 지금까지 체결한 수량. */
    filled?: number;
    /** 수량은 고칠 수 없다. */
    priceOnly?: boolean;
    submitLabel: string;
    busy: boolean;
    /** 고친 것을 보내고 있다. */
    sending: boolean;
    onSubmit: (value: number | null, quantity: QuantityChange | null) => void;
}) {
    const [valueText, setValueText] = useState(field?.value ?? '');
    // 고치는 사이 일부 체결되면 남은 수량이 줄어든다. 처음 보여준 수량에서 바꿨는지를 본다.
    const [from] = useState(quantity);
    const [filledThen] = useState(filled);
    const [quantityText, setQuantityText] = useState(String(from));
    const value = Number(valueText);
    const nextQuantity = Number(quantityText);
    const same = nextQuantity === from && (field == null || value === Number(field.value));
    const valid = (field == null || value > 0) && nextQuantity > 0 && !same;
    const save = () =>
        onSubmit(
            field && value !== Number(field.value) ? value : null,
            nextQuantity === from ? null : { from, filled: filledThen, to: nextQuantity },
        );
    const change = field && !field.step ? value / Number(field.value) - 1 : 0;
    // 잘못 친 숫자가 그대로 나가지 않게: 가격이 크게 바뀌거나 수량이 늘면 두 번 누른다.
    const far = Math.abs(change) >= BIG_CHANGE;
    const more = nextQuantity > from;
    // 보고 있는 종목이 아닐 수 있다. 시세를 못 읽거나 묵었으면 모르는 것으로 둔다. 그래도 고칠 수는 있다.
    const { data: quote, dataUpdatedAt } = useQuote(symbol);
    const isStale = useStale(dataUpdatedAt, symbol) || isOldQuote(dataUpdatedAt);
    const price = isStale ? null : (quote?.extended?.price ?? quote?.price ?? null);
    /** 바꾼 가격이 바로 체결될 값인가. */
    const reaches =
        toward != null && price != null && change !== 0 && (value - price) * toward >= 0;
    // 화면의 시세보다 실제 값이 먼저 움직였을 수 있어, 닿지 않아도 많이 옮겼으면 묻는다.
    const sooner = reaches || (toward != null && change * toward >= SOONER_CHANGE);
    const ask = far || more || sooner;
    const { armed, press } = useConfirm(save, [valueText, quantityText].join('|'));
    const holding = accounts
        .find((a) => a.broker === broker)
        ?.holdings?.find((h) => h.symbol === symbol);
    const sells = side === 'sell';
    const isWatched = condition != null && !restsAtBroker({ side, condition });
    const action = isWatched ? (sells ? 'stop' : 'breakout') : sells ? 'target' : 'buy';
    // 증권사가 받지 않아 시장가로 나갈 익절도 있다. 가격을 고치면 지정가로 다시 낸다.
    const goesLimit =
        condition != null &&
        !isWatched &&
        (change !== 0 || goesAsLimit({ side, condition, state: state ?? null, atMarket }));
    return (
        <div className="mt-2 flex flex-col gap-1.5">
            {field && !field.step && (
                <PriceField
                    label={field.label}
                    name={condition ? priceRole({ side, condition }) : field.label}
                    how={condition && (goesLimit ? '지정가' : '시장가')}
                    value={valueText}
                    shares={sells ? nextQuantity : undefined}
                    price={price}
                    avgPrice={myAvgPrice(holding)}
                    basisOf={action === 'breakout' ? 'buy' : action}
                    presets={[
                        {
                            ...pricePresets(action, [], price),
                            // 예약은 걸자마자 나갈 가격을 서버가 받지 않는다.
                            isBlocked: (to) => condition != null && isMet(condition, to, price),
                        },
                    ]}
                    onType={setValueText}
                />
            )}
            {field?.step && (
                <Row name={field.label}>
                    <Stepper
                        label={field.label}
                        decimal
                        value={valueText}
                        onChange={setValueText}
                        onStep={(direction) => {
                            const next = Math.max(field.step!, value + direction * field.step!);
                            setValueText(String(Math.round(next * 100) / 100));
                        }}
                    />
                </Row>
            )}
            {!priceOnly && (
                <Row name="수량">
                    <Stepper
                        label="바꿀 수량"
                        value={quantityText}
                        onChange={setQuantityText}
                        onStep={(direction) =>
                            setQuantityText(String(Math.max(1, nextQuantity + direction)))
                        }
                    />
                </Row>
            )}
            {/* 자리는 늘 둔다. +를 누르는 순간 생기면 버튼이 손가락 밑에서 밀려난다. */}
            <p className="min-h-5 text-xs text-yellow-500">
                {valid && ask && (
                    <>
                        {far &&
                            `지금 걸린 가격보다 ${Math.round(Math.abs(change) * 100)}% ${change > 0 ? '높습니다' : '낮습니다'}. `}
                        {more && `수량을 ${from}주에서 ${nextQuantity}주로 늘립니다. `}
                        {sooner &&
                            (reaches
                                ? '바로 체결되는 가격입니다.'
                                : '현재가를 지나면 바로 체결됩니다.')}
                    </>
                )}
            </p>
            <button
                type="button"
                disabled={!valid || busy}
                onClick={ask ? press : save}
                className={`min-h-11 rounded-lg text-sm font-semibold disabled:opacity-40 ${
                    sells ? 'bg-red-500 text-white' : 'text-on-buy bg-green-500'
                } ${armed ? 'ring-ink ring-2' : ''}`}
            >
                {sending ? '처리 중…' : armed ? `한 번 더 누르면 ${submitLabel}` : submitLabel}
            </button>
        </div>
    );
}

/** 한 계좌의 보유 목록. 줄을 누르면 그 종목을 연다. */
export function Holdings({
    account,
    reserved,
    onPick,
}: {
    account: Account;
    /** 이 계좌에 걸려 있는 예약. 아직 못 읽었으면 null이다("손절 없음"이라고 하지 않는다). */
    reserved: ConditionalOrder[] | null;
    onPick: (symbol: string) => void;
}) {
    if (account.holdings == null) {
        return (
            <p className="py-4 text-center text-xs text-yellow-500">
                {brokerLabel(account.broker)} 보유 종목을 불러오지 못했습니다.
            </p>
        );
    }
    if (account.holdings.length === 0) {
        return (
            <p className="py-4 text-center text-xs text-neutral-500">
                {brokerLabel(account.broker)}에 보유 종목이 없습니다.
            </p>
        );
    }
    const value = account.holdings.reduce((sum, h) => sum + h.currentPrice * h.quantity, 0);
    // 평단을 모르는 종목은 손익을 셀 수 없다.
    const known = account.holdings.filter((h) => h.avgPrice > 0);
    const cost = known.reduce((sum, h) => sum + h.avgPrice * h.quantity, 0);
    const pnl = known.reduce((sum, h) => sum + h.currentPrice * h.quantity, 0) - cost;
    const unprotected = reserved
        ? account.holdings.filter(
              (h) => h.manualQuantity > 0 && hasNoStop(exitsOf(reserved, h.symbol)),
          ).length
        : 0;
    return (
        <>
            <p className="mt-2 flex items-baseline justify-between text-xs text-neutral-400">
                <span>
                    {brokerLabel(account.broker)} 평가금액{' '}
                    <span className="font-mono text-neutral-100">{usd(value)}</span>
                    {/* 정규장 밖에서는 종목 머리의 가격과 다를 수 있다. */}
                    <span className="block text-neutral-500">
                        증권사 평가 기준
                        {unprotected > 0 && `, 손절 없음 ${unprotected}종목`}
                    </span>
                </span>
                {cost > 0 && (
                    <span className={`font-mono ${tone(pnl)}`} data-testid="total-pnl">
                        {signedUsd(pnl)} ({signed((pnl / cost) * 100)}%)
                    </span>
                )}
            </p>
            <ul className="divide-line mt-1 divide-y">
                {account.holdings.map((h) => (
                    <HoldingRow
                        key={h.symbol}
                        holding={h}
                        exits={reserved && exitsOf(reserved, h.symbol)}
                        onPick={() => onPick(h.symbol)}
                    />
                ))}
            </ul>
        </>
    );
}

function HoldingRow({
    holding: h,
    exits,
    onPick,
}: {
    holding: AccountHolding;
    /** 이 종목에 걸어 둔 매도 예약. 못 읽었으면 null이다. */
    exits: ConditionalOrder[] | null;
    onPick: () => void;
}) {
    const pnl = (h.currentPrice - h.avgPrice) * h.quantity;
    return (
        <li>
            <button
                type="button"
                onClick={onPick}
                className="flex min-h-11 w-full items-center justify-between gap-2 py-2 text-left"
            >
                <span>
                    <span className="text-sm font-medium">{h.symbol}</span>
                    <span className="text-2xs block text-neutral-500">
                        {h.quantity}주{/* 계좌 전체의 평단이다. 머리의 카드는 내 몫만 센다. */}
                        {h.avgPrice > 0 &&
                            `, ${myShare(h).quantity === h.quantity ? '' : '봇 포함 '}평단 ${usd(h.avgPrice)}`}
                        {h.botQuantity > 0 && `, 봇 ${h.botQuantity}주`}
                        {h.manualQuantity > 0 && exits?.length === 0 && ', 손절 없음'}
                    </span>
                    {exits != null && exits.length > 0 && (
                        <span
                            className={`text-2xs block ${
                                stopFallsShort(exits, h.manualQuantity)
                                    ? 'text-yellow-500'
                                    : 'text-neutral-300'
                            }`}
                        >
                            {describeExits(exits, h.manualQuantity)}
                        </span>
                    )}
                </span>
                <span className="text-right font-mono text-xs">
                    {usd(h.currentPrice)}
                    {h.avgPrice > 0 && (
                        <span className={`block ${tone(pnl)}`}>
                            {signedUsd(pnl)} ({signed((h.currentPrice / h.avgPrice - 1) * 100)}%)
                        </span>
                    )}
                </span>
            </button>
        </li>
    );
}

const RESERVATION_RESULT: Record<string, string> = {
    canceled: '취소',
    expired: '기간 만료',
    failed: '주문 실패',
};

/**
 * 끝난 주문. 예약은 주문이 나갔으면 그 주문이 목록에 있으므로, 주문으로 이어지지 않은 것(만료, 취소, 실패)과
 * 결과를 확인해야 하는 것만 따로 적는다.
 */
function History({
    orders,
    conditions,
    onMore,
}: {
    orders: ManualOrder[];
    conditions: ConditionalOrder[];
    onMore: (() => void) | null;
}) {
    /** 예약이 낸 주문은 그 예약의 이름으로 적는다. "시장가 매도"만 보이면 내가 판 적 없는 매도로 읽힌다. */
    const howOf = (o: ManualOrder) => {
        const kind = o.limitPrice ? `지정가 ${usd(Number(o.limitPrice))}` : '시장가';
        const reserved = reservationOf(o, conditions);
        return reserved ? `${reservationName(reserved)}으로 나간 ${kind}` : kind;
    };
    const rows = [
        ...orders.map((o) => ({
            key: `order-${o.id}`,
            at: o.createdAt,
            broker: o.broker,
            symbol: o.symbol,
            side: o.side,
            quantity: o.quantity,
            how: o.status === 'outside' ? '증권사 앱에서' : howOf(o),
            status:
                o.status !== 'outside' && o.filledQuantity > 0 && o.filledQuantity < o.quantity
                    ? `${o.quantity}주 중 ${o.filledQuantity}주 체결`
                    : orderStatus(o.status),
            price: o.status === 'outside' || o.filledQuantity > 0 ? o.filledPrice : null,
            bad: o.status === 'rejected' || o.status === 'error',
            note: reasonText(o.rejectReason),
        })),
        ...conditions
            .filter(
                (c) =>
                    c.status !== 'active' &&
                    (c.status !== 'triggered' || c.manualOrderId == null || c.note),
            )
            .map((c) => ({
                key: `reservation-${c.id}`,
                at: c.resolvedAt ?? c.createdAt,
                broker: c.broker,
                symbol: c.symbol,
                side: c.side,
                quantity: c.quantity,
                how: `예약, ${describeReservation(c)}`,
                // 나갔는데 이어진 주문 기록이 없다: 주문 직후의 잠깐이거나 그사이 서버가 멈췄다.
                status: RESERVATION_RESULT[c.status] ?? '주문 확인 필요',
                price: null,
                bad: c.status === 'failed' || c.status === 'triggered',
                note: reasonText(c.note),
            })),
    ].sort((a, b) => Date.parse(b.at) - Date.parse(a.at));

    if (rows.length === 0) {
        return (
            <p className="py-4 text-center text-xs text-neutral-500">아직 주문 내역이 없습니다.</p>
        );
    }
    return (
        <>
            <ul className="divide-line divide-y">
                {rows.map((r) => (
                    <li key={r.key} className="flex items-start justify-between gap-2 py-2 text-xs">
                        <span className="min-w-0">
                            <span className={sideTone(r.side)}>{sideLabel(r.side)}</span>{' '}
                            <span className="font-medium">{r.symbol}</span> {r.quantity}주
                            <span className="text-2xs block text-neutral-500">
                                {shortDateTime(r.at)}, {brokerLabel(r.broker)}, {r.how}
                            </span>
                            {r.note && (
                                <span className="text-2xs block text-yellow-500">{r.note}</span>
                            )}
                        </span>
                        <span
                            className={`shrink-0 text-right ${r.bad ? 'text-red-400' : 'text-neutral-300'}`}
                        >
                            {r.status}
                            {r.price && (
                                <span className="block font-mono text-neutral-100">
                                    {usd(Number(r.price))}
                                </span>
                            )}
                        </span>
                    </li>
                ))}
            </ul>
            {onMore && (
                <button
                    type="button"
                    onClick={onMore}
                    className="bg-fill mt-2 min-h-11 w-full rounded text-xs text-neutral-300"
                >
                    더 보기
                </button>
            )}
        </>
    );
}
