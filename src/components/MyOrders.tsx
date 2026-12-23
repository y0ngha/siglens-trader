import { useEffect, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
    api,
    brokerLabel,
    type Account,
    type AccountHolding,
    type ConditionalOrder,
    type ManualOrder,
} from '@/lib/api';
import { Stepper } from '@/components/Stepper';
import { useConfirm } from '@/lib/useConfirm';
import { FIRST_PAGE, useConditions, useManualOrders } from '@/lib/useMyOrders';
import {
    describeCondition,
    describeExits,
    errorText,
    exitsOf,
    hasNoStop,
    isNoAnswer,
    isLiveOrder,
    myShare,
    orderStatus,
    priceStep,
    priceText,
    reasonText,
    recentEvents,
    reservationName,
    reservedAction,
    shortDateTime,
    sideLabel,
    sideTone,
    signed,
    signedUsd,
    stopFallsShort,
    tone,
    usd,
} from '@/lib/trade';

const ALL = 200;

export type ListTab = 'open' | 'holdings' | 'history';

/**
 * 대기, 보유, 내역. 대기 주문과 예약은 여기서 바로 고치고 취소한다.
 *
 * 대기와 내역은 모든 계좌의 것이고(행에 계좌 이름이 있다), 보유는 고른 계좌의 것이다.
 */
