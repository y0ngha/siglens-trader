import { useState } from 'react';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
    api,
    brokerLabel,
    type Account,
    type AccountHolding,
    type ConditionalOrder,
    type ManualOrder,
} from '@/lib/api';
import { Stepper } from '@/components/Stepper';
import {
    describeCondition,
    errorText,
    isLiveOrder,
    orderStatus,
    priceStep,
    priceText,
    reasonText,
    sideLabel,
    sideTone,
    signed,
    signedUsd,
    tone,
    usd,
} from '@/lib/trade';

const REFRESH_MS = 10_000;
/** 대기 주문이 있으면 더 자주 읽는다. 체결이 바로 보여야 한다. */
const LIVE_REFRESH_MS = 4000;
const FIRST_PAGE = 30;
const ALL = 200;

export type ListTab = 'open' | 'holdings' | 'history';

export function useManualOrders(limit = FIRST_PAGE) {
    return useQuery({
        queryKey: ['manual-orders', limit] as const,
        queryFn: ({ queryKey: [, qLimit], signal }) => api.getManualOrders(qLimit, signal),
        refetchInterval: (query) =>
            query.state.data?.some(isLiveOrder) ? LIVE_REFRESH_MS : REFRESH_MS,
        placeholderData: keepPreviousData,
    });
}
export function useConditions() {
    return useQuery({
        queryKey: ['conditions'],
        queryFn: ({ signal }) => api.getConditions(signal),
        refetchInterval: REFRESH_MS,
    });
}

/**
 * 대기, 보유, 내역. 대기 주문과 예약은 여기서 바로 고치고 취소한다.
 *
 * 대기와 내역은 모든 계좌의 것이고(행에 계좌 이름이 있다), 보유는 고른 계좌의 것이다.
 */
