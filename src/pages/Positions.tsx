import { useQuery } from '@tanstack/react-query';
import { useState, useRef, useEffect } from 'react';
import { api, brokerLabel } from '@/lib/api';
import { Badge } from '@/components/Badge';
import { useOptimisticMutation } from '@/lib/useOptimisticMutation';
import { EmptyState } from '@/components/EmptyState';
import { ErrorMessage } from '@/components/ErrorMessage';
import { LoadingSkeleton } from '@/components/LoadingSkeleton';
import type { Position } from '@/lib/api';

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
    const [closeError, setCloseError] = useState<string | null>(null);
    // Track which position row is awaiting close confirmation (only one at a time).
    const [confirmingId, setConfirmingId] = useState<number | null>(null);
    // Hold the dismiss timer so repeated failures reset it (no early clear) and it
    // is cleaned up on unmount (no stray setState / leak).
    const errorTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    useEffect(() => {
        return () => {
            if (errorTimerRef.current) clearTimeout(errorTimerRef.current);
        };
    }, []);

    const { data, isLoading, error } = useQuery({
        queryKey: ['positions'],
        queryFn: ({ signal }) => api.getPositions(signal),
        refetchInterval: 30_000,
    });

    // Optimistically drop the position from the list on close; restore on error.
    const closeMutation = useOptimisticMutation<number, Position[]>({
        mutationFn: (id) => api.closePosition(id),
        queryKey: ['positions'],
        updater: (old, id) => old?.filter((p) => p.id !== id),
        onError: () => {
            setCloseError('포지션 청산에 실패했습니다');
            if (errorTimerRef.current) clearTimeout(errorTimerRef.current);
            errorTimerRef.current = setTimeout(() => setCloseError(null), 3000);
        },
    });

    if (isLoading) return <LoadingSkeleton />;
    if (error) return <ErrorMessage error={error as Error} />;
    if (!data || data.length === 0) return <EmptyState message="활성 포지션이 없습니다" />;

    return (
        <div className="space-y-4">
            <h1 className="text-lg font-semibold">포지션</h1>
            {closeError && (
                <div
                    role="status"
                    className="rounded-lg border border-red-500/20 bg-red-500/5 p-3 text-sm text-red-400"
                >
                    {closeError}
                </div>
            )}
            <ul className="space-y-2">
                {data.map((position) => {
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
                                        {position.side === 'long' ? '롱' : '숏'}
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
                            <div className="mt-2">
                                {confirmingId === position.id ? (
                                    <div className="rounded-lg border border-red-500/20 bg-red-500/5 px-3 py-2">
                                        <p className="text-xs text-red-400">
                                            정말 청산하시겠습니까?
                                        </p>
                                        <div className="mt-2 flex gap-2">
                                            <button
                                                type="button"
                                                onClick={() => {
                                                    setConfirmingId(null);
                                                    closeMutation.mutate(position.id);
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
