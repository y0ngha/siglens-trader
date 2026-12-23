import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useSearchParams } from 'react-router';
import {
    type AccountHolding,
    api,
    brokerLabel,
    CHART_TIMEFRAMES,
    type ChartTimeframe,
    type Quote,
} from '@/lib/api';
import { TickerSearch } from '@/components/TickerSearch';
import { MyPosition } from '@/components/MyPosition';
import { SymbolAnalysis, SymbolChart } from '@/components/SymbolInsight';
import { SymbolNews } from '@/components/SymbolNews';
import { OrderPanel } from '@/components/OrderPanel';
import { MyOrders, type ListTab } from '@/components/MyOrders';
import { useChart } from '@/lib/useChart';
import { useConditions, useManualOrders } from '@/lib/useMyOrders';
import {
    EMPTY_EXIT,
    errorText,
    exitsOf,
    isLiveOrder,
    orderStart,
    readAccount,
    readRecent,
    readRegularOnly,
    rememberAccount,
    rememberRegularOnly,
    rememberSymbol,
    reservationName,
    SESSION_NAMES,
    sideLabel,
    signed,
    SYMBOL,
    tone,
    usd,
    withExitPrice,
    type ExitDraft,
    type OrderStart,
    type PriceAction,
    type Side,
} from '@/lib/trade';

/**
 * 매매 — 운영자가 직접 내는 주문. 위는 고른 종목(차트, 주문, 분석, 뉴스), 아래는 내 주문(대기, 보유, 내역)이다.
 *
 * 봇의 포지션·거래 내역과는 별개다(서버의 `manual_orders`). 봇이 운용 중인 주식은 여기서 팔 수 없다.
 */
const QUOTE_REFRESH_MS = 5000;
const VIEWS = [
    ['chart', '차트'],
    ['order', '주문'],
    ['analysis', '분석'],
    ['news', '뉴스'],
] as const;
type View = (typeof VIEWS)[number][0];

