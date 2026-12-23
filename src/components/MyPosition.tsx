import { useQuery } from '@tanstack/react-query';
import { api, brokerLabel, type AccountHolding, type ConditionalOrder } from '@/lib/api';
import { CARD, Facts } from '@/components/Panel';
import { STOP_PRESETS } from '@/components/StopTargetForm';
import {
    botExitFacts,
    describeExits,
    EMPTY_EXIT,
    myShare,
    signed,
    signedUsd,
    stopFallsShort,
    tone,
    usd,
    type ExitDraft,
} from '@/lib/trade';

/**
 * 고른 계좌의 이 종목: 내 손익, 걸어 둔 손절과 익절, 봇이 언제 파는지. 어느 탭에서나 종목 머리 아래에 있다. 손절과 익절 줄을
 * 누르면 걸고 고치는 창이 뜬다.
 */
export function MyPosition({
    broker,
    holding: h,
    price,
    exits,
    onExit,
}: {
    broker: string;
    holding: AccountHolding;
    price: number | null;
    /** 이 종목에 걸려 있는 매도 예약. 아직 못 읽었으면 null이다("없음"이라고 하지 않는다). */
    exits: ConditionalOrder[] | null;
    /** 손절, 익절 창을 연다. */
    onExit: (draft: ExitDraft) => void;
}) {
    const mine = myShare(h);
    // 평단을 따로 셀 수 없으면 계좌 전체로 센다. 내 몫의 손익이라고 지어내지 않는다.
    const { quantity, avgPrice } = mine.blended ? h : mine;
    const pnl = price != null && avgPrice > 0 ? (price - avgPrice) * quantity : null;
    const canSell = h.manualQuantity > 0 && avgPrice > 0;
    const placed = exits?.length ? exits : null;
    // 걸어 둔 것은 가격으로 보여준다. 이미 손실이 커서 평단 대비 손절이 지난 가격일 때도 현재가를 기준으로 시작한다.
    const passed = price != null && price <= avgPrice * (1 - STOP_PRESETS[0] / 100);
    const row = 'border-t border-line';
    return (
        <section aria-label="내 보유" className={CARD}>
            {/* 한 줄로 적는다. 이 카드가 두꺼워지면 차트와 주문칸이 화면 밖으로 밀린다. */}
            <div className="flex flex-wrap items-baseline justify-between gap-x-2">
                <p className="text-sm">
                    {brokerLabel(broker)} <span className="font-semibold">{quantity}주</span>
                    <span className="text-xs text-neutral-400">
                        {h.manualQuantity > 0 && h.botQuantity > 0
                            ? mine.blended && ` (내 ${h.manualQuantity}주, 봇 ${h.botQuantity}주)`
                            : h.botQuantity > 0 && ' (봇)'}
                        {avgPrice > 0 && `, ${mine.blended ? '봇 포함 ' : ''}평단 ${usd(avgPrice)}`}
                    </span>
                </p>
                {pnl != null && (
                    <p className={`ml-auto text-sm tabular-nums ${tone(pnl)}`}>
                        <span className="font-semibold">{signedUsd(pnl)}</span>{' '}
                        <span className="text-xs">({signed((price! / avgPrice - 1) * 100)}%)</span>
                    </p>
                )}
            </div>
            {canSell && (
                <button
                    type="button"
                    onClick={() =>
                        onExit({ ...EMPTY_EXIT, mode: placed || passed ? 'price' : 'pct' })
                    }
                    className={`${row} mt-2 flex min-h-11 w-full items-center justify-between gap-2 text-left text-xs ${h.botQuantity > 0 ? '' : '-mb-3'}`}
                >
                    <span
                        className={
                            !placed
                                ? 'text-neutral-400'
                                : stopFallsShort(placed, h.manualQuantity)
                                  ? 'text-yellow-500'
                                  : 'text-neutral-200'
                        }
                    >
                        {/* 아래 봇의 줄에도 손절이 있다. 섞여 있으면 누구의 것인지 적는다. */}
                        {h.botQuantity > 0 && `내 ${h.manualQuantity}주: `}
                        {placed
                            ? describeExits(placed, h.manualQuantity)
                            : exits
                              ? '손절, 익절 없음'
                              : '예약 확인 중…'}
                    </span>
                    <span className="shrink-0 text-blue-400">{placed ? '수정' : '걸기'}</span>
                </button>
            )}
            {h.botQuantity > 0 && (
                <BotRule
                    className={`${row} pt-2 ${canSell ? '' : 'mt-2'}`}
                    broker={broker}
                    symbol={h.symbol}
                    quantity={h.botQuantity}
                />
            )}
        </section>
    );
}

/** 봇 몫은 봇이 판다. 손절을 따로 걸어야 하는지 헷갈리지 않게 봇의 매도 조건을 같이 적는다. */
function BotRule({
    className,
    broker,
    symbol,
    quantity,
}: {
    className: string;
    broker: string;
    symbol: string;
    quantity: number;
}) {
    const positions = useQuery({
        queryKey: ['positions'],
        queryFn: ({ signal }) => api.getPositions(signal),
        refetchInterval: 60_000,
    });
    const status = useQuery({
        queryKey: ['status'],
        queryFn: ({ signal }) => api.getStatus(signal),
        refetchInterval: 30_000,
    });
    const position = positions.data?.find((p) => p.symbol === symbol && p.broker === broker);
    if (status.data?.tradingEnabled === false) {
        return (
            <p className={`${className} text-xs text-yellow-500`}>
                봇 {quantity}주: 자동매매가 꺼져 있어 손절도 매도도 하지 않습니다.
            </p>
        );
    }
    const rule = position && botExitFacts(position);
    return (
        rule && (
            <div className={className}>
                <Facts items={[['봇', `${quantity}주`], ...rule]} />
            </div>
        )
    );
}
