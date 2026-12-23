import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
    api,
    brokerLabel,
    type AccountHolding,
    type ChartData,
    type ConditionalOrder,
} from '@/lib/api';
import { STOP_PRESETS, StopTargetForm } from '@/components/StopTargetForm';
import { Waiting } from '@/components/MyOrders';
import {
    describeBotExit,
    describeExits,
    EMPTY_EXIT,
    signed,
    signedUsd,
    stopFallsShort,
    tone,
    usd,
    type ExitDraft,
} from '@/lib/trade';

const NOTICE_MS = 8000;

/**
 * 고른 계좌의 이 종목: 수량, 평단, 손익과 걸어 둔 손절, 익절. 어느 탭에서나 종목 머리 아래에 있다. 누르면 그 자리에서
 * 손절과 익절을 걸고, 걸어 둔 것을 고치거나 취소한다. 봇의 주식이 있으면 봇이 언제 파는지도 적는다.
 */
export function MyPosition({
    broker,
    holding: h,
    price,
    exits,
    levels,
    draft,
    onDraft,
}: {
    broker: string;
    holding: AccountHolding;
    price: number | null;
    /** 이 종목에 걸려 있는 매도 예약. 아직 못 읽었으면 null이다("없음"이라고 하지 않는다). */
    exits: ConditionalOrder[] | null;
    /** 분석이 낸 가격. 손절과 익절 가격으로 고를 수 있다. */
    levels: ChartData['levels'];
    /** 손절, 익절칸에 적은 것. null이면 접혀 있다. */
    draft: ExitDraft | null;
    onDraft: (draft: ExitDraft | null) => void;
}) {
    const pnl = price != null && h.avgPrice > 0 ? (price - h.avgPrice) * h.quantity : null;
    const canSell = h.manualQuantity > 0 && h.avgPrice > 0;
    const placed = exits?.length ? exits : null;
    const [done, setDone] = useState<string | null>(null);
    useEffect(() => {
        if (!done) return;
        const timer = setTimeout(() => setDone(null), NOTICE_MS);
        return () => clearTimeout(timer);
    }, [done]);
    const open = () => {
        setDone(null);
        // 이미 손실이 커서 평단 대비 손절이 지난 가격이면 현재가를 기준으로 시작한다.
        const passed = price != null && price <= h.avgPrice * (1 - STOP_PRESETS[0] / 100);
        onDraft({ ...EMPTY_EXIT, mode: passed ? 'price' : 'pct' });
    };
    const facts = (
        <span className="flex flex-wrap items-baseline justify-between gap-x-2 text-sm">
            <span>
                {brokerLabel(broker)} <span className="font-semibold">{h.quantity}주</span>
                {h.botQuantity > 0 && (
                    <span className="text-xs text-neutral-400"> (봇 {h.botQuantity}주)</span>
                )}
                {h.avgPrice > 0 && (
                    <span className="text-xs text-neutral-400">
                        {' '}
                        {/* 증권사가 주는 평단은 계좌 전체의 것이다. */}
                        {h.botQuantity > 0 && h.manualQuantity > 0 ? '봇 포함 평단' : '평단'}{' '}
                        {usd(h.avgPrice)}
                    </span>
                )}
            </span>
            {pnl != null && (
                <span className={`tabular-nums ${tone(pnl)}`}>
                    {signedUsd(pnl)} ({signed((price! / h.avgPrice - 1) * 100)}%)
                </span>
            )}
        </span>
    );
    return (
        <section aria-label="내 보유" className="mt-2 rounded-lg bg-[#1c1c1c] px-3 py-2">
            {!canSell ? (
                facts
            ) : (
                <button
                    type="button"
                    aria-expanded={draft != null}
                    onClick={() => (draft ? onDraft(null) : open())}
                    className="block min-h-11 w-full text-left"
                >
                    {facts}
                    <span className="mt-1 flex items-baseline justify-between gap-2 text-xs">
                        <span
                            className={
                                !placed
                                    ? 'text-neutral-400'
                                    : stopFallsShort(placed, h.manualQuantity)
                                      ? 'text-yellow-500'
                                      : 'text-neutral-200'
                            }
                        >
                            {placed
                                ? describeExits(placed, h.manualQuantity)
                                : exits
                                  ? '걸어 둔 손절, 익절 없음'
                                  : '예약 확인 중…'}
                        </span>
                        <span className="shrink-0 text-blue-400">
                            {draft ? '접기' : placed ? '수정' : '손절, 익절 걸기'}
                        </span>
                    </span>
                </button>
            )}
            {h.botQuantity > 0 && (
                <BotRule broker={broker} symbol={h.symbol} quantity={h.botQuantity} />
            )}
            {done && (
                <p role="status" className="mt-1 text-xs text-green-400">
                    {done}
                </p>
            )}
            {canSell && draft && (
                <div className="mt-2 border-t border-[#333] pb-1">
                    {placed && <Waiting orders={[]} reservations={placed} />}
                    <StopTargetForm
                        broker={broker}
                        symbol={h.symbol}
                        avgPrice={h.avgPrice}
                        price={price}
                        maxQuantity={h.manualQuantity}
                        exits={exits}
                        levels={levels}
                        draft={draft}
                        onDraft={onDraft}
                        onDone={(text) => {
                            // 걸고 나면 접는다. 걸린 것은 위의 한 줄에 보인다.
                            setDone(text);
                            onDraft(null);
                        }}
                    />
                </div>
            )}
        </section>
    );
}

/** 봇 몫은 봇이 판다. 손절을 따로 걸어야 하는지 헷갈리지 않게 봇의 매도 조건을 같이 적는다. */
function BotRule({
    broker,
    symbol,
    quantity,
}: {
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
            <p className="mt-1 text-xs text-yellow-500">
                봇 {quantity}주: 자동매매가 꺼져 있어 봇이 손절도 매도도 하지 않습니다.
            </p>
        );
    }
    const rule = position && describeBotExit(position);
    return (
        rule && (
            <p className="mt-1 text-xs break-keep text-neutral-400">
                봇 {quantity}주: {rule}
            </p>
        )
    );
}
