import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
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
import { CARD, Facts, type Fact } from '@/components/Panel';
import { Sheet } from '@/components/Sheet';
import { Toast, type ToastMessage } from '@/components/Toast';
import { SymbolAnalysis, SymbolChart } from '@/components/SymbolInsight';
import { SymbolNews } from '@/components/SymbolNews';
import { OrderPanel } from '@/components/OrderPanel';
import { MyOrders, Waiting, type ListTab } from '@/components/MyOrders';
import { StopTargetForm } from '@/components/StopTargetForm';
import { useChart } from '@/lib/useChart';
import { useConditions, useManualOrders } from '@/lib/useMyOrders';
import {
    clockText,
    EMPTY_EXIT,
    errorText,
    exitsOf,
    isLiveOrder,
    myShare,
    orderStart,
    readAccount,
    readRecent,
    readRegularOnly,
    rememberAccount,
    rememberRegularOnly,
    rememberSymbol,
    reservationName,
    reservedShares,
    SESSION_NAMES,
    sessionOf,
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

/** 보던 화면 위에 띄운 창. 주문이거나, 손절과 익절이다. */
type Popup =
    | { kind: 'order'; side: Side; start: OrderStart | null }
    | { kind: 'exit'; draft: ExitDraft };

/**
 * 매매 — 운영자가 직접 내는 주문. 위는 고른 종목(차트, 주문, 분석, 뉴스), 아래는 내 주문(대기, 보유, 내역)이다.
 * 차트나 분석을 보다가 낸 주문은 그 화면 위의 창에서 낸다. 호가를 보며 내는 주문은 주문 탭에 있다.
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
    const [popup, setPopup] = useState<Popup | null>(null);
    const [toast, setToast] = useState<ToastMessage | null>(null);
    // 상태 화면의 "주문 내역"은 내역을 펴고 그 자리로 온다.
    const [toHistory] = useState(() => params.get('list') === 'history');
    const [listTab, setListTab] = useState<ListTab | null>(toHistory ? 'history' : null);
    const [regularOnly, setRegularOnly] = useState(readRegularOnly);
    const chooseRegularOnly = (on: boolean) => {
        rememberRegularOnly(on);
        setRegularOnly(on);
    };
    const topRef = useRef<HTMLDivElement>(null);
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
    const stale = useStale(quote.dataUpdatedAt, symbol);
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
    const reservedSell = reservedShares(reserved);
    // 적던 주문은 그 종목, 그 계좌의 것이다.
    useEffect(() => setPopup(null), [symbol, broker]);
    const share = holding && myShare(holding);
    const avgPrice = share && share.avgPrice > 0 ? share.avgPrice : null;
    /** 차트와 가격표에 "내 평단"이라고 적을 것. 봇의 주식이 섞인 평단이면 적지 않는다. */
    const ownAvgPrice = share?.blended ? null : avgPrice;
    const canSell = avgPrice != null && holding!.manualQuantity > 0;
    // 다 팔렸으면 손절, 익절 창을 닫는다. 보유를 못 읽은 동안은 모르는 것이라 닫지 않는다.
    const soldOut = account?.holdings != null && !canSell;
    useEffect(() => {
        if (soldOut) setPopup((open) => (open?.kind === 'exit' ? null : open));
    }, [soldOut]);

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
    const levels = chart.data?.levels ?? [];
    const exits = conditions.data && symbol ? exitsOf(reserved, symbol) : null;
    /** 종목 머리로 올린다. 가격, 내 보유, 그 아래 칸이 한 화면에 보인다. */
    const toTop = () => topRef.current?.scrollIntoView?.({ block: 'start' });
    /** 차트나 분석에서 가격을 골랐다. 보던 화면 위에 그 가격으로 채운 창을 띄운다. */
    const pickPrice = (action: PriceAction, picked: number) => {
        if (action === 'buy' || action === 'sell') {
            const now = price ?? chart.data?.bars.at(-1)?.close ?? null;
            setPopup({ kind: 'order', side: action, start: orderStart(action, picked, now) });
        } else if (avgPrice != null) {
            const draft = withExitPrice(EMPTY_EXIT, action, picked, avgPrice);
            setPopup({ kind: 'exit', draft });
        }
    };
    const warning = (
        <QuoteWarning waiting={quote.data?.waiting} stale={stale} updatedAt={quote.dataUpdatedAt} />
    );
    const showOpenOrders = () => {
        setPopup(null);
        setToast(null);
        setListTab('open');
        listRef.current?.scrollIntoView?.({ block: 'start' });
    };
    /** 방금 산 주식의 손절, 익절. */
    const setExits = () => {
        setToast(null);
        setPopup({ kind: 'exit', draft: EMPTY_EXIT });
    };
    /** 주문칸. 창에서는 그 창의 방향과 가격으로 시작하고, 주문 탭에서는 `null`이다. */
    const orderPanel = (opened: Extract<Popup, { kind: 'order' }> | null) =>
        symbol && (
            <OrderPanel
                key={symbol}
                account={account}
                symbol={symbol}
                holding={holding}
                pendingSell={pendingSell}
                reservedSell={reservedSell}
                quote={quote.data}
                firstSide={opened?.side}
                start={opened?.start}
                onPlaced={(open, result) => {
                    setListTab(open ? 'open' : 'history');
                    // 창에서 낸 주문은 창을 닫고 보던 화면에서 결과를 알린다. 거절됐으면 고칠 수 있게 그대로 둔다.
                    if (!opened || !result.ok) return;
                    setPopup(null);
                    setToast(result);
                }}
                onShowOpen={showOpenOrders}
                onSetExits={setExits}
                levels={levels}
            />
        );

    return (
        <div className="mx-auto flex max-w-xl flex-col gap-3">
            <h1 className="sr-only">매매</h1>
            {/* 검색 결과는 이 줄의 폭을 다 쓴다. */}
            <div className="relative flex flex-wrap gap-2">
                <div className="flex gap-1.5" role="radiogroup" aria-label="계좌">
                    {accounts.data.map((a) => {
                        const held = a.holdings?.find((h) => h.symbol === symbol)?.quantity ?? 0;
                        const chosen = a.broker === account.broker;
                        return (
                            <button
                                key={a.broker}
                                type="button"
                                role="radio"
                                aria-checked={chosen}
                                onClick={() => {
                                    rememberAccount(a.broker);
                                    update({ account: a.broker });
                                }}
                                className={`bg-card min-h-12 rounded-lg border px-2.5 text-left text-xs ${
                                    chosen ? 'border-ink' : 'border-line text-neutral-400'
                                }`}
                            >
                                <span className="font-medium">{brokerLabel(a.broker)}</span>
                                {held > 0 && <span className="text-2xs"> {held}주</span>}
                                <span className="text-2xs block text-neutral-400 tabular-nums">
                                    현금 {a.cash != null ? usd(a.cash) : '조회 실패'}
                                </span>
                            </button>
                        );
                    })}
                </div>
                <TickerSearch
                    onSelect={(r) => update({ symbol: r.symbol })}
                    placeholder="종목 검색"
                    recent={recent}
                    className="min-w-28 flex-1"
                />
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
            {/* 보유 종목 사이를 바로 오간다. 목록은 차트와 분석 아래 멀리 있다. */}
            {(account.holdings?.length ?? 0) > 0 && (
                <div
                    className="scrollbar-hide -mt-1.5 -mr-3 flex gap-1.5 overflow-x-auto pr-3"
                    role="group"
                    aria-label="보유 종목"
                >
                    {/* 오늘의 등락으로 읽지 않게 무엇의 %인지 적는다. */}
                    <span className="flex shrink-0 items-center text-xs text-neutral-500">
                        내 손익
                    </span>
                    {account.holdings!.map((h) => {
                        const bought = myShare(h).avgPrice;
                        return (
                            <button
                                key={h.symbol}
                                type="button"
                                aria-pressed={h.symbol === symbol}
                                onClick={() => update({ symbol: h.symbol })}
                                className={`bg-card min-h-11 shrink-0 rounded-lg border px-3 text-xs ${
                                    h.symbol === symbol
                                        ? 'border-ink font-medium'
                                        : 'border-line text-neutral-300'
                                }`}
                            >
                                {h.symbol}{' '}
                                {bought > 0 && (
                                    <span className={tone(nowOf(h) - bought)}>
                                        {signed((nowOf(h) / bought - 1) * 100, 1)}%
                                    </span>
                                )}
                            </button>
                        );
                    })}
                </div>
            )}

            {symbol && (
                <div ref={topRef} className="flex flex-col gap-3">
                    {/* 내려 읽는 동안에도 무엇을 얼마에 보고 있는지 남는다. */}
                    <section className="border-line bg-page sticky top-(--top) z-20 -mx-3 border-b px-3 py-2">
                        <QuoteHeader
                            symbol={symbol}
                            quote={quote.data}
                            loading={quote.isLoading}
                            updatedAt={quote.dataUpdatedAt}
                            stale={stale}
                            warning={warning}
                        />
                    </section>
                    {holding && (
                        <MyPosition
                            broker={account.broker}
                            holding={holding}
                            price={price}
                            exits={exits}
                            onExit={(draft) => setPopup({ kind: 'exit', draft })}
                        />
                    )}
                    <div className="border-line flex border-b" role="tablist">
                        {VIEWS.map(([value, text]) => (
                            <button
                                key={value}
                                type="button"
                                role="tab"
                                aria-selected={view === value}
                                onClick={() => {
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
                        <>
                            <SymbolChart
                                symbol={symbol}
                                timeframe={timeframe}
                                onTimeframe={(tf) => update({ tf })}
                                regularOnly={regularOnly}
                                onRegularOnly={chooseRegularOnly}
                                livePrice={price}
                                regularPrice={regularPrice}
                                avgPrice={ownAvgPrice}
                                orderLines={orderLines}
                                canSell={canSell}
                                onPick={pickPrice}
                            />
                            <DayFacts quote={quote.data} />
                        </>
                    )}
                    {view === 'order' && <section className={CARD}>{orderPanel(null)}</section>}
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
                                avgPrice: ownAvgPrice,
                                quantity: share?.quantity ?? 0,
                                orders: orderLines,
                                canSell,
                            }}
                            onPick={pickPrice}
                        />
                    )}
                    {view === 'news' && <SymbolNews symbol={symbol} />}

                    {view !== 'order' && (
                        // 차트나 뉴스를 보다가 엄지로 바로 주문 창을 연다. 모바일에서는 하단 메뉴 바로 위에 붙는다.
                        <div className="border-line bg-page sticky bottom-(--dock) z-10 -mx-3 flex gap-2 border-t px-3 py-2">
                            {(['sell', 'buy'] as const).map((s) => (
                                <button
                                    key={s}
                                    type="button"
                                    onClick={() =>
                                        setPopup({ kind: 'order', side: s, start: null })
                                    }
                                    className={`min-h-12 flex-1 rounded-lg text-sm font-semibold ${
                                        s === 'buy'
                                            ? 'text-on-buy bg-green-500'
                                            : 'bg-red-500 text-white'
                                    }`}
                                >
                                    {sideLabel(s)}
                                </button>
                            ))}
                        </div>
                    )}
                </div>
            )}
            {symbol && popup && (
                <Sheet
                    label={popup.kind === 'order' ? '주문' : '손절, 익절'}
                    head={
                        <SheetHead
                            broker={account.broker}
                            symbol={symbol}
                            quote={quote.data}
                            price={price}
                        />
                    }
                    onClose={() => setPopup(null)}
                >
                    {warning}
                    {popup.kind === 'order' ? (
                        orderPanel(popup)
                    ) : avgPrice == null ? (
                        <p role="alert" className="text-sm text-yellow-500">
                            {/* 처음 산 종목은 보유를 다시 읽을 때까지 평단이 없다. */}
                            {accounts.isFetching
                                ? '보유 수량을 확인하는 중…'
                                : '보유 수량을 확인하지 못했습니다.'}
                        </p>
                    ) : (
                        <>
                            {exits && exits.length > 0 && (
                                <div className="border-line mb-3 border-b pb-3">
                                    <Waiting orders={[]} reservations={exits} />
                                </div>
                            )}
                            <StopTargetForm
                                broker={account.broker}
                                symbol={symbol}
                                avgPrice={avgPrice}
                                blended={share?.blended}
                                price={price}
                                maxQuantity={holding!.manualQuantity}
                                exits={exits}
                                levels={levels}
                                draft={popup.draft}
                                onDraft={(draft) => setPopup({ kind: 'exit', draft })}
                                onDone={(text) => {
                                    setPopup(null);
                                    setToast({ text });
                                }}
                            />
                        </>
                    )}
                </Sheet>
            )}
            {toast && (
                <Toast
                    message={toast}
                    onClose={() => setToast(null)}
                    onShowOpen={showOpenOrders}
                    onSetExits={
                        toast.bought?.symbol === symbol && toast.bought.broker === broker
                            ? setExits
                            : undefined
                    }
                />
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

/** 새 시세를 받은 지 오래됐는가. */
function useStale(updatedAt: number, symbol: string | null): boolean {
    const [stale, setStale] = useState(false);
    useEffect(() => {
        setStale(false);
        const timer = setTimeout(() => setStale(updatedAt > 0), STALE_MS);
        return () => clearTimeout(timer);
    }, [updatedAt, symbol]);
    return stale;
}

/** 보이는 가격을 믿으면 안 되는 이유. 주문 창이 종목 머리를 덮으므로 창 안에도 같이 놓는다. */
function QuoteWarning({
    waiting,
    stale,
    updatedAt,
}: {
    waiting: boolean | undefined;
    stale: boolean;
    updatedAt: number;
}) {
    if (!stale && !waiting) return null;
    return (
        <p role="alert" className="my-1 text-xs text-yellow-500">
            {stale
                ? `${new Date(updatedAt).toLocaleTimeString('ko-KR')} 시세입니다. 새 시세를 받지 못하고 있습니다.`
                : '아직 오늘 체결을 받지 못했습니다. 어제 종가입니다.'}
        </p>
    );
}

/** 창의 머리: 어느 계좌에서 무엇을 지금 얼마에. */
function SheetHead({
    broker,
    symbol,
    quote,
    price,
}: {
    broker: string;
    symbol: string;
    quote: Quote | undefined;
    price: number | null;
}) {
    const changePct = (quote?.extended ?? quote)?.changePct;
    return (
        <p className="truncate font-semibold tabular-nums">
            <span className="text-sm font-normal text-neutral-400">{brokerLabel(broker)}</span>{' '}
            {symbol} {price != null && usd(price)}{' '}
            {changePct != null && (
                <span className={`text-sm font-normal ${tone(changePct)}`}>
                    {signed(changePct)}%
                </span>
            )}
        </p>
    );
}

/** 이만큼 새 시세가 없으면 묵은 시세라고 적는다. 멈춘 가격은 살아 있는 것처럼 보인다. */
const STALE_MS = 15_000;
const shares = new Intl.NumberFormat('ko-KR', { notation: 'compact', maximumFractionDigits: 1 });

const OLD_TRADE_MIN = 10;
/** 방금 난 체결이면 적지 않는다. */
function agoText(ms: number): string | null {
    const minutes = Math.floor(ms / 60_000);
    if (minutes < OLD_TRADE_MIN) return null;
    return minutes < 60 ? `${minutes}분 전 체결` : `${Math.floor(minutes / 60)}시간 전 체결`;
}

/** 종목 이름과 지금 거래되는 가격. 정규장 밖이면 그 장의 가격이 크게 보인다. */
function QuoteHeader({
    symbol,
    quote,
    loading,
    updatedAt,
    stale,
    warning,
}: {
    symbol: string;
    quote: Quote | undefined;
    loading: boolean;
    /** 마지막으로 시세를 받은 시각(ms). */
    updatedAt: number;
    stale: boolean;
    warning: ReactNode;
}) {
    const outside = quote?.extended ?? null;
    const price = outside?.price ?? quote?.price ?? null;
    const { change, changePct } = outside ?? quote ?? { change: null, changePct: null };
    const session = sessionOf(quote);
    const isOutside = session !== 'regular' && session !== 'closed';
    // 한산한 종목의 시간외 가격은 몇 시간 전 체결일 수 있다.
    const tradedAgo = outside?.at == null ? null : agoText(updatedAt - outside.at);
    return (
        <>
            <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                    <div className="flex items-baseline gap-1.5">
                        <h2 className="text-lg font-semibold">{symbol}</h2>
                        <p className="min-w-0 truncate text-xs text-neutral-400">{quote?.name}</p>
                    </div>
                    {quote && (
                        <p className="flex flex-wrap gap-x-2 text-xs text-neutral-400">
                            <span>
                                <span className={session === 'closed' ? '' : 'text-green-400'}>
                                    {SESSION_NAMES[session]}
                                </span>
                                {session === 'regular'
                                    ? quote.closesAt && `, ${clockText(quote.closesAt)}까지`
                                    : quote.opensAt && `, ${clockText(quote.opensAt)} 개장`}
                            </span>
                            {tradedAgo && <span>{tradedAgo}</span>}
                            {isOutside && !outside && (
                                <span className={quote.extendedFailed ? 'text-yellow-500' : ''}>
                                    {quote.extendedFailed
                                        ? '시세를 읽지 못했습니다'
                                        : '아직 체결 없음'}
                                </span>
                            )}
                            {isOutside && quote.changePct != null && (
                                <span>
                                    정규장{' '}
                                    <span className={tone(quote.changePct)}>
                                        {signed(quote.changePct)}%
                                    </span>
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
                </div>
            </div>
            {warning}
        </>
    );
}

/** 오늘 정규장의 값. 차트 아래에만 둔다: 다른 탭에서는 자리만 차지한다. */
function DayFacts({ quote }: { quote: Quote | undefined }) {
    const fact = (name: string, value: number | null | undefined, format = usd): Fact[] =>
        value == null ? [] : [[name, format(value)]];
    const session = sessionOf(quote);
    const facts = [
        // 정규장 밖에서는 끝난 장의 값이다. 지금 장의 고가로 읽으면 안 된다.
        ...(session === 'regular' || session === 'closed' ? [] : fact('정규장', quote?.price)),
        ...fact('시가', quote?.open),
        ...fact('고가', quote?.dayHigh),
        ...fact('저가', quote?.dayLow),
        ...fact('거래량', quote?.volume, shares.format),
        ...fact('시간외 거래량', quote?.extended?.volume, shares.format),
    ];
    if (facts.length === 0) return null;
    return (
        <section className={CARD} data-testid="regular-session">
            <Facts items={facts} />
        </section>
    );
}