export function TradePage() {
    // 고른 계좌, 종목, 화면은 주소에 둔다 — 새로고침하거나 홈 화면 앱이 다시 떠도 보던 자리가 그대로다.
    // 메뉴로 들어와 주소가 비어 있으면 마지막으로 본 종목과 계좌를 연다.
    const [params, setParams] = useSearchParams();
    const [recent, setRecent] = useState(readRecent);
    const [savedAccount] = useState(readAccount);
    const inUrl = params.get('symbol')?.toUpperCase() ?? '';
    const symbol = SYMBOL.test(inUrl) ? inUrl : (recent[0] ?? null);
    const view: View = VIEWS.find(([value]) => value === params.get('view'))?.[0] ?? 'chart';
    const timeframe: ChartTimeframe =
        CHART_TIMEFRAMES.find(([value]) => value === params.get('tf'))?.[0] ?? '1Day';
    const update = (changes: Record<string, string>) =>
        setParams(
            (prev) => {
                const next = new URLSearchParams(prev);
                for (const [key, value] of Object.entries(changes)) next.set(key, value);
                return next;
            },
            { replace: true },
        );
    /** 주문칸의 방향과, 차트나 분석에서 고른 가격. 그 종목의 것이다: 종목이 바뀌면 앞 종목의 가격이나 매도가 남으면 안 된다. */
    const [chosen, setChosen] = useState<{
        symbol: string | null;
        side: Side;
        start: OrderStart | null;
    } | null>(null);
    const order = chosen?.symbol === symbol ? chosen : { side: 'buy' as const, start: null };
    // 상태 화면의 "주문 내역"은 내역을 펴고 그 자리로 온다.
    const [toHistory] = useState(() => params.get('list') === 'history');
    const [listTab, setListTab] = useState<ListTab | null>(toHistory ? 'history' : null);
    const [regularOnly, setRegularOnly] = useState(readRegularOnly);
    const chooseRegularOnly = (on: boolean) => {
        rememberRegularOnly(on);
        setRegularOnly(on);
    };
    /** 내 보유 칸에 적고 있는 손절, 익절. null이면 접혀 있다. */
    const [exitDraft, setExitDraft] = useState<ExitDraft | null>(null);
    const topRef = useRef<HTMLElement>(null);
    const listRef = useRef<HTMLDivElement>(null);

    useEffect(() => {
        if (!symbol) return;
        rememberSymbol(symbol);
        setRecent(readRecent());
    }, [symbol]);

    const accounts = useQuery({
        queryKey: ['accounts'],
        queryFn: ({ signal }) => api.getAccounts(signal),
    });
    const wanted = params.get('account') ?? savedAccount;
    const account = accounts.data?.find((a) => a.broker === wanted) ?? accounts.data?.[0];
    const holding = account?.holdings?.find((h) => h.symbol === symbol);
    const broker = account?.broker;
    const quote = useQuery({
        queryKey: ['quote', symbol, broker] as const,
        queryFn: ({ queryKey: [, qSymbol, qBroker], signal }) =>
            api.getQuote(qSymbol as string, qBroker, signal),
        enabled: symbol != null,
        refetchInterval: QUOTE_REFRESH_MS,
        staleTime: 0,
        // 계좌를 바꿔도 같은 종목의 시세다. 새 답이 올 때까지 가격을 지우지 않는다.
        placeholderData: (previous) => (previous?.symbol === symbol ? previous : undefined),
    });
    const orders = useManualOrders();
    const conditions = useConditions();
    const chart = useChart(symbol, timeframe, !regularOnly);

    // 이 계좌, 이 종목의 대기 주문과 가격 예약. 차트에 가격을 긋고, 팔 수 있는 수량에서 뺀다.
    const live = useMemo(
        () =>
            (orders.data ?? []).filter(
                (o) => isLiveOrder(o) && o.symbol === symbol && o.broker === broker,
            ),
        [orders.data, symbol, broker],
    );
    const reserved = useMemo(
        () =>
            (conditions.data ?? []).filter(
                (c) => c.status === 'active' && c.symbol === symbol && c.broker === broker,
            ),
        [conditions.data, symbol, broker],
    );
    const orderLines = useMemo(
        () => [
            ...live.flatMap((o) =>
                o.limitPrice
                    ? [
                          {
                              price: Number(o.limitPrice),
                              side: o.side,
                              text: sideLabel(o.side),
                              quantity: o.quantity - o.filledQuantity,
                          },
                      ]
                    : [],
            ),
            ...reserved.flatMap((c) =>
                c.triggerPrice != null
                    ? [
                          {
                              price: Number(c.triggerPrice),
                              side: c.side,
                              text: reservationName(c),
                              quantity: c.quantity,
                          },
                      ]
                    : [],
            ),
        ],
        [live, reserved],
    );
    const pendingSell = live
        .filter((o) => o.side === 'sell')
        .reduce((sum, o) => sum + o.quantity - o.filledQuantity, 0);
    const reservedSell = reserved
        .filter((c) => c.side === 'sell')
        .reduce((sum, c) => sum + c.quantity, 0);
    // 적던 손절, 익절은 그 종목, 그 계좌의 것이다.
    useEffect(() => setExitDraft(null), [symbol, broker]);

    const ready = accounts.data != null;
    useEffect(() => {
        if (ready && toHistory) listRef.current?.scrollIntoView?.({ block: 'start' });
    }, [ready, toHistory]);

    if (accounts.isLoading) return <p className="text-sm text-neutral-500">계좌를 불러오는 중…</p>;
    // 한 번 받은 값이 있으면 다시 읽기가 실패해도 화면을 지우지 않는다. 적던 주문이 사라지고 취소도 못 한다.
    if (!accounts.data || !account) {
        return (
            <p role="alert" className="text-sm text-red-400">
                계좌를 불러오지 못했습니다: {errorText(accounts.error ?? '설정된 계좌가 없습니다')}
            </p>
        );
    }

    const regularPrice = quote.data?.price ?? null;
    /** 지금 거래되는 가격: 정규장 밖이면 그 장의 가격, 아니면 정규장 가격. */
    const price = quote.data?.extended?.price ?? regularPrice;
    /** 보고 있는 종목은 머리의 가격으로 센다. 바로 아래의 내 보유와 숫자가 달라지면 안 된다. */
    const nowOf = (h: AccountHolding) =>
        h.symbol === symbol ? (price ?? h.currentPrice) : h.currentPrice;
    const avgPrice = holding && holding.avgPrice > 0 ? holding.avgPrice : null;
    const canSell = avgPrice != null && holding!.manualQuantity > 0;
    const levels = chart.data?.levels ?? [];
    /** 종목 머리로 올린다. 가격, 내 보유, 그 아래 칸이 한 화면에 보인다. */
    const toTop = () => topRef.current?.scrollIntoView?.({ block: 'start' });
    const openOrder = (side: Side, picked: number | null = null) => {
        const now = price ?? chart.data?.bars.at(-1)?.close ?? null;
        setChosen({ symbol, side, start: picked == null ? null : orderStart(side, picked, now) });
        // 열려 있으면 주문칸이 그 아래로 밀려 화면 밖에 열린다.
        setExitDraft(null);
        update({ view: 'order' });
        toTop();
    };
    /** 차트나 분석에서 가격을 골랐다: 매수와 매도는 주문 화면에서, 손절과 익절은 내 보유 칸에서 그 가격으로 잇는다. */
    const pickPrice = (action: PriceAction, picked: number) => {
        if (action === 'buy' || action === 'sell') return openOrder(action, picked);
        if (avgPrice == null) return;
        setExitDraft((draft) => withExitPrice(draft ?? EMPTY_EXIT, action, picked, avgPrice));
        toTop();
    };

    return (
        <div className="mx-auto flex max-w-xl flex-col gap-3">
            <h1 className="sr-only">매매</h1>
            <div className="flex gap-2" role="radiogroup" aria-label="계좌">
                {accounts.data.map((a) => {
                    const held = a.holdings?.find((h) => h.symbol === symbol)?.quantity ?? 0;
                    return (
                        <button
                            key={a.broker}
                            type="button"
                            role="radio"
                            aria-checked={a.broker === account.broker}
                            onClick={() => {
                                rememberAccount(a.broker);
                                update({ account: a.broker });
                            }}
                            className={`min-h-11 flex-1 rounded-lg border px-3 py-1.5 text-left ${
                                a.broker === account.broker
                                    ? 'border-neutral-300 bg-[#1f1f1f]'
                                    : 'border-[#262626] bg-[#141414]'
                            }`}
                        >
                            <span className="flex justify-between gap-1 text-[11px] text-neutral-400">
                                {brokerLabel(a.broker)}
                                {held > 0 && (
                                    <span className="text-neutral-200">
                                        {symbol} {held}주
                                    </span>
                                )}
                            </span>
                            <span className="block text-sm tabular-nums">
                                <span className="text-[11px] text-neutral-400">현금 </span>
                                {a.cash != null ? usd(a.cash) : '조회 실패'}
                            </span>
                        </button>
                    );
                })}
            </div>
            {accounts.isRefetchError && (
                <p role="alert" className="text-xs text-yellow-500">
                    연결이 끊겨 계좌를 다시 읽지 못했습니다. 마지막으로 받은 값입니다.
                </p>
            )}
            {account.error && (
                <p role="alert" className="text-xs text-yellow-500">
                    {brokerLabel(account.broker)} 계좌를 조회하지 못했습니다: {account.error}
                </p>
            )}
            <TickerSearch
                onSelect={(r) => update({ symbol: r.symbol })}
                placeholder="종목 검색"
                recent={recent}
            />
            {/* 보유 종목 사이를 바로 오간다. 목록은 차트와 분석 아래 멀리 있다. */}
            {(account.holdings?.length ?? 0) > 0 && (
                <div
                    className="scrollbar-hide -mt-1 flex gap-1.5 overflow-x-auto"
                    role="group"
                    aria-label="보유 종목"
                >
                    {/* 오늘의 등락으로 읽지 않게 무엇의 %인지 적는다. */}
                    <span className="flex shrink-0 items-center text-xs text-neutral-500">
                        내 손익
                    </span>
                    {account.holdings!.map((h) => (
                        <button
                            key={h.symbol}
                            type="button"
                            aria-pressed={h.symbol === symbol}
                            onClick={() => update({ symbol: h.symbol })}
                            className={`min-h-11 shrink-0 rounded-lg px-3 text-xs ${
                                h.symbol === symbol
                                    ? 'bg-[#262626] text-neutral-100'
                                    : 'bg-[#141414] text-neutral-300'
                            }`}
                        >
                            {h.symbol}{' '}
                            {h.avgPrice > 0 && (
                                <span className={tone(nowOf(h) - h.avgPrice)}>
                                    {signed((nowOf(h) / h.avgPrice - 1) * 100, 1)}%
                                </span>
                            )}
                        </button>
                    ))}
                </div>
            )}

            {symbol && (
                <section
                    ref={topRef}
                    className="scroll-mt-2 rounded-lg border border-[#262626] bg-[#141414] p-3"
                >
                    <QuoteHeader
                        symbol={symbol}
                        quote={quote.data}
                        loading={quote.isLoading}
                        updatedAt={quote.dataUpdatedAt}
                    />
                    {holding && (
                        <MyPosition
                            key={`${account.broker}:${symbol}`}
                            broker={account.broker}
                            holding={holding}
                            price={price}
                            exits={conditions.data ? exitsOf(reserved, holding.symbol) : null}
                            levels={levels}
                            draft={exitDraft}
                            onDraft={setExitDraft}
                        />
                    )}
                    <div className="mt-2 flex border-b border-[#262626]" role="tablist">
                        {VIEWS.map(([value, text]) => (
                            <button
                                key={value}
                                type="button"
                                role="tab"
                                aria-selected={view === value}
                                onClick={() => {
                                    // 탭으로 들어가면 고른 가격 없이 시작한다. 방향은 둔다.
                                    setChosen({ symbol, side: order.side, start: null });
                                    update({ view: value });
                                    // 계좌와 검색이 위로 비켜야 주문칸과 차트가 한 화면에 보인다.
                                    toTop();
                                }}
                                className={`min-h-11 flex-1 border-b-2 text-sm ${
                                    view === value
                                        ? 'border-neutral-100 font-medium text-neutral-100'
                                        : 'border-transparent text-neutral-500'
                                }`}
                            >
                                {text}
                            </button>
                        ))}
                    </div>

                    {view === 'chart' && (
                        <SymbolChart
                            symbol={symbol}
                            timeframe={timeframe}
                            onTimeframe={(tf) => update({ tf })}
                            regularOnly={regularOnly}
                            onRegularOnly={chooseRegularOnly}
                            livePrice={price}
                            regularPrice={regularPrice}
                            avgPrice={avgPrice}
                            orderLines={orderLines}
                            canSell={canSell}
                            onPick={pickPrice}
                        />
                    )}
                    {view === 'order' && (
                        <OrderPanel
                            key={symbol}
                            account={account}
                            symbol={symbol}
                            holding={holding}
                            pendingSell={pendingSell}
                            reservedSell={reservedSell}
                            quote={quote.data}
                            side={order.side}
                            onSide={(side) => setChosen({ symbol, side, start: null })}
                            onPlaced={(open) => setListTab(open ? 'open' : 'history')}
                            onShowOpen={() => {
                                setListTab('open');
                                listRef.current?.scrollIntoView?.({ block: 'start' });
                            }}
                            levels={levels}
                            start={order.start}
                        />
                    )}
                    {view === 'analysis' && (
                        <SymbolAnalysis
                            symbol={symbol}
                            timeframe={timeframe}
                            onTimeframe={(tf) => update({ tf })}
                            regularOnly={regularOnly}
                            onRegularOnly={chooseRegularOnly}
                            livePrice={price}
                            regularPrice={regularPrice}
                            mine={{
                                avgPrice,
                                quantity: holding?.quantity ?? 0,
                                orders: orderLines,
                                canSell,
                            }}
                            onPick={pickPrice}
                        />
                    )}
                    {view === 'news' && <SymbolNews symbol={symbol} />}

                    {view !== 'order' && !exitDraft && (
                        // 차트나 뉴스를 보다가 엄지로 바로 주문 화면을 연다. 모바일에서는 하단 메뉴 바로 위에 붙는다.
                        <div className="sticky bottom-[calc(3.25rem+env(safe-area-inset-bottom))] z-10 -mx-3 mt-3 -mb-3 flex gap-2 rounded-b-lg border-t border-[#262626] bg-[#141414] p-3 sm:bottom-0">
                            {(['sell', 'buy'] as const).map((s) => (
                                <button
                                    key={s}
                                    type="button"
                                    onClick={() => openOrder(s)}
                                    className={`min-h-12 flex-1 rounded-lg text-sm font-semibold ${
                                        s === 'buy'
                                            ? 'bg-green-500 text-black'
                                            : 'bg-red-500 text-white'
                                    }`}
                                >
                                    {sideLabel(s)}
                                </button>
                            ))}
                        </div>
                    )}
                </section>
            )}

            <div ref={listRef}>
                <MyOrders
                    account={account}
                    accounts={accounts.data}
                    chosenTab={listTab}
                    onTab={setListTab}
                    // 보려고 누른 것이다. 주문을 채워 두지 않고 보던 탭 그대로 종목만 바꾼다.
                    onPick={(picked, from) => {
                        rememberAccount(from);
                        update({ symbol: picked, account: from });
                        toTop();
                    }}
                />
            </div>
        </div>
    );
}

