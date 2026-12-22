import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useSearchParams } from 'react-router';
import {
    api,
    brokerLabel,
    CHART_TIMEFRAMES,
    type AccountHolding,
    type ChartTimeframe,
    type Quote,
} from '@/lib/api';
import { TickerSearch } from '@/components/TickerSearch';
import { StopTargetForm } from '@/components/StopTargetForm';
import { SymbolAnalysis, SymbolChart } from '@/components/SymbolInsight';
import { SymbolNews } from '@/components/SymbolNews';
import { OrderPanel } from '@/components/OrderPanel';
import { MyOrders, type ListTab } from '@/components/MyOrders';
import { useConditions, useManualOrders } from '@/lib/useMyOrders';
import {
    errorText,
    isLiveOrder,
    readAccount,
    readRecent,
    rememberAccount,
    rememberSymbol,
    sideLabel,
    signed,
    SYMBOL,
    tone,
    usd,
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
    const [side, setSide] = useState<Side>('buy');
    const [listTab, setListTab] = useState<ListTab | null>(null);
    const topRef = useRef<HTMLElement>(null);

    useEffect(() => {
        if (!symbol) return;
        rememberSymbol(symbol);
        setRecent(readRecent());
    }, [symbol]);

    const accounts = useQuery({
        queryKey: ['accounts'],
        queryFn: ({ signal }) => api.getAccounts(signal),
    });
    const quote = useQuery({
        queryKey: ['quote', symbol] as const,
        queryFn: ({ queryKey: [, qSymbol], signal }) => api.getQuote(qSymbol as string, signal),
        enabled: symbol != null,
        refetchInterval: QUOTE_REFRESH_MS,
        staleTime: 0,
    });
    const orders = useManualOrders();
    const conditions = useConditions();

    const wanted = params.get('account') ?? savedAccount;
    const account = accounts.data?.find((a) => a.broker === wanted) ?? accounts.data?.[0];
    const holding = account?.holdings?.find((h) => h.symbol === symbol);
    const broker = account?.broker;
    // 이 계좌, 이 종목의 대기 주문과 가격 예약. 차트에 가격을 긋고, 팔 수 있는 수량에서 뺀다.
    const live = useMemo(
        () =>
            (orders.data ?? []).filter(
                (o) => isLiveOrder(o) && o.symbol === symbol && o.broker === broker,
            ),
        [orders.data, symbol, broker],
    );
    const orderLines = useMemo(
        () => [
            ...live.flatMap((o) =>
                o.limitPrice
                    ? [{ price: Number(o.limitPrice), side: o.side, text: sideLabel(o.side) }]
                    : [],
            ),
            ...(conditions.data ?? []).flatMap((c) =>
                c.status === 'active' &&
                c.symbol === symbol &&
                c.broker === broker &&
                c.triggerPrice != null
                    ? [
                          {
                              price: Number(c.triggerPrice),
                              side: c.side,
                              text: `${sideLabel(c.side)} 예약`,
                          },
                      ]
                    : [],
            ),
        ],
        [live, conditions.data, symbol, broker],
    );
    const pendingSell = live
        .filter((o) => o.side === 'sell')
        .reduce((sum, o) => sum + o.quantity - o.filledQuantity, 0);

    if (accounts.isLoading) return <p className="text-sm text-neutral-500">계좌를 불러오는 중…</p>;
    if (accounts.error || !accounts.data || !account) {
        return (
            <p role="alert" className="text-sm text-red-400">
                계좌를 불러오지 못했습니다: {errorText(accounts.error ?? '설정된 계좌가 없습니다')}
            </p>
        );
    }

    /** 주문 화면을 연다. 종목 머리로 올려, 가격부터 주문 버튼까지 한 화면에 보이게 한다. */
    const openOrder = (nextSide: Side, nextSymbol = symbol) => {
        setSide(nextSide);
        update({ view: 'order', ...(nextSymbol ? { symbol: nextSymbol } : {}) });
        topRef.current?.scrollIntoView?.({ block: 'start' });
    };

    return (
        <div className="mx-auto flex max-w-xl flex-col gap-3">
            <h1 className="sr-only">매매</h1>
            <div className="flex gap-2" role="radiogroup" aria-label="계좌">
                {accounts.data.map((a) => (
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
                        <span className="block text-[11px] text-neutral-400">
                            {brokerLabel(a.broker)}
                        </span>
                        <span className="block font-mono text-sm">
                            {a.cash != null ? usd(a.cash) : '조회 실패'}
                        </span>
                    </button>
                ))}
            </div>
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

            {symbol && (
                <section
                    ref={topRef}
                    className="scroll-mt-2 rounded-lg border border-[#262626] bg-[#141414] p-3"
                >
                    <QuoteHeader
                        symbol={symbol}
                        quote={quote.data}
                        loading={quote.isLoading}
                        holding={holding}
                    />
                    <div className="mt-2 flex border-b border-[#262626]" role="tablist">
                        {VIEWS.map(([value, text]) => (
                            <button
                                key={value}
                                type="button"
                                role="tab"
                                aria-selected={view === value}
                                onClick={() => update({ view: value })}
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
                            livePrice={quote.data?.price ?? null}
                            avgPrice={holding && holding.avgPrice > 0 ? holding.avgPrice : null}
                            orderLines={orderLines}
                        />
                    )}
                    {view === 'order' && (
                        <>
                            <OrderPanel
                                key={symbol}
                                account={account}
                                symbol={symbol}
                                holding={holding}
                                pendingSell={pendingSell}
                                quote={quote.data}
                                side={side}
                                onSide={setSide}
                                onPlaced={(open) => setListTab(open ? 'open' : 'history')}
                            />
                            {holding && holding.manualQuantity > 0 && holding.avgPrice > 0 && (
                                <StopTargetForm
                                    broker={account.broker}
                                    symbol={symbol}
                                    avgPrice={holding.avgPrice}
                                    price={quote.data?.price ?? null}
                                    maxQuantity={holding.manualQuantity}
                                />
                            )}
                        </>
                    )}
                    {view === 'analysis' && (
                        <SymbolAnalysis
                            symbol={symbol}
                            timeframe={timeframe}
                            onTimeframe={(tf) => update({ tf })}
                        />
                    )}
                    {view === 'news' && <SymbolNews symbol={symbol} />}

                    {view !== 'order' && (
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

            <MyOrders
                account={account}
                chosenTab={listTab}
                onTab={setListTab}
                onPick={(picked, pickedSide) => openOrder(pickedSide, picked)}
            />
        </div>
    );
}

function QuoteHeader({
    symbol,
    quote,
    loading,
    holding,
}: {
    symbol: string;
    quote: Quote | undefined;
    loading: boolean;
    holding: AccountHolding | undefined;
}) {
    const price = quote?.price ?? null;
    const pnl =
        holding && holding.avgPrice > 0 && price != null
            ? (price / holding.avgPrice - 1) * 100
            : null;
    return (
        <>
            <div className="flex items-start justify-between gap-3">
                <div>
                    <h2 className="text-lg font-semibold">{symbol}</h2>
                    {quote && (
                        <p
                            className={`text-[11px] ${quote.marketOpen ? 'text-green-400' : 'text-neutral-500'}`}
                        >
                            {quote.marketOpen ? '정규장' : '장 마감'}
                        </p>
                    )}
                </div>
                <div className="text-right" aria-live="polite">
                    <p className="font-mono text-2xl font-semibold" data-testid="quote-price">
                        {price != null ? usd(price) : loading ? '…' : '시세 없음'}
                    </p>
                    {quote?.change != null && quote.changePct != null && (
                        <p
                            className={`font-mono text-xs ${tone(quote.change)}`}
                            data-testid="quote-change"
                        >
                            {quote.change > 0 ? '▲' : quote.change < 0 ? '▼' : ''}{' '}
                            {signed(quote.change)} ({signed(quote.changePct)}%)
                        </p>
                    )}
                </div>
            </div>
            <dl className="mt-1 flex flex-wrap gap-x-3 text-[11px] text-neutral-500">
                {(
                    [
                        ['시가', quote?.open],
                        ['고가', quote?.dayHigh],
                        ['저가', quote?.dayLow],
                    ] as const
                ).map(
                    ([name, value]) =>
                        value != null && (
                            <div key={name} className="flex gap-1">
                                <dt>{name}</dt>
                                <dd className="font-mono text-neutral-300">{usd(value)}</dd>
                            </div>
                        ),
                )}
                {holding && (
                    <div className="flex gap-1">
                        <dt>보유</dt>
                        <dd className="text-neutral-300">
                            {holding.quantity}주
                            {pnl != null && (
                                <span className={`ml-1 font-mono ${tone(pnl)}`}>
                                    {signed(pnl)}%
                                </span>
                            )}
                            {holding.botQuantity > 0 && ` (봇 ${holding.botQuantity}주)`}
                        </dd>
                    </div>
                )}
            </dl>
        </>
    );
}
