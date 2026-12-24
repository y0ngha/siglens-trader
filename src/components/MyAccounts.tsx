import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router';
import { api, brokerLabel } from '@/lib/api';
import {
    clockText,
    isLiveOrder,
    recentEvents,
    signed,
    signedUsd,
    tone,
    usd,
    withoutReserved,
    type RecentEvent,
} from '@/lib/trade';
import {
    useAccountsFollowOrders,
    useConditions,
    useManualOrders,
    useOutsideOrders,
} from '@/lib/useMyOrders';

const EVENT_TONE: Record<RecentEvent['kind'], string> = {
    filled: 'text-neutral-200',
    failed: 'text-red-400',
    expired: 'text-yellow-500',
};
const EVENTS_SHOWN = 4;

/**
 * 상태 화면의 맨 위: 계좌마다 현금과 주식을 더한 금액(봇이 산 것과 직접 산 것 모두)과, 자는 사이 내 주문과 예약이
 * 어떻게 됐는지. 예약이 나가거나 실패해도 알림이 없으므로 여기서 먼저 보여야 한다.
 */
export function MyAccounts() {
    const accounts = useQuery({
        queryKey: ['accounts'],
        queryFn: ({ signal }) => api.getAccounts(signal),
        refetchInterval: 60_000,
    });
    const orders = useManualOrders();
    const conditions = useConditions();
    const outside = useOutsideOrders();
    useAccountsFollowOrders(orders.data, outside.data);
    // 증권사 앱에서 낸 것까지 센다. 한 계좌라도 못 읽었으면 몇 건인지 모르는 것이다.
    const waiting =
        orders.data && outside.data?.failed.length === 0
            ? withoutReserved(orders.data, conditions.data ?? []).filter(isLiveOrder).length +
              outside.data.orders.length +
              outside.data.reserved.length
            : undefined;
    const reserved = conditions.data?.filter((c) => c.status === 'active').length;
    const recent =
        orders.data && conditions.data ? recentEvents(orders.data, conditions.data) : null;
    const count = (n: number | undefined) => (n == null ? '확인 못 함' : `${n}건`);
    return (
        <section className="space-y-2">
            <h2 className="text-xs font-medium text-neutral-500">
                내 계좌 <span className="font-normal">(증권사 평가 기준)</span>
            </h2>
            <div className="divide-line border-line bg-card divide-y rounded-lg border">
                {accounts.error && (
                    <p role="alert" className="px-4 py-2.5 text-xs text-yellow-500">
                        계좌를 불러오지 못했습니다.
                    </p>
                )}
                {accounts.data?.map((a) => {
                    const stock = a.holdings?.reduce(
                        (sum, h) => sum + h.currentPrice * h.quantity,
                        0,
                    );
                    const cost =
                        a.holdings?.reduce((sum, h) => sum + h.avgPrice * h.quantity, 0) ?? 0;
                    const pnl = stock == null ? 0 : stock - cost;
                    return (
                        <div
                            key={a.broker}
                            className="px-4 py-2.5"
                            data-testid={`account-${a.broker}`}
                        >
                            <p className="flex items-baseline justify-between text-sm">
                                <span>{brokerLabel(a.broker)}</span>
                                <span className="font-semibold tabular-nums">
                                    {/* 하나라도 못 읽었으면 합계를 지어내지 않는다. */}
                                    {a.cash == null || stock == null
                                        ? '조회 실패'
                                        : usd(a.cash + stock)}
                                </span>
                            </p>
                            <p className="mt-0.5 flex flex-wrap justify-between gap-x-2 text-xs text-neutral-400 tabular-nums">
                                <span>
                                    현금 {a.cash == null ? '조회 실패' : usd(a.cash)}, 주식{' '}
                                    {stock == null
                                        ? '조회 실패'
                                        : `${usd(stock)} (${a.holdings!.length}종목)`}
                                </span>
                                {stock != null && cost > 0 && (
                                    <span className={tone(pnl)}>
                                        {signedUsd(pnl)} ({signed((stock / cost - 1) * 100)}%)
                                    </span>
                                )}
                            </p>
                        </div>
                    );
                })}
                <Link
                    to="/trade?list=history"
                    className="flex min-h-11 items-center justify-between gap-2 px-4 py-2.5 text-xs"
                >
                    <span className="min-w-0 text-neutral-300">
                        대기 주문 {count(waiting)}, 예약 {count(reserved)}
                        <span className="mt-0.5 block text-neutral-400">
                            {recent == null
                                ? '지난 24시간 확인 못 함'
                                : recent.length === 0
                                  ? '지난 24시간에 끝난 것이 없습니다.'
                                  : `지난 24시간 ${recent.length}건`}
                        </span>
                        {recent?.slice(0, EVENTS_SHOWN).map((e) => (
                            <span
                                key={e.key}
                                className={`mt-0.5 block tabular-nums ${EVENT_TONE[e.kind]}`}
                            >
                                <span className="text-neutral-400">{clockText(e.at)}</span> {e.text}
                            </span>
                        ))}
                    </span>
                    <span className="shrink-0 text-blue-400">주문 내역</span>
                </Link>
            </div>
        </section>
    );
}
