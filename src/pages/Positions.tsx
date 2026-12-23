import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { api, brokerLabel } from '@/lib/api';
import { Badge } from '@/components/Badge';
import { useOptimisticMutation } from '@/lib/useOptimisticMutation';
import { EmptyState } from '@/components/EmptyState';
import { ErrorMessage } from '@/components/ErrorMessage';
import { LoadingSkeleton } from '@/components/LoadingSkeleton';
import type { Position } from '@/lib/api';
import { describeBotExit, failureText, usd } from '@/lib/trade';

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

    // Optimistically drop the position from the list on close; restore on error.
    const closeMutation = useOptimisticMutation<
        Position,
        Position[],
        Awaited<ReturnType<typeof api.closePosition>>
    >({
        mutationFn: (position) => api.closePosition(position.id),
        queryKey: ['positions'],
        updater: (old, position) => old?.filter((p) => p.id !== position.id),
        onSuccess: ({ accepted, message }, { symbol }) =>
            setResult({
                ok: true,
                text: accepted
                    ? `${symbol} 매도 주문을 냈습니다. ${message ?? '체결은 아직 확인하지 못했습니다.'}`
                    : `${symbol} 포지션을 청산했습니다`,
            }),
        onError: (err) => setResult({ ok: false, text: failureText(err, '청산하지 못했습니다') }),
    });

    if (isLoading) return <LoadingSkeleton />;
    if (error) return <ErrorMessage error={error as Error} />;

    return (
        <div className="space-y-4">
            <h1 className="text-lg font-semibold">봇 포지션</h1>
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
            {!data?.length && <EmptyState message="활성 포지션이 없습니다" />}
            <ul className="space-y-2">
                {data?.map((position) => {
                    const borderColor =
                        position.side === 'long' ? 'border-l-green-500' : 'border-l-red-500';
                    const pnl = computePnlPercent(position);

                    return (
                        <li
                            key={position.id}
                            className={`rounded-lg border border-l-2 border-[#262626] ${borderColor} bg-[#141414] px-4 py-3`}
                        >
                            <div className="flex items-center justify-between">
                                <div className="flex items-center gap-2">
                                    <span className="text-sm font-semibold">{position.symbol}</span>
                                    {position.broker && (
                                        <Badge
                                            label={brokerLabel(position.broker)}
                                            variant="neutral"
                                        />
                                    )}
                                    <span
                                        className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                                            position.side === 'long'
                                                ? 'bg-green-500/10 text-green-400'
                                                : 'bg-red-500/10 text-red-400'
                                        }`}
                                    >
                                        {position.side === 'long' ? '매수' : '매도'}
                                    </span>
                                </div>
                                <div className="text-right">
                                    <span className="text-xs text-neutral-400">평가손익</span>
                                    <p
                                        className={`font-mono text-sm font-medium ${pnlColorClass(pnl)}`}
                                    >
                                        {formatPnl(pnl)}
                                    </p>
                                </div>
                            </div>
                            <div className="mt-2 flex items-center gap-4 text-xs text-neutral-400">
                                <span>
                                    수량{' '}
                                    <span className="font-mono text-[#fafafa]">
                                        {position.quantity}
                                    </span>
                                </span>
                                <span>
                                    평균가{' '}
                                    <span className="font-mono text-[#fafafa]">
                                        ${Number(position.avgPrice).toFixed(2)}
                                    </span>
                                </span>
                                {position.currentPrice && (
                                    <span>
                                        현재가{' '}
                                        <span className="font-mono text-[#fafafa]">
                                            ${Number(position.currentPrice).toFixed(2)}
                                        </span>
                                    </span>
                                )}
                                <span>
                                    진입{' '}
                                    <span className="text-[#fafafa]">
                                        {timeAgo(position.openedAt)}
                                    </span>
                                </span>
                            </div>
                            {describeBotExit(position) && (
                                <p className="mt-1.5 text-xs break-keep text-neutral-400">
                                    {describeBotExit(position)}
                                </p>
                            )}
                            <div className="mt-2">
                                {confirmingId === position.id ? (
                                    <div className="rounded-lg border border-red-500/20 bg-red-500/5 px-3 py-2">
                                        <p className="text-xs break-keep text-red-400">
                                            {position.broker && `${brokerLabel(position.broker)} `}
                                            {position.symbol} 봇 {position.quantity}주를 시장가로
                                            매도합니다
                                            {position.currentPrice &&
                                                ` (약 ${usd(Number(position.currentPrice) * position.quantity)})`}
                                            . 직접 산 주식은 팔지 않습니다.
                                        </p>
                                        <div className="mt-2 flex gap-2">
                                            <button
                                                type="button"
                                                onClick={() => {
                                                    setConfirmingId(null);
                                                    setResult(null);
                                                    closeMutation.mutate(position);
                                                }}
                                                className="min-h-[44px] rounded-md bg-red-600 px-4 py-1.5 text-xs font-medium text-white hover:bg-red-500 active:bg-red-700"
                                                aria-label={`${position.symbol} 포지션 청산`}
                                            >
                                                청산
                                            </button>
                                            <button
                                                type="button"
                                                onClick={() => setConfirmingId(null)}
                                                className="min-h-[44px] rounded-md border border-[#262626] px-4 py-1.5 text-xs text-neutral-400 hover:text-neutral-200 active:bg-[#262626]"
                                            >
                                                취소
                                            </button>
                                        </div>
                                    </div>
                                ) : (
                                    <button
                                        type="button"
                                        onClick={() => setConfirmingId(position.id)}
                                        className="min-h-[44px] rounded-md border border-red-500/30 px-3 py-1.5 text-xs font-medium text-red-400 transition-colors hover:bg-red-500/10 active:bg-red-500/10"
                                        aria-label={`${position.symbol} 포지션 청산`}
                                    >
                                        청산
                                    </button>
                                )}
                            </div>
                        </li>
                    );
                })}
            </ul>
        </div>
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
