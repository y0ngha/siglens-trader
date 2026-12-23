import { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { api, brokerLabel } from '@/lib/api';
import type { PendingOrder } from '@/lib/api';
import { Badge } from '@/components/Badge';
import { EmptyState } from '@/components/EmptyState';
import { ErrorMessage } from '@/components/ErrorMessage';
import { LoadingSkeleton } from '@/components/LoadingSkeleton';
import { errorText, failureText, sideLabel, usd } from '@/lib/trade';
import { useConfirm } from '@/lib/useConfirm';

function timeRemaining(expiresAt: string): string {
    const diff = new Date(expiresAt).getTime() - Date.now();
    if (diff <= 0) return '만료됨';
    const minutes = Math.floor(diff / 60_000);
    if (minutes < 60) return `${minutes}분 남음`;
    const hours = Math.floor(minutes / 60);
    return `${hours}시간 ${minutes % 60}분 남음`;
}

export function PendingPage() {
    const queryClient = useQueryClient();
    const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(
        null,
    );

    const {
        data: orders,
        isLoading,
        error,
    } = useQuery({
        queryKey: ['pending'],
        queryFn: ({ signal }) => api.getPending(signal),
        refetchInterval: 10_000,
    });

    // 결과는 다음 것을 누를 때까지 둔다. 시간으로 지우면 못 보고 지나간다.
    const approveMutation = useMutation({
        mutationFn: (id: number) => api.approveOrder(id),
        onMutate: async (id) => {
            setFeedback(null);
            await queryClient.cancelQueries({ queryKey: ['pending'] });
            const previous = queryClient.getQueryData<PendingOrder[]>(['pending']);
            queryClient.setQueryData<PendingOrder[]>(['pending'], (old) =>
                old?.filter((o) => o.id !== id),
            );
            return { previous };
        },
        onSuccess: ({ accepted, message }) =>
            setFeedback({
                type: 'success',
                message: accepted
                    ? `주문을 냈습니다. ${message ?? '체결은 아직 확인하지 못했습니다.'}`
                    : '승인한 주문이 체결됐습니다',
            }),
        onError: (err, _id, context) => {
            if (context?.previous) {
                queryClient.setQueryData(['pending'], context.previous);
            }
            setFeedback({ type: 'error', message: failureText(err, '승인하지 못했습니다') });
        },
        onSettled: () => queryClient.invalidateQueries({ queryKey: ['pending'] }),
    });

    const rejectMutation = useMutation({
        mutationFn: (id: number) => api.rejectOrder(id),
        onMutate: async (id) => {
            setFeedback(null);
            await queryClient.cancelQueries({ queryKey: ['pending'] });
            const previous = queryClient.getQueryData<PendingOrder[]>(['pending']);
            queryClient.setQueryData<PendingOrder[]>(['pending'], (old) =>
                old?.filter((o) => o.id !== id),
            );
            return { previous };
        },
        onSuccess: () =>
            setFeedback({ type: 'success', message: '거부했습니다. 주문은 나가지 않습니다' }),
        onError: (err, _id, context) => {
            if (context?.previous) {
                queryClient.setQueryData(['pending'], context.previous);
            }
            setFeedback({ type: 'error', message: `거부하지 못했습니다: ${errorText(err)}` });
        },
        onSettled: () => queryClient.invalidateQueries({ queryKey: ['pending'] }),
    });

    if (isLoading) return <LoadingSkeleton />;
    if (error) return <ErrorMessage error={error as Error} />;

    return (
        <div className="space-y-4">
            <h1 className="text-lg font-semibold">승인 대기</h1>

            {feedback && (
                <div
                    role="status"
                    className={`rounded-lg p-3 text-sm ${
                        feedback.type === 'error'
                            ? 'border border-red-500/20 bg-red-500/5 text-red-400'
                            : 'border border-green-500/20 bg-green-500/5 text-green-400'
                    }`}
                >
                    {feedback.message}
                </div>
            )}

            {!orders?.length ? (
                // 마지막 하나를 승인한 직후에도 그 결과는 위에 남아 있어야 한다.
                <EmptyState message="승인 대기 중인 주문이 없습니다" />
            ) : (
                <p className="text-xs text-neutral-400">승인하면 바로 시장가로 주문합니다.</p>
            )}
            <ul className="space-y-3">
                {orders?.map((order) => {
                    const isExpired = new Date(order.expiresAt) < new Date();
                    const isMutating = approveMutation.isPending || rejectMutation.isPending;

                    return (
                        <li
                            key={order.id}
                            className="rounded-lg border border-[#262626] bg-[#141414] p-4"
                        >
                            <div className="flex items-center justify-between">
                                <div className="flex items-center gap-2">
                                    <span className="text-sm font-semibold">{order.symbol}</span>
                                    {order.broker && (
                                        <Badge
                                            label={brokerLabel(order.broker)}
                                            variant="neutral"
                                        />
                                    )}
                                    <Badge
                                        label={order.side === 'buy' ? '매수' : '매도'}
                                        variant={order.side === 'buy' ? 'green' : 'red'}
                                    />
                                </div>
                                <span className="text-xs text-neutral-500">
                                    {timeRemaining(order.expiresAt)}
                                </span>
                            </div>
                            <div className="mt-2 grid grid-cols-2 gap-2 text-xs text-neutral-400 sm:grid-cols-3">
                                <div>
                                    <span className="block">수량</span>
                                    <span className="text-sm text-[#fafafa]">{order.quantity}</span>
                                </div>
                                {order.signalScore && (
                                    <div>
                                        <span className="block">신호 점수</span>
                                        <span className="text-sm text-[#fafafa]">
                                            {order.signalScore}
                                        </span>
                                    </div>
                                )}
                                {order.priceLimit && (
                                    <>
                                        <div>
                                            <span className="block">신호 때 가격</span>
                                            <span className="text-sm text-[#fafafa]">
                                                ${order.priceLimit}
                                            </span>
                                        </div>
                                        <div>
                                            <span className="block">예상 금액</span>
                                            <span className="text-sm text-[#fafafa]">
                                                {usd(Number(order.priceLimit) * order.quantity)}
                                            </span>
                                        </div>
                                    </>
                                )}
                            </div>
                            {order.analysisSummary && (
                                <p className="mt-2 text-xs text-neutral-400">
                                    {order.analysisSummary}
                                </p>
                            )}
                            <div className="mt-3 flex gap-2">
                                <ApproveButton
                                    symbol={order.symbol}
                                    side={order.side}
                                    text={
                                        isExpired
                                            ? '만료됨'
                                            : approveMutation.isPending
                                              ? '처리 중…'
                                              : `${sideLabel(order.side)} 승인`
                                    }
                                    disabled={isExpired || isMutating}
                                    onApprove={() => approveMutation.mutate(order.id)}
                                />
                                <button
                                    type="button"
                                    onClick={() => rejectMutation.mutate(order.id)}
                                    disabled={isExpired || isMutating}
                                    className="min-h-[44px] flex-1 rounded-lg bg-[#262626] px-4 py-2 text-sm font-medium text-neutral-200 transition-colors hover:bg-[#333] disabled:opacity-50"
                                    aria-label={`${order.symbol} 거부`}
                                >
                                    {rejectMutation.isPending ? '처리 중…' : '거부'}
                                </button>
                            </div>
                        </li>
                    );
                })}
            </ul>
        </div>
    );
}

/** 승인하면 바로 시장가로 나간다. 거부와 붙어 있으므로 한 번 더 눌러야 한다. */
function ApproveButton({
    symbol,
    side,
    text,
    disabled,
    onApprove,
}: {
    symbol: string;
    side: string;
    text: string;
    disabled: boolean;
    onApprove: () => void;
}) {
    const { armed, press } = useConfirm(onApprove);
    return (
        <button
            type="button"
            onClick={press}
            disabled={disabled}
            className={`min-h-[44px] flex-1 rounded-lg px-4 py-2 text-sm font-medium text-white transition-colors disabled:opacity-50 ${
                side === 'buy' ? 'bg-green-600 hover:bg-green-500' : 'bg-red-600 hover:bg-red-500'
            } ${armed ? 'ring-2 ring-white' : ''}`}
            aria-label={`${symbol} 승인`}
        >
            {armed ? `한 번 더 누르면 ${sideLabel(side)}` : text}
        </button>
    );
}
