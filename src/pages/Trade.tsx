import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useSearchParams } from 'react-router';
import {
    api,
    ApiError,
    brokerLabel,
    CHART_TIMEFRAMES,
    type Account,
    type AccountHolding,
    type ChartTimeframe,
    type ManualOrder,
    type OrderCondition,
} from '@/lib/api';
import { TickerSearch } from '@/components/TickerSearch';
import { StopTargetForm } from '@/components/StopTargetForm';
import { SymbolAnalysis, SymbolChart, SymbolNews } from '@/components/SymbolInsight';
import { ConditionalOrders } from '@/components/ConditionalOrders';
import { describeCondition, MAX_SPLITS, splitPlan } from '@/lib/conditions';

/** 주소의 종목은 운영자가 고친 글자일 수 있다 — 서버와 같은 모양만 받는다. */
const SYMBOL = /^[A-Z][A-Z0-9.-]{0,9}$/;

/**
 * 매매 — 운영자가 직접 내는 주문. 계좌를 고르고, 종목을 고르고, 수량을 누르고, 두 번 눌러 낸다.
 *
 * 봇의 포지션·거래 내역과는 별개다(서버의 `manual_orders`). 봇이 운용 중인 주식은 여기서 팔 수 없다.
 */

const QUOTE_REFRESH_MS = 5000;
const CONFIRM_WINDOW_MS = 5000;
type Side = 'buy' | 'sell';
/** 지금 시장가 · 가격이 닿으면 · 장 마감 직전 — 뒤의 둘은 서버가 조건을 보다가 시장가로 낸다. */
type Timing = 'now' | 'price' | 'close';
const TIMING_LABEL: Record<Timing, string> = {
    now: '지금',
    price: '가격 도달 시',
    close: '장 마감 직전',
};

const usd = (n: number) =>
    n.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 2 });
const signed = (n: number, digits = 2) => `${n > 0 ? '+' : ''}${n.toFixed(digits)}`;
const tone = (n: number | null | undefined) =>
    n == null || n === 0 ? 'text-neutral-300' : n > 0 ? 'text-green-400' : 'text-red-400';
const errorText = (err: unknown) => (err instanceof ApiError ? err.displayMessage : String(err));

const STATUS_LABEL: Record<string, string> = {
    submitted: '접수 중',
    filled: '체결',
    partial: '일부 체결',
    pending: '미체결',
    rejected: '거절',
    canceled: '취소',
    error: '확인 필요',
};