export function MyOrders({
    account,
    chosenTab,
    onTab,
    onPick,
}: {
    account: Account;
    /** 아직 고르지 않았으면 null. 대기 주문이 있으면 대기, 없으면 보유를 보여준다. */
    chosenTab: ListTab | null;
    onTab: (tab: ListTab) => void;
    onPick: (symbol: string, side: 'buy' | 'sell') => void;
}) {
    const [limit, setLimit] = useState(FIRST_PAGE);
    const orders = useManualOrders(limit);
    const conditions = useConditions();
    const live = (orders.data ?? []).filter(isLiveOrder);
    const reserved = (conditions.data ?? []).filter((c) => c.status === 'active');
    const waiting = live.length + reserved.length;
    const tab = chosenTab ?? (waiting > 0 ? 'open' : 'holdings');
    const failed = [
        orders.isError && '주문 내역을 불러오지 못했습니다.',
        conditions.isError && '예약을 불러오지 못했습니다.',
    ].filter(Boolean);

    return (
        <section className="rounded-lg border border-[#262626] bg-[#141414] p-3">
            <div className="flex gap-1" role="tablist" aria-label="내 주문">
                {(
                    [
                        ['open', `대기${waiting > 0 ? ` ${waiting}` : ''}`],
                        ['holdings', '보유'],
                        ['history', '내역'],
                    ] as const
                ).map(([value, text]) => (
                    <button
                        key={value}
                        type="button"
                        role="tab"
                        aria-selected={tab === value}
                        onClick={() => onTab(value)}
                        className={`min-h-11 flex-1 rounded text-sm ${
                            tab === value
                                ? 'bg-[#262626] font-medium text-neutral-100'
                                : 'text-neutral-500'
                        }`}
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
                <Waiting orders={live} reservations={reserved} onPick={onPick} />
            )}
            {tab === 'holdings' && <Holdings account={account} onPick={(s) => onPick(s, 'sell')} />}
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

type Notice = { ok: boolean; text: string } | null;

function Waiting({
    orders,
    reservations,
    onPick,
}: {
    orders: ManualOrder[];
    reservations: ConditionalOrder[];
    onPick: (symbol: string, side: 'buy' | 'sell') => void;
}) {
    const queryClient = useQueryClient();
    const [notice, setNotice] = useState<Notice>(null);
    const [editing, setEditing] = useState<string | null>(null);
    const [confirmAll, setConfirmAll] = useState(false);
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
        onSuccess: (done, target) => {
            const o = (target.order ?? target.reservation)!;
            setNotice({
                ok: true,
                text: `${o.symbol} ${o.quantity}주 ${sideLabel(o.side)} ${
                    target.order ? '주문' : '예약'
                }${done ? '을 취소했습니다.' : '의 취소를 요청했습니다.'}`,
            });
        },
        onError: (err) => setNotice({ ok: false, text: errorText(err) }),
        onSettled: refresh,
    });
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
        onSettled: () => {
            setConfirmAll(false);
            refresh();
        },
    });
    const amend = useMutation({
        mutationFn: async (change: {
            order?: ManualOrder;
            reservation?: ConditionalOrder;
            value: number | null;
            quantity: number;
        }) => {
            const { order, reservation, value, quantity } = change;
            if (order) {
                const rest = order.quantity - order.filledQuantity;
                await api.amendOrder(order.id, {
                    limitPrice: value!,
                    ...(quantity === rest ? {} : { quantity }),
                });
            } else if (reservation) {
                await api.amendCondition(reservation.id, {
                    quantity,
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
        onError: (err) => setNotice({ ok: false, text: errorText(err) }),
        onSettled: refresh,
    });
    const busy = cancel.isPending || cancelAll.isPending || amend.isPending;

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
            <ul className="divide-y divide-[#262626]">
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
                                onPick={() => onPick(o.symbol, o.side)}
                                busy={busy}
                            />
                            {editing === key && (
                                <EditForm
                                    field={{
                                        label: '가격',
                                        value: priceText(Number(o.limitPrice)),
                                    }}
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
                                quantity={r.quantity}
                                main={describeCondition(r)}
                                sub={[
                                    brokerLabel(r.broker),
                                    '예약',
                                    r.condition === 'at_open' || r.condition === 'at_close'
                                        ? null
                                        : `${shortTime(r.expiresAt)}까지`,
                                    r.groupId ? '손절, 익절 세트' : null,
                                ]}
                                note={reasonText(r.note)}
                                editLabel="수정"
                                editing={editing === key}
                                onEdit={() => setEditing(editing === key ? null : key)}
                                onCancel={() => cancel.mutate({ reservation: r })}
                                onPick={() => onPick(r.symbol, r.side)}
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
                    onClick={() => (confirmAll ? cancelAll.mutate() : setConfirmAll(true))}
                    className={`mt-2 min-h-11 w-full rounded text-xs disabled:opacity-40 ${
                        confirmAll ? 'bg-red-500 text-white' : 'bg-[#1f1f1f] text-neutral-300'
                    }`}
                >
                    {cancelAll.isPending
                        ? '취소하는 중…'
                        : confirmAll
                          ? `한 번 더 누르면 ${orders.length + reservations.length}건 모두 취소`
                          : '전체 취소'}
                </button>
            )}
        </>
    );
}

function WaitingRow({
    symbol,
    side,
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
    quantity: number;
    main: string;
    sub: Array<string | null>;
    note?: string | null;
    editLabel: string | null;
    editing: boolean;
    onEdit: () => void;
    onCancel: () => void;
    onPick: () => void;
    busy: boolean;
}) {
    const name = `${symbol} ${sideLabel(side)} ${quantity}주`;
    const button = 'min-h-11 min-w-12 shrink-0 rounded px-2 text-xs disabled:opacity-40';
    return (
        <div className="flex items-center gap-1.5">
            <button
                type="button"
                onClick={onPick}
                aria-label={`${symbol} 열기`}
                className="min-h-11 min-w-0 flex-1 text-left text-xs"
            >
                <span className="block text-sm">
                    <span className={sideTone(side)}>{sideLabel(side)}</span>{' '}
                    <span className="font-medium">{symbol}</span> {quantity}주
                </span>
                <span className="block font-mono text-neutral-200">{main}</span>
                <span className="block text-[11px] text-neutral-500">
                    {sub.filter(Boolean).join(', ')}
                </span>
                {note && <span className="block text-[11px] text-yellow-500">{note}</span>}
            </button>
            {editLabel && (
                <button
                    type="button"
                    disabled={busy}
                    onClick={onEdit}
                    aria-label={`${name} ${editing ? '닫기' : editLabel}`}
                    className={`${button} bg-[#1f1f1f] text-neutral-200`}
                >
                    {editing ? '닫기' : editLabel}
                </button>
            )}
            <button
                type="button"
                disabled={busy}
                onClick={onCancel}
                aria-label={`${name} 취소`}
                className={`${button} bg-[#2a1a1a] text-red-400`}
            >
                취소
            </button>
        </div>
    );
}

/** 대기 주문과 예약을 그 자리에서 고친다. 열어서 고치고 누르는 것이 두 단계라 확인을 또 받지 않는다. */
function EditForm({
    field,
    quantity,
    submitLabel,
    busy,
    onSubmit,
}: {
    /** 가격이나 %. 장 시작, 장 마감 예약은 고칠 것이 수량뿐이라 null이다. */
    field: { label: string; value: string; step?: number } | null;
    quantity: number;
    submitLabel: string;
    busy: boolean;
    onSubmit: (value: number | null, quantity: number) => void;
}) {
    const [valueText, setValueText] = useState(field?.value ?? '');
    const [quantityText, setQuantityText] = useState(String(quantity));
    const value = Number(valueText);
    const nextQuantity = Number(quantityText);
    const same = nextQuantity === quantity && (field == null || value === Number(field.value));
    const valid = (field == null || value > 0) && nextQuantity > 0 && !same;
    return (
        <div className="mt-2 grid grid-cols-2 gap-2">
            {field && (
                <div>
                    <p className="mb-0.5 text-[11px] text-neutral-500">{field.label}</p>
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
                <p className="mb-0.5 text-[11px] text-neutral-500">수량</p>
                <Stepper
                    label="바꿀 수량"
                    value={quantityText}
                    onChange={setQuantityText}
                    onStep={(direction) =>
                        setQuantityText(String(Math.max(1, nextQuantity + direction)))
                    }
                />
            </div>
            <button
                type="button"
                disabled={!valid || busy}
                onClick={() => onSubmit(field ? value : null, nextQuantity)}
                className="col-span-2 min-h-11 rounded bg-neutral-200 text-sm font-semibold text-black disabled:opacity-40"
            >
                {busy ? '처리 중…' : submitLabel}
            </button>
        </div>
    );
}

function Holdings({ account, onPick }: { account: Account; onPick: (symbol: string) => void }) {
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
    const cost = account.holdings.reduce((sum, h) => sum + h.avgPrice * h.quantity, 0);
    return (
        <>
            <p className="mt-2 flex items-baseline justify-between text-xs text-neutral-400">
                <span>
                    {brokerLabel(account.broker)} 평가금액{' '}
                    <span className="font-mono text-neutral-100">{usd(value)}</span>
                </span>
                {cost > 0 && (
                    <span className={`font-mono ${tone(value - cost)}`} data-testid="total-pnl">
                        {signedUsd(value - cost)} ({signed((value / cost - 1) * 100)}%)
                    </span>
                )}
            </p>
            <ul className="mt-1 divide-y divide-[#262626]">
                {account.holdings.map((h) => (
                    <HoldingRow key={h.symbol} holding={h} onPick={() => onPick(h.symbol)} />
                ))}
            </ul>
        </>
    );
}

function HoldingRow({ holding: h, onPick }: { holding: AccountHolding; onPick: () => void }) {
    const pnl = (h.currentPrice - h.avgPrice) * h.quantity;
    return (
        <li>
            <button
                type="button"
                onClick={onPick}
                aria-label={`${h.symbol} 선택`}
                className="flex min-h-11 w-full items-center justify-between gap-2 py-2 text-left"
            >
                <span>
                    <span className="text-sm font-medium">{h.symbol}</span>
                    <span className="block text-[11px] text-neutral-500">
                        {h.quantity}주{h.avgPrice > 0 && `, 평단 ${usd(h.avgPrice)}`}
                        {h.botQuantity > 0 && `, 봇 ${h.botQuantity}주`}
                    </span>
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

const shortTime = (iso: string) =>
    new Date(iso).toLocaleString('ko-KR', {
        month: 'numeric',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
    });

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
    const rows = [
        ...orders.map((o) => ({
            key: `order-${o.id}`,
            at: o.createdAt,
            broker: o.broker,
            symbol: o.symbol,
            side: o.side,
            quantity: o.quantity,
            how: o.limitPrice ? `지정가 ${usd(Number(o.limitPrice))}` : '시장가',
            status:
                o.filledQuantity > 0 && o.filledQuantity < o.quantity
                    ? `${o.quantity}주 중 ${o.filledQuantity}주 체결`
                    : orderStatus(o.status),
            price: o.filledQuantity > 0 ? o.filledPrice : null,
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
            <ul className="divide-y divide-[#262626]">
                {rows.map((r) => (
                    <li key={r.key} className="flex items-start justify-between gap-2 py-2 text-xs">
                        <span className="min-w-0">
                            <span className={sideTone(r.side)}>{sideLabel(r.side)}</span>{' '}
                            <span className="font-medium">{r.symbol}</span> {r.quantity}주
                            <span className="block text-[11px] text-neutral-500">
                                {shortTime(r.at)}, {brokerLabel(r.broker)}, {r.how}
                            </span>
                            {r.note && (
                                <span className="block text-[11px] text-yellow-500">{r.note}</span>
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
                    className="mt-2 min-h-11 w-full rounded bg-[#1f1f1f] text-xs text-neutral-300"
                >
                    더 보기
                </button>
            )}
        </>
    );
}