/** 이만큼 새 시세가 없으면 묵은 시세라고 적는다. 멈춘 가격은 살아 있는 것처럼 보인다. */
const STALE_MS = 15_000;
const shares = new Intl.NumberFormat('ko-KR', { notation: 'compact', maximumFractionDigits: 1 });

/** 종목 이름과 지금 거래되는 가격. 정규장 밖이면 그 장의 가격이 크게 보이고, 정규장 종가는 아래에 적는다. */
const OLD_TRADE_MIN = 10;
/** 방금 난 체결이면 적지 않는다. */
function agoText(ms: number): string | null {
    const minutes = Math.floor(ms / 60_000);
    if (minutes < OLD_TRADE_MIN) return null;
    return minutes < 60 ? `${minutes}분 전 체결` : `${Math.floor(minutes / 60)}시간 전 체결`;
}

function QuoteHeader({
    symbol,
    quote,
    loading,
    updatedAt,
}: {
    symbol: string;
    quote: Quote | undefined;
    loading: boolean;
    /** 마지막으로 시세를 받은 시각(ms). */
    updatedAt: number;
}) {
    const [stale, setStale] = useState(false);
    useEffect(() => {
        setStale(false);
        const timer = setTimeout(() => setStale(updatedAt > 0), STALE_MS);
        return () => clearTimeout(timer);
    }, [updatedAt, symbol]);

    const outside = quote?.extended ?? null;
    const price = outside?.price ?? quote?.price ?? null;
    const { change, changePct } = outside ?? quote ?? { change: null, changePct: null };
    const session = quote?.session ?? (quote?.marketOpen ? 'regular' : 'closed');
    const isOutside = session !== 'regular' && session !== 'closed';
    // 한산한 종목의 시간외 가격은 몇 시간 전 체결일 수 있다.
    const tradedAgo = outside?.at == null ? null : agoText(updatedAt - outside.at);
    const facts = [
        ['시가', quote?.open, usd],
        ['고가', quote?.dayHigh, usd],
        ['저가', quote?.dayLow, usd],
        ['거래량', quote?.volume, shares.format],
    ] as const;
    return (
        <>
            <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                    <div className="flex items-baseline gap-1.5">
                        <h2 className="text-lg font-semibold">{symbol}</h2>
                        <p className="min-w-0 truncate text-xs text-neutral-400">{quote?.name}</p>
                    </div>
                    {quote && (
                        <p
                            className={`text-xs ${session === 'closed' ? 'text-neutral-400' : 'text-green-400'}`}
                        >
                            {SESSION_NAMES[session]}
                            {outside?.volume != null && (
                                <span className="text-neutral-400">
                                    {' '}
                                    거래량 {shares.format(outside.volume)}
                                </span>
                            )}
                            {tradedAgo && <span className="text-neutral-400"> {tradedAgo}</span>}
                            {isOutside && !outside && (
                                <span
                                    className={
                                        quote.extendedFailed
                                            ? 'text-yellow-500'
                                            : 'text-neutral-400'
                                    }
                                >
                                    {quote.extendedFailed
                                        ? ' 시세를 읽지 못했습니다'
                                        : ' 아직 체결 없음'}
                                </span>
                            )}
                        </p>
                    )}
                </div>
                <div className={`text-right ${stale ? 'opacity-50' : ''}`} aria-live="polite">
                    <p className="font-mono text-2xl font-semibold" data-testid="quote-price">
                        {price != null ? usd(price) : loading ? '…' : '시세 없음'}
                    </p>
                    {change != null && changePct != null && (
                        <p
                            className={`font-mono text-xs ${tone(change)}`}
                            data-testid="quote-change"
                        >
                            {change > 0 ? '▲' : change < 0 ? '▼' : ''} {signed(change)} (
                            {signed(changePct)}%)
                        </p>
                    )}
                    {outside && quote?.price != null && (
                        <p className="text-xs text-neutral-400" data-testid="regular-close">
                            정규장 종가 {usd(quote.price)}
                            {quote.changePct != null && ` (${signed(quote.changePct)}%)`}
                        </p>
                    )}
                </div>
            </div>
            {quote?.waiting && !stale && (
                <p role="alert" className="mt-1 text-xs text-yellow-500">
                    아직 오늘 체결을 받지 못했습니다. 어제 종가입니다.
                </p>
            )}
            {stale && (
                <p role="alert" className="mt-1 text-xs text-yellow-500">
                    {new Date(updatedAt).toLocaleTimeString('ko-KR')} 시세입니다. 새 시세를 받지
                    못하고 있습니다.
                </p>
            )}
            <dl className="mt-1 flex flex-wrap gap-x-3 text-xs text-neutral-400">
                {/* 정규장 밖에서는 끝난 장의 값이다. 지금 장의 고가로 읽으면 안 된다. */}
                {isOutside && facts.some(([, value]) => value != null) && <div>정규장</div>}
                {facts.map(
                    ([name, value, format]) =>
                        value != null && (
                            <div key={name} className="flex gap-1">
                                <dt>{name}</dt>
                                <dd className="font-mono text-neutral-300">{format(value)}</dd>
                            </div>
                        ),
                )}
            </dl>
        </>
    );
}
