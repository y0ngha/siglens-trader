import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError, brokerLabel, type ConditionalOrder } from '@/lib/api';
import { describeCondition, usd } from '@/lib/conditions';

const REFRESH_MS = 10_000;
const STATUS_LABEL: Record<string, string> = {
    active: '대기 중',
    triggered: '발동',
    failed: '발동했으나 주문 실패',
    canceled: '취소',
    expired: '만료',
};
/** 걸어 둔 조건 주문과 최근 결과. 조건은 서버가 본다 — 화면을 닫아도 유효하다. */
export function ConditionalOrders() {
    const queryClient = useQueryClient();
    const conditions = useQuery({
        queryKey: ['conditions'],
        queryFn: ({ signal }) => api.getConditions(signal),
        refetchInterval: REFRESH_MS,
    });
    const cancel = useMutation({
        mutationFn: (id: number) => api.cancelCondition(id),
        onSettled: () => {
            void queryClient.invalidateQueries({ queryKey: ['conditions'] });
            // 취소가 늦었으면 주문이 이미 나갔다 — 그 결과가 바로 보여야 한다.
            void queryClient.invalidateQueries({ queryKey: ['manual-orders'] });
            void queryClient.invalidateQueries({ queryKey: ['accounts'] });
        },
    });
    const rows = conditions.data ?? [];
    if (rows.length === 0) return null;
    return (
        <section className="rounded-lg border border-[#262626] bg-[#141414] p-4">
            <h2 className="text-sm font-semibold">조건 주문</h2>
            {cancel.error && (
                <p role="alert" className="mt-2 text-xs text-red-400">
                    {cancel.error instanceof ApiError
                        ? cancel.error.displayMessage
                        : String(cancel.error)}
                </p>
            )}
            <ul className="mt-2 divide-y divide-[#262626]">
                {rows.map((o) => (
                    <Row
                        key={o.id}
                        order={o}
                        canceling={cancel.isPending}
                        onCancel={() => cancel.mutate(o.id)}
                    />
                ))}
            </ul>
        </section>
    );
}

function Row({
    order: o,
    canceling,
    onCancel,
}: {
    order: ConditionalOrder;
    canceling: boolean;
    onCancel: () => void;
}) {
    const active = o.status === 'active';
    return (
        <li className="flex items-center justify-between gap-2 py-2 text-xs">
            <span className={active ? '' : 'text-neutral-500'}>
                <span className={o.side === 'buy' ? 'text-green-400' : 'text-red-400'}>
                    {o.side === 'buy' ? '매수' : '매도'}
                </span>{' '}
                <span className="font-medium">{o.symbol}</span> {o.quantity}주
                <span className="ml-2 text-neutral-500">{brokerLabel(o.broker)}</span>
                <span className="block text-neutral-400">
                    {describeCondition(
                        o.condition,
                        o.triggerPrice != null ? Number(o.triggerPrice) : null,
                    )}
                    {active && (
                        <span className="text-neutral-500">
                            , {new Date(o.expiresAt).toLocaleDateString('ko-KR')}까지
                            {o.groupId && ', 짝 조건(하나가 나가면 나머지 취소)'}
                        </span>
                    )}
                </span>
                {o.note && <span className="block text-yellow-500">{o.note}</span>}
            </span>
            {active ? (
                <button
                    type="button"
                    disabled={canceling}
                    onClick={onCancel}
                    aria-label={`${o.symbol} 조건 주문 취소`}
                    className="min-h-[44px] shrink-0 rounded bg-[#1f1f1f] px-3 text-neutral-300 disabled:opacity-40"
                >
                    취소
                </button>
            ) : (
                <span
                    className={`shrink-0 text-right ${o.status === 'failed' ? 'text-red-400' : 'text-neutral-400'}`}
                >
                    {/* 발동은 했는데 낸 주문의 기록이 없다 — 주문 직후의 잠깐이거나, 그 사이 서버가 죽었다. */}
                    {o.status === 'triggered' && (o.manualOrderId == null || o.note)
                        ? '발동: 주문 확인 필요'
                        : (STATUS_LABEL[o.status] ?? o.status)}
                    {o.firedPrice && (
                        <span className="ml-2 font-mono">{usd(Number(o.firedPrice))}</span>
                    )}
                </span>
            )}
        </li>
    );
}
