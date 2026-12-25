import { useMutation, useMutationState, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useNavigate } from 'react-router';
import { api, brokerLabel } from '@/lib/api';
import { Badge } from '@/components/Badge';
import { Holdings } from '@/components/MyOrders';
import { CARD, Facts } from '@/components/Panel';
import { refreshMine } from '@/lib/refresh';
import { followAccounts, useConditions } from '@/lib/useMyOrders';
import { ErrorMessage } from '@/components/ErrorMessage';
import { LoadingSkeleton } from '@/components/LoadingSkeleton';
import type { Account, Position } from '@/lib/api';
import { botExitFacts, failureText, myShare, usd } from '@/lib/trade';

/**
 * Compute unrealized P&L percentage based on currentPrice vs avgPrice.
 * For short positions, profit is inverted.
 */
function computePnlPercent(position: Position): number | null {
    if (!position.currentPrice) return null;
    const avg = parseFloat(position.avgPrice);
    const current = parseFloat(position.currentPrice);
    if (avg === 0) return null;
    const raw = ((current - avg) / avg) * 100;
    return position.side === 'long' ? raw : -raw;
}

function formatPnl(pnl: number | null): string {
    if (pnl === null) return '-';
    const sign = pnl >= 0 ? '+' : '';
    return `${sign}${pnl.toFixed(2)}%`;
}

function pnlColorClass(pnl: number | null): string {
    if (pnl === null) return 'text-neutral-400';
    if (pnl > 0) return 'text-green-400';
    if (pnl < 0) return 'text-red-400';
    return 'text-neutral-400';
}

/** 보낸 청산의 `mutationKey`. */
const CLOSING = ['closing'];