export function MyOrders({
    account,
    accounts = [account],
    chosenTab,
    onTab,
    onPick,
}: {
    account: Account;
    /** 모든 계좌. 예약에 팔 주식이 남아 있는지 본다. */
    accounts?: Account[];
    /** 아직 고르지 않았으면 null. 대기 주문이 있으면 대기, 없으면 보유를 보여준다. */
    chosenTab: ListTab | null;
    onTab: (tab: ListTab) => void;
    /** 그 계좌에서 그 종목을 연다. */
    onPick: (symbol: string, broker: string) => void;
}) {
    const [limit, setLimit] = useState(FIRST_PAGE);
    const orders = useManualOrders(limit);
    const conditions = useConditions();
    const live = (orders.data ?? []).filter(isLiveOrder);
    const reserved = (conditions.data ?? []).filter((c) => c.status === 'active');
    const waiting = live.length + reserved.length;
    const tab = chosenTab ?? (waiting > 0 ? 'open' : 'holdings');
    const failures = recentEvents(orders.data ?? [], conditions.data ?? []).filter(
        (e) => e.kind === 'failed',
    ).length;
    const failed = [
        orders.isError && '주문 내역을 불러오지 못했습니다.',
        conditions.isError && '예약을 불러오지 못했습니다.',
    ].filter(Boolean);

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
            {tab !== 'holdings' && failed.length > 0 && (
                <p role="alert" className="mt-2 text-xs text-yellow-500">
                    {failed.join(' ')}
                </p>
            )}
            {/* 못 읽었는데 비어 있으면 아무 말도 하지 않는다. "없습니다"로 읽히면 안 된다. */}
            {tab === 'open' && (waiting > 0 || failed.length === 0) && (
                <Waiting
                    orders={live}
                    reservations={reserved}
                    accounts={accounts}
                    onPick={onPick}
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
            {tab === 'history' && (orders.data || failed.length === 0) && (
                <History
                    orders={(orders.data ?? []).filter((o) => !isLiveOrder(o))}
                    conditions={conditions.data ?? []}
                    onMore={
                        limit === FIRST_PAGE && (orders.data?.length ?? 0) >= FIRST_PAGE
                            ? () => setLimit(ALL)
                            : null
                    }
                />
            )}
        </section>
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

type Notice = { ok: boolean; text: string } | null;
/** 취소하면 아래 줄이 올라온다. 이어서 닿은 손가락이 그 줄까지 취소하지 않게 잠깐 받지 않는다. */
const AFTER_CANCEL_MS = 1000;
interface QuantityChange {
    /** 고치기 시작할 때 보여준 수량. */
    from: number;
    to: number;
}

/** 대기 주문과 예약의 목록. 그 자리에서 고치고 취소한다. */
export function Waiting({
    orders,
    reservations,
    accounts = [],
    onPick,
}: {
    orders: ManualOrder[];
    reservations: ConditionalOrder[];
    accounts?: Account[];
    /** 그 계좌에서 그 종목을 연다. 이미 그 종목을 보고 있으면 넘기지 않는다. */
    onPick?: (symbol: string, broker: string) => void;
}) {
    const queryClient = useQueryClient();
    const [notice, setNotice] = useState<Notice>(null);
    const [editing, setEditing] = useState<string | null>(null);
    const refresh = () => {
        // 취소나 정정이 늦었으면 이미 체결됐다. 그 결과까지 바로 보여야 한다.
        for (const key of ['manual-orders', 'conditions', 'accounts']) {
            void queryClient.invalidateQueries({ queryKey: [key] });
        }
    };

    const cancel = useMutation({
        mutationFn: async (target: { order?: ManualOrder; reservation?: ConditionalOrder }) => {
            if (target.reservation) {
                await api.cancelCondition(target.reservation.id);
                return true;
            }
            const { order } = await api.cancelOrder(target.order!.id);
            return !isLiveOrder(order);
        },
        onMutate: () => setNotice(null),
        onSuccess: (done, { order, reservation }) => {
            // 무엇이 지워졌는지 가격까지 말한다. 비슷한 줄이 여럿이다.
            const what = order
                ? `${order.symbol} ${order.quantity}주 ${sideLabel(order.side)} 주문(${
                      order.limitPrice ? usd(Number(order.limitPrice)) : '시장가'
                  })`
                : `${reservation!.symbol} ${reservation!.quantity}주 ${reservationName(reservation!)}(${describeCondition(reservation!)})`;
            setNotice({
                ok: true,
                text: `${what}${done ? '을 취소했습니다.' : '의 취소를 요청했습니다.'}`,
            });
        },
        onError: (err) => setNotice({ ok: false, text: unsure(err, '취소') }),
        onSettled: () => {
            refresh();
            setResting(true);
        },
    });
    const [resting, setResting] = useState(false);
    useEffect(() => {
        if (!resting) return;
        const timer = setTimeout(() => setResting(false), AFTER_CANCEL_MS);
        return () => clearTimeout(timer);
    }, [resting]);
    const cancelAll = useMutation({
        mutationFn: async () => {
            // 한 건씩 낸다. 같은 종목의 취소가 겹치지 않고, 하나가 실패해도 나머지는 취소한다.
            let failures = 0;
            for (const o of orders) await api.cancelOrder(o.id).catch(() => failures++);
            for (const r of reservations) await api.cancelCondition(r.id).catch(() => failures++);
            return failures;
        },
        onMutate: () => setNotice(null),
        onSuccess: (failures) =>
            setNotice(
                failures === 0
                    ? { ok: true, text: '모두 취소했습니다.' }
                    : {
                          ok: false,
                          text: `${failures}건을 취소하지 못했습니다. 목록을 확인하세요.`,
                      },
            ),
        onSettled: refresh,
    });
    const all = useConfirm(() => cancelAll.mutate());
    const stops = reservations.filter((r) => r.side === 'sell' && r.condition === 'price_lte');
    const brokers = [...new Set([...orders, ...reservations].map((o) => brokerLabel(o.broker)))];
    const included = [
        brokers.length > 1 && brokers.join(', '),
        stops.length > 0 && `손절 ${stops.length}건 포함`,
    ].filter(Boolean);
    const amend = useMutation({
        mutationFn: async (change: {
            order?: ManualOrder;
            reservation?: ConditionalOrder;
            /** 바꾸지 않은 것은 null이다. */
            value: number | null;
            quantity: QuantityChange | null;
        }) => {
            const { order, reservation, value, quantity } = change;
            if (order) {
                await api.amendOrder(order.id, {
                    limitPrice: value ?? Number(order.limitPrice),
                    ...(quantity && { quantity: quantity.to, remaining: quantity.from }),
                });
            } else if (reservation) {
                await api.amendCondition(reservation.id, {
                    ...(quantity && { quantity: quantity.to }),
                    ...(value == null
                        ? {}
                        : reservation.triggerBasis
                          ? { triggerPct: value }
                          : { triggerPrice: value }),
                });
            }
        },
        onMutate: () => setNotice(null),
        onSuccess: (_, change) => {
            setEditing(null);
            setNotice({ ok: true, text: change.order ? '정정했습니다.' : '수정했습니다.' });
        },
        onError: (err, change) =>
            setNotice({ ok: false, text: unsure(err, change.order ? '정정' : '수정') }),
        onSettled: refresh,
    });
    const busy = cancel.isPending || resting || cancelAll.isPending || amend.isPending;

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
            {orders.length + reservations.length === 0 && (
                <p className="py-4 text-center text-xs text-neutral-500">
                    대기 중인 주문이 없습니다.
                </p>
            )}
            <ul className="divide-line divide-y">
                {orders.map((o) => {
                    const key = `order-${o.id}`;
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
                                        : orderStatus(o.status),
                                ]}
                                editLabel={o.limitPrice ? '정정' : null}
                                editing={editing === key}
                                onEdit={() => setEditing(editing === key ? null : key)}
                                onCancel={() => cancel.mutate({ order: o })}
                                onPick={onPick && (() => onPick(o.symbol, o.broker))}
                                busy={busy}
                            />
                            {editing === key && (
                                <EditForm
                                    field={{
                                        label: '가격',
                                        value: priceText(Number(o.limitPrice)),
                                    }}
                                    toward={o.side === 'buy' ? 1 : -1}
                                    quantity={rest}
                                    submitLabel="정정하기"
                                    busy={busy}
                                    onSubmit={(value, quantity) =>
                                        amend.mutate({ order: o, value, quantity })
                                    }
                                />
                            )}
                        </li>
                    );
                })}
                {reservations.map((r) => {
                    const key = `reservation-${r.id}`;
                    const pct = r.triggerPct == null ? null : Number(r.triggerPct);
                    return (
                        <li key={key} className="py-2">
                            <WaitingRow
                                symbol={r.symbol}
                                side={r.side}
                                what={reservedAction(r)}
                                quantity={r.quantity}
                                main={describeCondition(r)}
                                sub={[
                                    brokerLabel(r.broker),
                                    '예약',
                                    `${shortDateTime(r.expiresAt)}까지`,
                                    // 짝이 같이 걸려 있을 때만 세트다. 혼자 걸린 것도 묶음 번호는 있다.
                                    reservations.some(
                                        (o) =>
                                            o.id !== r.id && r.groupId && o.groupId === r.groupId,
                                    )
                                        ? '손절, 익절 세트'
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
                                onCancel={() => cancel.mutate({ reservation: r })}
                                onPick={onPick && (() => onPick(r.symbol, r.broker))}
                                busy={busy}
                            />
                            {editing === key && (
                                <EditForm
                                    field={
                                        pct != null
                                            ? {
                                                  label: pct > 0 ? '오르면 %' : '내리면 %',
                                                  value: String(Math.abs(pct)),
                                                  step: 0.5,
                                              }
                                            : r.triggerPrice != null
                                              ? {
                                                    label: '조건 가격',
                                                    value: priceText(Number(r.triggerPrice)),
                                                }
                                              : null
                                    }
                                    quantity={r.quantity}
                                    submitLabel="수정하기"
                                    busy={busy}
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
            </ul>
            {orders.length + reservations.length > 1 && (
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
                          ? `한 번 더 누르면 ${orders.length + reservations.length}건 모두 취소${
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
    quantity,
    main,
    sub,
    note,
    editLabel,
    editing,
    onEdit,
    onCancel,
    onPick,
    busy,
}: {
    symbol: string;
    side: string;
    /** 매수, 매도, 손절, 익절. */
    what?: string;
    quantity: number;
    main: string;
    sub: Array<string | null>;
    note?: string | null;
    editLabel: string | null;
    editing: boolean;
    onEdit: () => void;
    onCancel: () => void;
    onPick?: () => void;
    busy: boolean;
}) {
    const name = `${symbol} ${what} ${quantity}주`;
    const button = 'min-h-11 min-w-12 shrink-0 rounded px-2 text-xs disabled:opacity-40';
    const facts = (
        <>
            <span className="block text-sm">
                <span className={sideTone(side)}>{what}</span>{' '}
                <span className="font-medium">{symbol}</span> {quantity}주
            </span>
            <span className="block text-neutral-200 tabular-nums">{main}</span>
            <span className="text-2xs block text-neutral-400">
                {sub.filter(Boolean).join(', ')}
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
                    disabled={busy}
                    onClick={onEdit}
                    aria-label={`${name} ${editing ? '닫기' : editLabel}`}
                    className={`${button} bg-fill text-neutral-200`}
                >
                    {editing ? '닫기' : editLabel}
                </button>
            )}
            {/* 고치는 중에는 숨긴다. "닫기" 옆의 "취소"는 고치기를 그만두는 버튼으로 읽힌다. */}
            {!editing && (
                <button
                    type="button"
                    disabled={busy}
                    onClick={onCancel}
                    aria-label={`${name} 취소`}
                    className={`${button} bg-red-500/10 text-red-400`}
                >
                    취소
                </button>
            )}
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
    field,
    toward,
    quantity,
    submitLabel,
    busy,
    onSubmit,
}: {
    /** 가격이나 %. 장 시작, 장 마감 예약은 고칠 것이 수량뿐이라 null이다. */
    field: { label: string; value: string; step?: number } | null;
    /** 지정가가 어느 쪽으로 움직이면 바로 체결될 수 있나: 매수는 위(1), 매도는 아래(-1). 예약은 서버가 막아 준다. */
    toward?: 1 | -1;
    quantity: number;
    submitLabel: string;
    busy: boolean;
    onSubmit: (value: number | null, quantity: QuantityChange | null) => void;
}) {
    const [valueText, setValueText] = useState(field?.value ?? '');
    // 고치는 사이 일부 체결되면 남은 수량이 줄어든다. 처음 보여준 수량에서 바꿨는지를 본다.
    const [from] = useState(quantity);
    const [quantityText, setQuantityText] = useState(String(from));
    const value = Number(valueText);
    const nextQuantity = Number(quantityText);
    const same = nextQuantity === from && (field == null || value === Number(field.value));
    const valid = (field == null || value > 0) && nextQuantity > 0 && !same;
    const save = () =>
        onSubmit(
            field && value !== Number(field.value) ? value : null,
            nextQuantity === from ? null : { from, to: nextQuantity },
        );
    const change = field && !field.step ? value / Number(field.value) - 1 : 0;
    // 잘못 친 숫자가 그대로 나가지 않게: 가격이 크게 바뀌거나 수량이 늘면 두 번 누른다.
    const far = Math.abs(change) >= BIG_CHANGE;
    const more = nextQuantity > from;
    const sooner = toward != null && change * toward >= SOONER_CHANGE;
    const ask = far || more || sooner;
    const { armed, press, disarm } = useConfirm(save);
    useEffect(() => disarm(), [disarm, valueText, quantityText]);
    return (
        <div className="mt-2 grid grid-cols-2 gap-2">
            {field && (
                <div>
                    <p className="text-2xs mb-0.5 text-neutral-500">{field.label}</p>
                    <Stepper
                        label={field.label}
                        decimal
                        value={valueText}
                        onChange={setValueText}
                        onStep={(direction) => {
                            const step = field.step ?? priceStep(value || Number(field.value));
                            const next = Math.max(step, value + direction * step);
                            setValueText(
                                field.step ? String(Math.round(next * 100) / 100) : priceText(next),
                            );
                        }}
                    />
                </div>
            )}
            <div>
                <p className="text-2xs mb-0.5 text-neutral-500">수량</p>
                <Stepper
                    label="바꿀 수량"
                    value={quantityText}
                    onChange={setQuantityText}
                    onStep={(direction) =>
                        setQuantityText(String(Math.max(1, nextQuantity + direction)))
                    }
                />
            </div>
            {valid && ask && (
                <p className="col-span-2 text-xs text-yellow-500">
                    {far &&
                        `지금 걸린 가격보다 ${Math.round(Math.abs(change) * 100)}% ${change > 0 ? '높습니다' : '낮습니다'}. `}
                    {more && `수량을 ${from}주에서 ${nextQuantity}주로 늘립니다. `}
                    {sooner && '현재가를 지나면 바로 체결됩니다.'}
                </p>
            )}
            <button
                type="button"
                disabled={!valid || busy}
                onClick={ask ? press : save}
                className="bg-ink text-page col-span-2 min-h-11 rounded text-sm font-semibold disabled:opacity-40"
            >
                {busy ? '처리 중…' : armed ? `한 번 더 누르면 ${submitLabel}` : submitLabel}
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
    // 예약이 낸 주문은 그 예약의 이름으로 적는다. "시장가 매도"만 보이면 내가 판 적 없는 매도로 읽힌다.
    const byOrder = new Map(conditions.map((c) => [c.manualOrderId, c]));
    const rows = [
        ...orders.map((o) => ({
            key: `order-${o.id}`,
            at: o.createdAt,
            broker: o.broker,
            symbol: o.symbol,
            side: o.side,
            quantity: o.quantity,
            how:
                o.status === 'outside'
                    ? '증권사 앱에서'
                    : byOrder.has(o.id)
                      ? `${reservationName(byOrder.get(o.id)!)}으로 나간 시장가`
                      : o.limitPrice
                        ? `지정가 ${usd(Number(o.limitPrice))}`
                        : '시장가',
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
                how: `예약, ${describeCondition(c)}`,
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