export function TradePage() {
    const queryClient = useQueryClient();
    // 고른 계좌와 종목은 주소에 둔다 — 새로고침하거나 홈 화면 앱이 다시 떠도 보던 종목이 그대로다.
    const [params, setParams] = useSearchParams();
    const broker = params.get('account');
    const rawSymbol = params.get('symbol')?.toUpperCase() ?? '';
    const rawTimeframe = params.get('tf');
    const timeframe: ChartTimeframe =
        CHART_TIMEFRAMES.find(([value]) => value === rawTimeframe)?.[0] ?? '1Day';
    const symbol = SYMBOL.test(rawSymbol) ? rawSymbol : null;
    const setParam = (key: string, value: string) =>
        setParams(
            (prev) => {
                const next = new URLSearchParams(prev);
                next.set(key, value);
                return next;
            },
            { replace: true },
        );
    const setBroker = (value: string) => setParam('account', value);
    const setSymbol = (value: string) => setParam('symbol', value);
    const [side, setSide] = useState<Side>('buy');
    // 입력칸은 글자 그대로 둔다 — 지우는 순간 1로 되돌리면 "25"를 치려다 "125"가 된다.
    const [quantityText, setQuantityText] = useState('1');
    const quantity = Number(quantityText) || 0;
    const [armed, setArmed] = useState(false);
    const [timing, setTiming] = useState<Timing>('now');
    const [triggerText, setTriggerText] = useState('');
    const [validDays, setValidDays] = useState(1);
    // 분할 주문: 조건 가격에서 끝 가격까지 여러 번에 나눠 건다(1 = 나누지 않는다).
    const [splits, setSplits] = useState(1);
    const [splitEndText, setSplitEndText] = useState('');
    const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);

    const accounts = useQuery({
        queryKey: ['accounts'],
        queryFn: ({ signal }) => api.getAccounts(signal),
    });
    const orders = useQuery({
        queryKey: ['manual-orders'],
        queryFn: ({ signal }) => api.getManualOrders(signal),
    });
    const quote = useQuery({
        queryKey: ['quote', symbol] as const,
        queryFn: ({ queryKey: [, qSymbol], signal }) => api.getQuote(qSymbol as string, signal),
        enabled: symbol != null,
        refetchInterval: QUOTE_REFRESH_MS,
        staleTime: 0,
    });

    const account: Account | undefined =
        accounts.data?.find((a) => a.broker === broker) ?? accounts.data?.[0];
    const holding = account?.holdings?.find((h) => h.symbol === symbol);
    const price = quote.data?.price ?? null;
    const maxQuantity =
        side === 'sell'
            ? (holding?.manualQuantity ?? 0)
            : price && account?.cash != null
              ? Math.floor(account.cash / price)
              : null;
    // 조건 매수는 현금으로 막지 않는다 — 조건이 맞을 때의 가격과 현금은 지금 알 수 없다(그때 브로커가 판단한다).
    const overMax =
        maxQuantity != null && quantity > maxQuantity && (timing === 'now' || side === 'sell');
    const triggerPrice = Number(triggerText);
    const triggerOk = timing !== 'price' || (Number.isFinite(triggerPrice) && triggerPrice > 0);
    // 방향은 지금 가격에서 정한다: 조건 가격이 지금보다 높으면 "이상이 되면", 낮으면 "이하가 되면".
    const condition: OrderCondition =
        timing === 'close'
            ? 'at_close'
            : price != null && triggerPrice >= price
              ? 'price_gte'
              : 'price_lte';
    const conditionText = describeCondition(condition, timing === 'price' ? triggerPrice : null);
    const splitting = timing === 'price' && splits > 1;
    const tranches = splitting
        ? splitPlan(quantity, triggerPrice, Number(splitEndText), splits)
        : null;
    // 모든 회차가 지금 가격의 같은 쪽에 있어야 한다: 섞이면 일부는 걸자마자 나간다.
    const splitProblem = !splitting
        ? null
        : !triggerOk || !(Number(splitEndText) > 0)
          ? '분할의 첫 가격과 끝 가격을 입력하세요.'
          : quantity < splits
            ? `${splits}번에 나누려면 ${splits}주 이상이어야 합니다.`
            : price != null && tranches?.some((t) => t.price >= price !== triggerPrice >= price)
              ? `분할 가격이 현재가 ${usd(price)}를 사이에 두고 있습니다. 모두 현재가보다 높거나 모두 낮아야 합니다.`
              : null;
    const splitText = tranches
        ? tranches.map((t) => `${usd(t.price)}에 ${t.quantity}주`).join(', ')
        : '';
    // 가격 조건이면 예상 금액은 조건 가격으로 센다 — 그 가격 근처에서 나갈 주문이다.
    const amountPrice = timing === 'price' && triggerOk ? triggerPrice : price;
    const amount = tranches
        ? tranches.reduce((sum, t) => sum + t.price * t.quantity, 0)
        : amountPrice != null
          ? amountPrice * quantity
          : null;
    const canOrder =
        account != null &&
        symbol != null &&
        price != null &&
        quantity >= 1 &&
        !overMax &&
        triggerOk &&
        (!splitting || (tranches != null && splitProblem == null));

    // 주문 내용이 바뀌면 확인 단계를 푼다 — 확인한 것과 다른 주문이 나가면 안 된다.
    useEffect(
        () => setArmed(false),
        // condition: 확인하는 사이 가격이 조건 가격을 넘나들면 "이하"가 "이상"으로 바뀐다 — 다시 확인받는다.
        [
            account?.broker,
            symbol,
            side,
            quantity,
            timing,
            triggerText,
            validDays,
            condition,
            splits,
            splitEndText,
        ],
    );
    useEffect(() => {
        if (!armed) return;
        const timer = setTimeout(() => setArmed(false), CONFIRM_WINDOW_MS);
        return () => clearTimeout(timer);
    }, [armed]);

    const place = useMutation({
        mutationFn: () =>
            api.placeOrder({ broker: account!.broker, symbol: symbol!, side, quantity }),
        onMutate: () => setNotice(null),
        onSuccess: ({ order }) => {
            setNotice(describeResult(order));
            setQuantityText('1');
        },
        onError: (err) => setNotice({ ok: false, text: errorText(err) }),
        onSettled: () => {
            setArmed(false);
            void queryClient.invalidateQueries({ queryKey: ['accounts'] });
            void queryClient.invalidateQueries({ queryKey: ['manual-orders'] });
        },
    });

    const reserve = useMutation({
        mutationFn: async () => {
            const base = { broker: account!.broker, symbol: symbol!, side, condition };
            if (!tranches) {
                await api.createCondition({
                    ...base,
                    quantity,
                    ...(timing === 'price' ? { triggerPrice, validDays } : {}),
                });
                return;
            }
            // 분할: 회차마다 조건 하나. 서로 묶지 않는다(각자 닿을 때 나간다).
            let done = 0;
            try {
                for (const t of tranches) {
                    await api.createCondition({
                        ...base,
                        quantity: t.quantity,
                        triggerPrice: t.price,
                        validDays,
                    });
                    done++;
                }
            } catch (err) {
                // 일부만 걸린 채 끝났으면 그렇게 말한다. 걸린 회차는 아래 목록에 있다.
                throw done
                    ? new Error(
                          `${tranches.length}번 중 ${done}번만 걸렸습니다. 나머지 실패: ${errorText(err)}`,
                      )
                    : err;
            }
        },
        onMutate: () => setNotice(null),
        onSuccess: () => {
            setNotice({
                ok: true,
                text: tranches
                    ? `${tranches.length}번에 나눠 조건을 걸었습니다: ${symbol} ${side === 'buy' ? '매수' : '매도'}, ${splitText}. 화면을 닫아도 서버가 봅니다.`
                    : `조건을 걸었습니다: ${symbol} ${quantity}주 ${side === 'buy' ? '매수' : '매도'}, ${conditionText}. 화면을 닫아도 서버가 봅니다.`,
            });
            setTiming('now');
            setTriggerText('');
            setSplits(1);
            setSplitEndText('');
        },
        onError: (err) => setNotice({ ok: false, text: errorText(err) }),
        onSettled: () => {
            setArmed(false);
            void queryClient.invalidateQueries({ queryKey: ['conditions'] });
        },
    });
    const submit = timing === 'now' ? place : reserve;

    const pick = (next: string, nextSide: Side = side) => {
        setSymbol(next);
        setSide(nextSide);
        setQuantityText('1');
        setNotice(null);
    };
    const setQty = (next: number) => setQuantityText(String(Math.max(1, Math.floor(next) || 1)));

    if (accounts.isLoading) return <p className="text-sm text-neutral-500">계좌를 불러오는 중…</p>;
    if (accounts.error || !accounts.data) {
        return (
            <p role="alert" className="text-sm text-red-400">
                계좌를 불러오지 못했습니다: {errorText(accounts.error)}
            </p>
        );
    }

    const sideLabel = side === 'buy' ? '매수' : '매도';
    const sideColor =
        side === 'buy'
            ? 'bg-green-500 text-black hover:bg-green-400'
            : 'bg-red-500 text-white hover:bg-red-400';

    return (
        <div className="mx-auto flex max-w-xl flex-col gap-3">
            <h1 className="text-lg font-semibold">매매</h1>

            {/* 계좌 */}
            <div className="flex gap-2" role="radiogroup" aria-label="계좌">
                {accounts.data.map((a) => {
                    const selected = a.broker === account?.broker;
                    return (
                        <button
                            key={a.broker}
                            type="button"
                            role="radio"
                            aria-checked={selected}
                            onClick={() => setBroker(a.broker)}
                            className={`min-h-[56px] flex-1 rounded-lg border px-3 py-2 text-left ${
                                selected
                                    ? 'border-neutral-300 bg-[#1f1f1f]'
                                    : 'border-[#262626] bg-[#141414]'
                            }`}
                        >
                            <span className="block text-xs text-neutral-400">
                                {brokerLabel(a.broker)}
                            </span>
                            <span className="block font-mono text-sm font-medium">
                                {a.cash != null ? usd(a.cash) : '현금 조회 실패'}
                            </span>
                        </button>
                    );
                })}
            </div>
            <p className="text-[11px] text-neutral-500">
                {account?.broker === 'paper'
                    ? '가상 계좌입니다. 실제 돈이 움직이지 않습니다.'
                    : '실제 계좌입니다. 주문은 시장가로 바로 나갑니다(미국 정규장).'}
            </p>
            {account?.error && (
                <p role="alert" className="text-xs text-yellow-500">
                    계좌 조회 오류: {account.error}
                </p>
            )}

            <TickerSearch onSelect={(r) => pick(r.symbol)} placeholder="종목 검색 (예: AAPL)" />

            {/* 주문 */}
            {symbol && (
                <section className="rounded-lg border border-[#262626] bg-[#141414] p-4">
                    <div className="flex items-end justify-between">
                        <div>
                            <h2 className="text-base font-semibold">{symbol}</h2>
                            <p className="text-[11px] text-neutral-500">
                                {holding
                                    ? `보유 ${holding.quantity}주` +
                                      (holding.botQuantity > 0
                                          ? ` (봇 ${holding.botQuantity}주, 수동 ${holding.manualQuantity}주)`
                                          : '')
                                    : '보유 없음'}
                            </p>
                        </div>
                        <div className="text-right" aria-live="polite">
                            <p
                                className="font-mono text-2xl font-semibold"
                                data-testid="quote-price"
                            >
                                {price != null ? usd(price) : quote.isLoading ? '…' : '시세 없음'}
                            </p>
                            {quote.data?.change != null && quote.data.changePct != null && (
                                <p
                                    className={`font-mono text-xs ${tone(quote.data.change)}`}
                                    data-testid="quote-change"
                                >
                                    {quote.data.change > 0
                                        ? '▲'
                                        : quote.data.change < 0
                                          ? '▼'
                                          : '–'}{' '}
                                    {signed(quote.data.change)} ({signed(quote.data.changePct)}%)
                                    <span className="text-neutral-500"> 전일 대비</span>
                                </p>
                            )}
                        </div>
                    </div>

                    <SymbolChart
                        symbol={symbol}
                        timeframe={timeframe}
                        onTimeframe={(tf) => setParam('tf', tf)}
                        livePrice={price}
                        avgPrice={holding && holding.avgPrice > 0 ? holding.avgPrice : null}
                    />

                    <div
                        className="mt-4 grid grid-cols-2 gap-2"
                        role="radiogroup"
                        aria-label="매수, 매도"
                    >
                        {(['buy', 'sell'] as const).map((s) => (
                            <button
                                key={s}
                                type="button"
                                role="radio"
                                aria-checked={side === s}
                                onClick={() => setSide(s)}
                                className={`min-h-[44px] rounded text-sm font-medium ${
                                    side === s
                                        ? s === 'buy'
                                            ? 'bg-green-500/20 text-green-400'
                                            : 'bg-red-500/20 text-red-400'
                                        : 'bg-[#1f1f1f] text-neutral-400'
                                }`}
                            >
                                {s === 'buy' ? '매수' : '매도'}
                            </button>
                        ))}
                    </div>

                    <div
                        className="mt-2 grid grid-cols-3 gap-2"
                        role="radiogroup"
                        aria-label="주문 시점"
                    >
                        {(Object.keys(TIMING_LABEL) as Timing[]).map((t) => (
                            <button
                                key={t}
                                type="button"
                                role="radio"
                                aria-checked={timing === t}
                                onClick={() => setTiming(t)}
                                className={`min-h-[44px] rounded text-xs font-medium ${
                                    timing === t
                                        ? 'bg-[#2a2a2a] text-neutral-100'
                                        : 'bg-[#1f1f1f] text-neutral-400'
                                }`}
                            >
                                {TIMING_LABEL[t]}
                            </button>
                        ))}
                    </div>
                    {timing === 'price' && (
                        <div className="mt-2 flex items-center gap-2">
                            <input
                                aria-label="조건 가격"
                                inputMode="decimal"
                                placeholder={
                                    price != null ? `조건 가격 (지금 ${usd(price)})` : '조건 가격'
                                }
                                value={triggerText}
                                onChange={(e) =>
                                    setTriggerText(
                                        e.target.value
                                            .replace(/[^\d.]/g, '')
                                            .replace(/(\..*)\./g, '$1')
                                            .slice(0, 10),
                                    )
                                }
                                className="min-h-[44px] w-full rounded border border-[#262626] bg-[#0a0a0a] px-3 font-mono"
                            />
                            <div
                                className="flex shrink-0 gap-1"
                                role="radiogroup"
                                aria-label="유효 기간"
                            >
                                {[1, 30].map((d) => (
                                    <button
                                        key={d}
                                        type="button"
                                        role="radio"
                                        aria-checked={validDays === d}
                                        onClick={() => setValidDays(d)}
                                        className={`min-h-[44px] rounded px-3 text-xs ${
                                            validDays === d
                                                ? 'bg-[#2a2a2a] text-neutral-100'
                                                : 'bg-[#1f1f1f] text-neutral-400'
                                        }`}
                                    >
                                        {d === 1 ? '오늘' : '30일'}
                                    </button>
                                ))}
                            </div>
                        </div>
                    )}
                    {timing === 'price' && (
                        <div className="mt-2 flex items-center gap-2">
                            <div
                                className="flex shrink-0 gap-1"
                                role="radiogroup"
                                aria-label="분할 횟수"
                            >
                                {Array.from({ length: MAX_SPLITS }, (_, i) => i + 1).map((n) => (
                                    <button
                                        key={n}
                                        type="button"
                                        role="radio"
                                        aria-checked={splits === n}
                                        onClick={() => setSplits(n)}
                                        className={`min-h-[44px] min-w-[44px] rounded px-2 text-xs ${
                                            splits === n
                                                ? 'bg-[#2a2a2a] text-neutral-100'
                                                : 'bg-[#1f1f1f] text-neutral-400'
                                        }`}
                                    >
                                        {n === 1 ? '한 번에' : `${n}분할`}
                                    </button>
                                ))}
                            </div>
                            {splitting && (
                                <input
                                    aria-label="분할 끝 가격"
                                    inputMode="decimal"
                                    placeholder="끝 가격"
                                    value={splitEndText}
                                    onChange={(e) =>
                                        setSplitEndText(
                                            e.target.value
                                                .replace(/[^\d.]/g, '')
                                                .replace(/(\..*)\./g, '$1')
                                                .slice(0, 10),
                                        )
                                    }
                                    className="min-h-[44px] w-full min-w-0 rounded border border-[#262626] bg-[#0a0a0a] px-3 font-mono"
                                />
                            )}
                        </div>
                    )}
                    {splitting && (
                        <p
                            role={splitProblem ? 'alert' : undefined}
                            className={`mt-2 text-[11px] ${splitProblem ? 'text-yellow-500' : 'text-neutral-400'}`}
                        >
                            {splitProblem ?? `분할 ${sideLabel}: ${splitText}`}
                        </p>
                    )}
                    {timing !== 'now' && (
                        <p className="mt-2 text-[11px] text-neutral-500">
                            {splitting
                                ? '회차마다 그 가격에 닿으면 시장가로 냅니다. '
                                : timing === 'price' && triggerOk && triggerText
                                  ? `${conditionText} 시장가로 ${sideLabel}합니다. `
                                  : timing === 'close'
                                    ? '마감 5분 전에 시장가로 냅니다(오늘만). '
                                    : ''}
                            조건은 서버가 1분마다 봅니다. 체결가는 조건 가격과 다를 수 있습니다.
                        </p>
                    )}

                    <div className="mt-3 flex items-center gap-2">
                        <button
                            type="button"
                            aria-label="수량 줄이기"
                            onClick={() => setQty(quantity - 1)}
                            className="min-h-[44px] min-w-[44px] rounded bg-[#1f1f1f] text-lg"
                        >
                            −
                        </button>
                        <input
                            aria-label="수량"
                            inputMode="numeric"
                            value={quantityText}
                            onChange={(e) =>
                                setQuantityText(
                                    e.target.value
                                        .replace(/\D/g, '')
                                        .replace(/^0+/, '')
                                        .slice(0, 6),
                                )
                            }
                            className="min-h-[44px] w-full rounded border border-[#262626] bg-[#0a0a0a] text-center font-mono text-lg"
                        />
                        <button
                            type="button"
                            aria-label="수량 늘리기"
                            onClick={() => setQty(quantity + 1)}
                            className="min-h-[44px] min-w-[44px] rounded bg-[#1f1f1f] text-lg"
                        >
                            +
                        </button>
                    </div>
                    <div className="mt-2 flex gap-2">
                        {[1, 5, 10].map((n) => (
                            <button
                                key={n}
                                type="button"
                                onClick={() => setQty(n)}
                                className="min-h-[36px] flex-1 rounded bg-[#1f1f1f] text-xs text-neutral-300"
                            >
                                {n}주
                            </button>
                        ))}
                        <button
                            type="button"
                            disabled={!maxQuantity}
                            onClick={() => setQty(maxQuantity ?? 1)}
                            className="min-h-[36px] flex-1 rounded bg-[#1f1f1f] text-xs text-neutral-300 disabled:opacity-40"
                        >
                            최대{maxQuantity != null ? ` ${maxQuantity}주` : ''}
                        </button>
                    </div>

                    <p className="mt-3 text-xs text-neutral-400">
                        예상 금액{' '}
                        <span className="font-mono text-neutral-200" data-testid="order-amount">
                            {amount != null ? usd(amount) : '-'}
                        </span>
                        {timing === 'now' &&
                            side === 'buy' &&
                            amount != null &&
                            account?.cash != null &&
                            !overMax && <>, 주문 뒤 현금 {usd(account.cash - amount)}</>}
                    </p>
                    {overMax && (
                        <p className="mt-1 text-xs text-yellow-500">
                            {side === 'buy'
                                ? `현금으로 살 수 있는 수량은 ${maxQuantity}주입니다.`
                                : `팔 수 있는 수량은 ${maxQuantity}주입니다${
                                      holding && holding.botQuantity > 0
                                          ? ` (봇 ${holding.botQuantity}주 제외)`
                                          : ''
                                  }.`}
                        </p>
                    )}

                    <button
                        type="button"
                        disabled={!canOrder || submit.isPending}
                        onClick={() => (armed ? submit.mutate() : setArmed(true))}
                        className={`mt-3 min-h-[52px] w-full rounded-lg text-sm font-semibold disabled:opacity-40 ${sideColor}`}
                    >
                        {submit.isPending
                            ? '주문 중…'
                            : quantity < 1
                              ? '수량을 입력하세요'
                              : !triggerOk
                                ? '조건 가격을 입력하세요'
                                : timing === 'now'
                                  ? armed
                                      ? `한 번 더 누르면 주문: ${symbol} ${quantity}주 시장가 ${sideLabel}`
                                      : `${sideLabel} ${quantity}주`
                                  : splitting
                                    ? splitProblem || !tranches
                                        ? '분할 가격을 확인하세요'
                                        : armed
                                          ? `한 번 더 누르면 ${splits}번에 나눠 걸기: ${symbol} ${quantity}주 ${sideLabel}`
                                          : `${splits}번에 나눠 ${sideLabel} ${quantity}주`
                                    : armed
                                      ? `한 번 더 누르면 조건 걸기: ${conditionText} ${symbol} ${quantity}주 ${sideLabel}`
                                      : `${conditionText} ${sideLabel} ${quantity}주`}
                    </button>

                    {notice && (
                        <p
                            role={notice.ok ? 'status' : 'alert'}
                            className={`mt-3 text-xs ${notice.ok ? 'text-green-400' : 'text-red-400'}`}
                        >
                            {notice.text}
                        </p>
                    )}
                </section>
            )}

            {symbol && account && holding && holding.manualQuantity > 0 && holding.avgPrice > 0 && (
                <StopTargetForm
                    broker={account.broker}
                    symbol={symbol}
                    avgPrice={holding.avgPrice}
                    price={price}
                    maxQuantity={holding.manualQuantity}
                />
            )}
            {symbol && <SymbolAnalysis symbol={symbol} timeframe={timeframe} />}
            {symbol && <SymbolNews symbol={symbol} />}
            <Holdings account={account} onPick={(h) => pick(h.symbol, 'sell')} />
            <ConditionalOrders />
            <RecentOrders orders={orders.data ?? []} />
        </div>
    );
}