export function PositionsPage() {
    // 결과는 다음 것을 누를 때까지 둔다. 시간으로 지우면 못 보고 지나간다.
    const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
    // Track which position row is awaiting close confirmation (only one at a time).
    const [confirmingId, setConfirmingId] = useState<number | null>(null);

    const { data, isLoading, error } = useQuery({
        queryKey: ['positions'],
        queryFn: ({ signal }) => api.getPositions(signal),
        refetchInterval: 30_000,
    });

    // 답이 올 때까지 그 줄에 "청산 중"이라고 적어 둔다. 미리 지우면 실패하거나 아직 체결되지 않았을 때 되살아난다.
    const queryClient = useQueryClient();
    const closeMutation = useMutation({
        mutationKey: CLOSING,
        mutationFn: (position: Position) => api.closePosition(position.id),
        onMutate: () => setResult(null),
        onSuccess: ({ accepted, message }, { id, symbol }) => {
            if (!accepted) {
                queryClient.setQueryData<Position[]>(['positions'], (old) =>
                    old?.filter((p) => p.id !== id),
                );
            }
            const text = accepted
                ? `${symbol} 매도 주문을 냈습니다. ${message ?? '아직 체결 전입니다.'}`
                : `${symbol} 포지션을 청산했습니다`;
            // 겹쳐 누른 것 가운데 앞의 것이 실패했으면 그 말을 덮지 않는다.
            setResult((said) => (said && !said.ok ? said : { ok: true, text }));
        },
        onError: (err, { symbol }) =>
            setResult({
                ok: false,
                text: `${symbol}: ${failureText(err, '청산하지 못했습니다')}`,
            }),
        onSettled: () => {
            void refreshMine(queryClient, ['positions', 'accounts', 'conditions']);
            // 잔고가 늦게 바뀌면 방금 판 봇의 주식이 "직접 산 주식"으로 보인다.
            followAccounts(queryClient);
        },
    });
    const closing = useMutationState({
        filters: { mutationKey: CLOSING, status: 'pending' },
        select: ({ state }) => (state.variables as Position).id,
    });

    const accounts = useQuery({
        queryKey: ['accounts'],
        queryFn: ({ signal }) => api.getAccounts(signal),
        refetchInterval: 30_000,
    });
    const conditions = useConditions();
    const status = useQuery({
        queryKey: ['status'],
        queryFn: ({ signal }) => api.getStatus(signal),
        refetchInterval: 30_000,
    });
    const botOff = status.data?.tradingEnabled === false;
    const navigate = useNavigate();
    const open = (symbol: string, broker?: string) =>
        navigate(`/trade?${new URLSearchParams({ symbol, ...(broker && { account: broker }) })}`);

    if (isLoading) return <LoadingSkeleton />;

    const unbooked = (accounts.data ?? []).flatMap(unbookedOf);

    return (
        <div className="mx-auto max-w-xl space-y-5">
            <h1 className="text-lg font-semibold">포지션</h1>
            {result && (
                <div
                    role="status"
                    className={`rounded-lg border p-3 text-sm ${
                        result.ok
                            ? 'border-green-500/20 bg-green-500/5 text-green-400'
                            : 'border-red-500/20 bg-red-500/5 text-red-400'
                    }`}
                >
                    {result.text}
                </div>
            )}
            <section>
                <SectionTitle name="봇이 산 주식" count={data?.length} />
                {error ? (
                    <ErrorMessage error={error as Error} />
                ) : (
                    data?.length === 0 &&
                    unbooked.length === 0 && (
                        <p className={`${CARD} text-xs text-neutral-500`}>없습니다.</p>
                    )
                )}
                {botOff && !!data?.length && (
                    <p role="alert" className="px-1 pb-1.5 text-xs text-yellow-500">
                        자동매매가 꺼져 있어 손절도 매도도 하지 않습니다.
                    </p>
                )}
                <ul className="space-y-2">
                    {data?.map((position) => (
                        <BotPosition
                            key={position.id}
                            position={position}
                            botOff={botOff}
                            confirming={confirmingId === position.id}
                            closing={closing.includes(position.id)}
                            onAsk={(asking) => setConfirmingId(asking ? position.id : null)}
                            onClose={() => {
                                setConfirmingId(null);
                                setResult(null);
                                closeMutation.mutate(position);
                            }}
                            onOpen={() => open(position.symbol, position.broker)}
                        />
                    ))}
                    {unbooked.map((u) => (
                        <li key={`${u.broker}:${u.symbol}`} className={`${CARD} text-xs`}>
                            <span className="text-sm font-semibold">{u.symbol}</span>{' '}
                            {brokerLabel(u.broker)} {u.quantity}주
                            <span className="block text-neutral-400">
                                봇 매수의 결과를 확인하는 중입니다.
                            </span>
                        </li>
                    ))}
                </ul>
            </section>
            <section>
                <SectionTitle
                    name="직접 산 주식"
                    count={
                        accounts.data?.some((a) => a.holdings == null)
                            ? undefined
                            : accounts.data?.flatMap((a) => mineOf(a)!).length
                    }
                />
                {accounts.error && !accounts.data && (
                    <p role="alert" className={`${CARD} text-xs text-yellow-500`}>
                        계좌를 불러오지 못했습니다.
                    </p>
                )}
                <div className="space-y-2">
                    {accounts.data?.map((a) => {
                        const holdings = mineOf(a);
                        return (
                            <div key={a.broker} className={CARD}>
                                {holdings?.length === 0 ? (
                                    <p className="text-xs text-neutral-500">
                                        {brokerLabel(a.broker)}: 없습니다.
                                    </p>
                                ) : (
                                    <Holdings
                                        account={{ ...a, holdings }}
                                        reserved={
                                            conditions.data?.filter(
                                                (c) =>
                                                    c.status === 'active' && c.broker === a.broker,
                                            ) ?? null
                                        }
                                        onPick={(symbol) => open(symbol, a.broker)}
                                    />
                                )}
                            </div>
                        );
                    })}
                </div>
            </section>
        </div>
    );
}

/** 이 계좌에서 직접 산 주식. 봇과 섞인 종목은 봇 몫을 뺀다(소수 주도 내 것이다). 보유를 못 읽었으면 null이다. */
const mineOf = (account: Account) =>
    account.holdings
        ?.filter((h) => h.quantity - h.botQuantity > 1e-6)
        .map((h) => {
            const { quantity, avgPrice, blended } = myShare(h);
            // 셀 수 없는 평단은 적지 않는다.
            return { ...h, quantity, avgPrice: blended ? 0 : avgPrice, botQuantity: 0 };
        }) ?? null;

/** 봇의 주식인데 아직 포지션에 오르지 않은 것: 결과를 확인하는 중인 봇 매수. */
const unbookedOf = ({ broker, holdings }: Account) =>
    (holdings ?? []).flatMap(({ symbol, botUnbooked: quantity }) =>
        quantity ? [{ symbol, broker, quantity }] : [],
    );

function SectionTitle({ name, count }: { name: string; count: number | undefined }) {
    return (
        <h2 className="px-1 pb-1.5 text-sm font-medium text-neutral-400">
            {name} {count != null && <span className="tabular-nums">{count}</span>}
        </h2>
    );
}

function BotPosition({
    position,
    botOff,
    confirming,
    closing,
    onAsk,
    onClose,
    onOpen,
}: {
    position: Position;
    /** 자동매매가 꺼져 있다. 봇이 언제 파는지 적으면 손절이 살아 있는 줄 안다. */
    botOff: boolean;
    confirming: boolean;
    /** 청산 주문의 답을 기다리고 있다. */
    closing: boolean;
    onAsk: (asking: boolean) => void;
    onClose: () => void;
    onOpen: () => void;
}) {
    const pnl = computePnlPercent(position);
    const rule = botOff ? null : botExitFacts(position);
    const button = 'min-h-11 rounded-md px-4 text-xs font-medium';
    return (
        <li className={CARD}>
            <button
                type="button"
                onClick={onOpen}
                className="flex min-h-11 w-full items-center justify-between gap-2 text-left"
            >
                <span className="flex items-center gap-2">
                    <span className="text-sm font-semibold">{position.symbol}</span>
                    {position.broker && (
                        <Badge label={brokerLabel(position.broker)} variant="neutral" />
                    )}
                </span>
                <span className={`text-sm font-medium tabular-nums ${pnlColorClass(pnl)}`}>
                    {formatPnl(pnl)}
                </span>
            </button>
            <div className="border-line border-t pt-2">
                <Facts
                    items={[
                        ['수량', `${position.quantity}주`],
                        ['평균가', usd(Number(position.avgPrice))],
                        [
                            '현재가',
                            position.currentPrice ? usd(Number(position.currentPrice)) : '-',
                        ],
                        ['진입', timeAgo(position.openedAt)],
                    ]}
                />
            </div>
            {rule && (
                <div className="border-line mt-2 border-t pt-2">
                    <Facts items={rule} />
                </div>
            )}
            {confirming ? (
                <div className="mt-3 rounded-lg border border-red-500/20 bg-red-500/5 px-3 py-2">
                    <p className="text-xs break-keep text-red-400">
                        {position.broker && `${brokerLabel(position.broker)} `}
                        {position.symbol} 봇 {position.quantity}주를 시장가로 매도합니다
                        {position.currentPrice &&
                            ` (약 ${usd(Number(position.currentPrice) * position.quantity)})`}
                    </p>
                    <div className="mt-2 flex gap-2">
                        <button
                            type="button"
                            onClick={onClose}
                            className={`${button} bg-red-600 text-white hover:bg-red-500 active:bg-red-700`}
                            aria-label={`${position.symbol} 포지션 청산`}
                        >
                            청산
                        </button>
                        <button
                            type="button"
                            onClick={() => onAsk(false)}
                            className={`${button} border-line active:bg-fill-strong border text-neutral-400 hover:text-neutral-200`}
                        >
                            취소
                        </button>
                    </div>
                </div>
            ) : (
                <button
                    type="button"
                    disabled={closing}
                    onClick={() => onAsk(true)}
                    className={`${button} mt-3 w-full border border-red-500/30 text-red-400 transition-colors hover:bg-red-500/10 active:bg-red-500/10 disabled:opacity-50`}
                    aria-label={`${position.symbol} 포지션 청산`}
                >
                    {closing ? '청산 중…' : '청산'}
                </button>
            )}
        </li>
    );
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