function describeResult(order: ManualOrder): { ok: boolean; text: string } {
    const head = `${order.symbol} ${order.side === 'buy' ? '매수' : '매도'}`;
    if (order.status === 'filled') {
        const at = order.filledPrice ? ` @ ${usd(Number(order.filledPrice))}` : '';
        return { ok: true, text: `체결: ${head} ${order.filledQuantity}주${at}` };
    }
    if (order.status === 'rejected' || order.status === 'canceled') {
        return {
            ok: false,
            text: `주문이 ${STATUS_LABEL[order.status]}되었습니다: ${head} (${order.rejectReason ?? '사유 없음'})`,
        };
    }
    return {
        ok: true,
        text: `접수: ${head} ${order.quantity}주, ${STATUS_LABEL[order.status] ?? order.status}. 아래 목록에서 결과를 확인하세요.`,
    };
}

function Holdings({
    account,
    onPick,
}: {
    account: Account | undefined;
    onPick: (holding: AccountHolding) => void;
}) {
    if (!account) return null;
    return (
        <section className="rounded-lg border border-[#262626] bg-[#141414] p-4">
            <h2 className="text-sm font-semibold">{brokerLabel(account.broker)} 보유 종목</h2>
            {account.holdings == null ? (
                <p className="mt-2 text-xs text-yellow-500">보유를 불러오지 못했습니다.</p>
            ) : account.holdings.length === 0 ? (
                <p className="mt-2 text-xs text-neutral-500">보유 종목이 없습니다.</p>
            ) : (
                <ul className="mt-2 divide-y divide-[#262626]">
                    {account.holdings.map((h) => {
                        const pct = h.avgPrice > 0 ? (h.currentPrice / h.avgPrice - 1) * 100 : null;
                        return (
                            <li key={h.symbol}>
                                <button
                                    type="button"
                                    onClick={() => onPick(h)}
                                    aria-label={`${h.symbol} 선택`}
                                    className="flex min-h-[44px] w-full items-center justify-between py-2 text-left"
                                >
                                    <span>
                                        <span className="text-sm font-medium">{h.symbol}</span>
                                        <span className="ml-2 text-[11px] text-neutral-500">
                                            {h.quantity}주
                                            {h.botQuantity > 0 && `, 봇 ${h.botQuantity}주`}
                                        </span>
                                    </span>
                                    <span className="text-right font-mono text-xs">
                                        {usd(h.currentPrice)}
                                        {pct != null && (
                                            <span className={`ml-2 ${tone(pct)}`}>
                                                {signed(pct)}%
                                            </span>
                                        )}
                                    </span>
                                </button>
                            </li>
                        );
                    })}
                </ul>
            )}
        </section>
    );
}

function RecentOrders({ orders }: { orders: ManualOrder[] }) {
    if (orders.length === 0) return null;
    return (
        <section className="rounded-lg border border-[#262626] bg-[#141414] p-4">
            <h2 className="text-sm font-semibold">최근 수동 주문</h2>
            <ul className="mt-2 divide-y divide-[#262626]">
                {orders.map((o) => (
                    <li key={o.id} className="flex items-center justify-between py-2 text-xs">
                        <span>
                            <span className={o.side === 'buy' ? 'text-green-400' : 'text-red-400'}>
                                {o.side === 'buy' ? '매수' : '매도'}
                            </span>{' '}
                            <span className="font-medium">{o.symbol}</span> {o.quantity}주
                            <span className="ml-2 text-neutral-500">{brokerLabel(o.broker)}</span>
                        </span>
                        <span className="text-right text-neutral-400">
                            {STATUS_LABEL[o.status] ?? o.status}
                            {o.filledPrice && (
                                <span className="ml-2 font-mono text-neutral-300">
                                    {usd(Number(o.filledPrice))}
                                </span>
                            )}
                        </span>
                    </li>
                ))}
            </ul>
        </section>
    );
}
