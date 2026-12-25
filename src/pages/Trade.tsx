import {
    useCallback,
    useEffect,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
    type ReactNode,
} from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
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
import { Sheet, SheetFrame } from '@/components/Sheet';
import { Toast, type ToastMessage } from '@/components/Toast';
import { SymbolAnalysis, SymbolChart } from '@/components/SymbolInsight';
import { SymbolNews } from '@/components/SymbolNews';
import { OrderPanel, type OrderForm } from '@/components/OrderPanel';
import { MyOrders, OpenOrders, Waiting, type ListTab } from '@/components/MyOrders';
import { StopTargetForm } from '@/components/StopTargetForm';
import { sendingKey } from '@/lib/query-client';
import { useChart } from '@/lib/useChart';
import {
    useAccountsFollowOrders,
    useConditions,
    useManualOrders,
    useOutsideOrders,
} from '@/lib/useMyOrders';
import { useWide } from '@/lib/useWide';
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
    withoutReserved,
    type ExitDraft,
    type OrderStart,
    type PriceAction,
    type Side,
} from '@/lib/trade';

/** 주문칸이 시작하는 방향과 가격. `id`가 바뀌면 새 주문칸이고, 그대로면 떠 있는 주문칸의 가격만 바뀐다. */
interface Opened {
    id: number;
    side: Side;
    start: OrderStart | null;
}
/** 보던 화면 위에 띄운 창. 주문이거나, 손절과 익절이거나, 걸어 둔 주문의 목록이다. */
type Popup = ({ kind: 'order' } & Opened) | { kind: 'exit'; draft: ExitDraft } | { kind: 'open' };
const POPUP_NAMES = { order: '주문', exit: '손절, 익절', open: '대기 주문' } as const;
const NOT_OPENED: Opened = { id: 0, side: 'buy', start: null };

/**
 * 매매 — 운영자가 직접 내는 주문. 위는 고른 종목(차트, 주문, 분석, 뉴스), 아래는 내 주문(대기, 보유, 내역)이다.
 *
 * 차트나 분석을 보면서 낸다. 폰에서는 주문칸이 아래에 낮게 뜨고 뒤의 차트와 분석을 그대로 쓴다(내리고, 탭을 바꾸고, 가격을 고른다).
 * 넓은 화면에서는 오른쪽에 늘 있다. 호가를 보며 내는 주문은 폰에서는 주문 탭에 있다.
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
    const wide = useWide();
    const [popup, setPopup] = useState<Popup | null>(null);
    /** 창이 아닌 주문칸(폰의 주문 탭, 넓은 화면의 오른쪽)이 시작하는 방향과 가격. */
    const [docked, setDocked] = useState(NOT_OPENED);
    const lastId = useRef(0);
    /** 주문칸에 적던 것과, 어느 계좌와 종목의 어느 칸(`Opened.id`)이었는지. 창을 닫거나 탭을 옮겨 칸이 사라져도 남는다. */
    const written = useRef<{ of: string; id: number; form: OrderForm } | null>(null);
    const queryClient = useQueryClient();
    /** 화면 위에 띄운 결과들. 실패는 직접 닫을 때까지 남는다: 그 뒤에 온 다른 것의 성공이 덮으면, 걸려 있는 주문을 취소된 줄 안다. */
    const [toasts, setToasts] = useState<Array<{ id: number; message: ToastMessage }>>([]);
    const showToast = useCallback((message: ToastMessage) => {
        const id = ++lastId.current;
        setToasts((now) => [...now.filter((t) => t.message.ok === false), { id, message }]);
    }, []);
    // 상태 화면의 "주문 내역"은 내역을 펴고 그 자리로 온다.
    const [toHistory] = useState(() => params.get('list') === 'history');
    const [listTab, setListTab] = useState<ListTab | null>(toHistory ? 'history' : null);
    const [regularOnly, setRegularOnly] = useState(readRegularOnly);
    const chooseRegularOnly = (on: boolean) => {
        rememberRegularOnly(on);
        setRegularOnly(on);
    };
    const topRef = useRef<HTMLDivElement>(null);
    const headRef = useRef<HTMLElement>(null);
    const viewRef = useRef<HTMLDivElement>(null);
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
        // 시세는 계좌의 것이 아니라 시장의 것이다. 계좌를 바꿔도 같은 시세를 본다.
        queryKey: ['quote', symbol] as const,
        queryFn: ({ queryKey: [, qSymbol], signal }) => api.getQuote(qSymbol as string, signal),
        enabled: symbol != null,
        refetchInterval: QUOTE_REFRESH_MS,
        staleTime: 0,
    });
    const stale = useStale(quote.dataUpdatedAt, symbol);
    const orders = useManualOrders();
    const conditions = useConditions();
    const outside = useOutsideOrders();
    useAccountsFollowOrders(orders.data, outside.data);
    const chart = useChart(symbol, timeframe, !regularOnly);

    // 모든 계좌의 대기 주문과 예약(증권사 앱에서 낸 것까지). 예약이 증권사에 걸어 둔 주문은 그 예약 한 줄이 대신한다.
    const allLive = useMemo(
        () => withoutReserved(orders.data ?? [], conditions.data ?? []).filter(isLiveOrder),
        [orders.data, conditions.data],
    );
    const allReserved = useMemo(
        () => (conditions.data ?? []).filter((c) => c.status === 'active'),
        [conditions.data],
    );
    const waiting =
        allLive.length +
        allReserved.length +
        (outside.data?.orders.length ?? 0) +
        (outside.data?.reserved.length ?? 0);
    // 이 계좌, 이 종목의 것. 차트에 가격을 긋고, 팔 수 있는 수량에서 뺀다. 예약이 묶은 주식은 빼지 않는다: 직접 내는 주문이 먼저라
    // 서버가 그것을 치우고 낸 뒤 다시 건다.
    const live = useMemo(
        () => allLive.filter((o) => o.symbol === symbol && o.broker === broker),
        [allLive, symbol, broker],
    );
    const fromBrokerApp = useMemo(() => {
        const isHere = (o: { symbol: string; broker: string }) =>
            o.symbol === symbol && o.broker === broker;
        return {
            orders: outside.data?.orders.filter(isHere) ?? [],
            reserved: outside.data?.reserved.filter(isHere) ?? [],
        };
    }, [outside.data, symbol, broker]);
    const reserved = useMemo(
        () => allReserved.filter((c) => c.symbol === symbol && c.broker === broker),
        [allReserved, symbol, broker],
    );
    const orderLines = useMemo(
        () => [
            ...[...live, ...fromBrokerApp.orders].flatMap((o) =>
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
            ...fromBrokerApp.reserved.flatMap((o) =>
                o.limitPrice
                    ? [
                          {
                              price: o.limitPrice,
                              side: o.side,
                              text: `${sideLabel(o.side)} 예약`,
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
        [live, reserved, fromBrokerApp],
    );
    const pendingSell = [...live, ...fromBrokerApp.orders]
        .filter((o) => o.side === 'sell')
        .reduce((sum, o) => sum + o.quantity - o.filledQuantity, 0);
    const reservedSell = reservedShares(reserved);
    /** 이 계좌에서 예약이 증권사에 걸어 둔 매수가 묶은 현금. 종목을 가리지 않는다: 직접 내는 매수가 모자라면 서버가 모두 거둔다. */
    const reservedCash = (orders.data ?? [])
        .filter((o) => o.broker === broker && o.side === 'buy' && o.conditionId && isLiveOrder(o))
        .reduce((sum, o) => sum + Number(o.limitPrice ?? 0) * (o.quantity - o.filledQuantity), 0);
    const place = `${broker}:${symbol}`;
    // 적던 주문은 그 종목, 그 계좌의 것이다. 주문칸도 새로 만든다: 남아 있으면 앞 종목에서 고른 방향과 가격이 그대로다.
    useEffect(() => {
        setPopup(null);
        setDocked({ ...NOT_OPENED, id: ++lastId.current });
    }, [place]);
    /** 주문칸이 알려 온, 적은 것. 거절돼 되돌아온 것이면 그사이 새로 적은 것이 없을 때만 둔다. */
    const keepForm = (id: number, form: OrderForm | null, isReturned = false) => {
        if (isReturned && written.current) return;
        written.current = form && { of: place, id, form };
        // 낸 주문의 방향과 가격으로 다시 시작하지 않는다. 떠 있는 칸은 그대로고, 다시 그릴 때 처음부터다.
        if (!form) setDocked((d) => (d.id === id ? { ...NOT_OPENED, id } : d));
    };
    /** 주문칸이 시작할 때 채울 것. 같은 칸이면 적던 그대로고, 같은 방향의 새 주문이면 수량만이다. */
    const readForm = ({ id, side }: Opened): Partial<OrderForm> => {
        const last = written.current;
        if (last?.of !== place) return {};
        if (last.id === id) return last.form;
        return last.form.side === side ? { quantityText: last.form.quantityText } : {};
    };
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

    /** 종목 머리로 올린다. 계좌와 검색이 위로 비켜야 주문칸과 차트가 한 화면에 보인다. */
    const toTop = () => topRef.current?.scrollIntoView?.({ block: 'start' });
    // 탭마다 읽던 자리. 분석을 읽다가 차트를 보고 와도 그 줄에서 이어 읽는다. 종목이 바뀌면 처음부터다.
    const places = useRef<Partial<Record<View, number>>>({});
    useEffect(() => {
        places.current = {};
    }, [symbol]);
    const openView = (next: View) => {
        places.current[view] = document.documentElement.scrollTop;
        if (next === 'order' && popup?.kind === 'order') {
            // 호가를 보려고 옮긴 것이다. 적던 방향과 가격, 수량으로 이어 간다.
            setDocked(popup);
            setPopup(null);
        }
        if (next === view) toTop();
        else update({ view: next });
    };
    /** 뒤 화면에서 마지막으로 닿은 줄(가격표의 한 줄). 차트를 눌렀거나 아래 버튼으로 열었으면 null이다. */
    const touched = useRef<Element | null>(null);
    /** 보던 화면 위에 떠 있는 창의 높이. 없으면 0. */
    const covered = useRef(0);
    /**
     * 창을 부른 줄이나 차트가 창에 가려졌으면 그만큼 올린다. 보면서 적으려고 여는 창이다. 떠 있던 창이 `before`에서 더 커진 것이면
     * 그때까지 보이던 것만이다: 그사이 다른 곳을 읽고 있으면 끌고 가지 않는다.
     */
    const reveal = useCallback((before = 0) => {
        const head = headRef.current;
        const spot = touched.current?.isConnected
            ? touched.current
            : // 차트 탭에서는 시간축 버튼이 아니라 차트(`data-spot`)를 남긴다.
              (viewRef.current?.querySelector('[data-spot]') ?? viewRef.current);
        if (!head || !spot || covered.current === 0) return;
        const { top, bottom } = spot.getBoundingClientRect();
        if (before > 0 && bottom > window.innerHeight - before) return;
        const hidden = bottom - (window.innerHeight - covered.current);
        // 남은 자리보다 긴 것(차트)이면 그 위쪽이 종목 머리 바로 아래에 오면 된다. 머리는 올리면 위에 붙으므로 붙은 자리로 센다.
        const under = (parseFloat(getComputedStyle(head).top) || 0) + head.offsetHeight;
        const by = Math.min(hidden + SPOT_GAP_PX, top - under - SPOT_GAP_PX);
        document.documentElement.scrollTop += Math.max(0, by);
    }, []);
    useEffect(() => {
        if (!popup) covered.current = 0;
    }, [popup]);
    const drawn = useRef(view);
    useLayoutEffect(() => {
        if (drawn.current === view) return;
        drawn.current = view;
        touched.current = null;
        toTop();
        const page = document.documentElement;
        const place = places.current[view];
        page.scrollTop = Math.max(page.scrollTop, place ?? 0);
        if (place == null) reveal();
    }, [view, reveal]);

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
    /** 지금 거래되는 가격: 정규장 밖이면 그 장의 가격, 닫혀 있으면 마지막 애프터장의 가격, 아니면 정규장 가격. */
    const price = quote.data?.extended?.price ?? regularPrice;
    /** 보고 있는 종목은 머리의 가격으로 센다. 바로 아래의 내 보유와 숫자가 달라지면 안 된다. */
    const nowOf = (h: AccountHolding) =>
        h.symbol === symbol ? (price ?? h.currentPrice) : h.currentPrice;
    const levels = chart.data?.levels ?? [];
    const exits = conditions.data && symbol ? exitsOf(reserved, symbol) : null;
    /**
     * 주문칸을 그 방향과 가격으로 시작한다. 폰에서는 창으로 띄운다. 같은 방향의 주문칸이 이미 떠 있으면 거기에 가격만 넣는다: 고른
     * 방식(예약, 30일)까지 처음으로 돌아가면 안 된다. 앞의 것을 보내는 중이면 그 답이 이 주문을 닫지 않게 새로 연다.
     */
    const startOrder = (side: Side, start: OrderStart | null) => {
        const shownNow = wide ? docked : popup?.kind === 'order' ? popup : null;
        // 방향은 칸 안에서도 바꾼다.
        const last = written.current;
        const sideNow = last && last.id === shownNow?.id ? last.form.side : shownNow?.side;
        const isSending =
            broker != null &&
            symbol != null &&
            queryClient.isMutating({ mutationKey: sendingKey(broker, symbol) }) > 0;
        const isSame = start != null && sideNow === side && !isSending;
        const id = shownNow && isSame ? shownNow.id : ++lastId.current;
        const opened = { id, side, start };
        if (wide) {
            setPopup(null);
            setDocked(opened);
        } else {
            setPopup({ kind: 'order', ...opened });
        }
    };
    /**
     * 차트나 분석에서 가격을 골랐다. 그 가격으로 채운 주문칸을 보던 화면 옆에 띄운다. 이미 떠 있으면 거기에 넣는다: 손절을 고른 뒤
     * 익절도 분석에서 고를 수 있다.
     */
    const pickPrice = (action: PriceAction, picked: number) => {
        if (action === 'buy' || action === 'sell') {
            const now = price ?? chart.data?.bars.at(-1)?.close ?? null;
            startOrder(action, orderStart(action, picked, now));
        } else if (avgPrice != null) {
            setPopup((open) => ({
                kind: 'exit',
                draft: withExitPrice(
                    open?.kind === 'exit' ? open.draft : EMPTY_EXIT,
                    action,
                    picked,
                ),
            }));
        }
    };
    const warning = (
        <QuoteWarning waiting={quote.data?.waiting} stale={stale} updatedAt={quote.dataUpdatedAt} />
    );
    /** 걸어 둔 주문을 보던 화면 위에 띄운다. 아래 목록까지 내려갔다가 읽던 자리로 돌아오지 않게 한다. */
    const showOpenOrders = () => {
        setToasts([]);
        if (!wide) return setPopup({ kind: 'open' });
        setListTab('open');
        listRef.current?.scrollIntoView?.({ block: 'nearest' });
    };
    /** 목록에서 고른 종목을 연다. 보려고 누른 것이라 주문을 채워 두지 않고, 보던 탭 그대로 종목만 바꾼다. */
    const openSymbol = (picked: string, from: string) => {
        setPopup(null);
        rememberAccount(from);
        update({ symbol: picked, account: from });
        toTop();
    };
    /** 주문 창을 여는 버튼. */
    const openOrder = (side: Side) => (
        <button
            type="button"
            onClick={() => {
                touched.current = null;
                startOrder(side, null);
            }}
            className={`min-h-12 flex-1 rounded-lg text-sm font-semibold ${
                side === 'buy' ? 'text-on-buy bg-green-500' : 'bg-red-500 text-white'
            }`}
        >
            {sideLabel(side)}
        </button>
    );
    /** 방금 산 주식의 손절, 익절. */
    const setExits = () => {
        setToasts([]);
        setPopup({ kind: 'exit', draft: EMPTY_EXIT });
    };
    /** 주문칸. `inSheet`면 보던 화면 위의 창이고, 아니면 주문 탭이나 넓은 화면의 오른쪽이다. */
    const orderPanel = (opened: Opened, inSheet: boolean) =>
        symbol && (
            <OrderPanel
                key={`${symbol}:${opened.id}`}
                account={account}
                symbol={symbol}
                holding={holding}
                pendingSell={pendingSell}
                reservedSell={reservedSell}
                reservedCash={reservedCash}
                quote={quote.data}
                book={!inSheet}
                firstSide={opened.side}
                start={opened.start}
                saved={() => readForm(opened)}
                onForm={(form, isReturned) => keepForm(opened.id, form, isReturned)}
                onResult={(result, { seen, done, list }) => {
                    if (list) setListTab(list);
                    // 떠 있는 주문칸은 결과를 스스로 보여준다. 거절됐으면 거기서 고친다.
                    if (seen && !(inSheet && done)) return;
                    if (seen) setPopup(null);
                    showToast(result);
                }}
                onShowOpen={showOpenOrders}
                onSetExits={setExits}
                levels={levels}
            />
        );
    /** 손절, 익절 칸. 걸어 둔 것이 있으면 그 위에 같이 놓는다. */
    const exitForm = (draft: ExitDraft) =>
        avgPrice == null || !symbol ? (
            <p role="alert" className="text-sm text-yellow-500">
                {/* 처음 산 종목은 보유를 다시 읽을 때까지 평단이 없다. */}
                {accounts.isFetching
                    ? '보유 수량을 확인하는 중…'
                    : '보유 수량을 확인하지 못했습니다.'}
            </p>
        ) : (
            <>
                <div className={`${CARD} mb-2 empty:hidden`}>
                    {/* 취소를 요청했는데 아직 확정되지 않은 주문도 여기 남는다. */}
                    <Waiting
                        brief
                        orders={live.filter((o) => o.side === 'sell' && o.conditionId != null)}
                        reservations={exits ?? []}
                        onLate={showToast}
                    />
                </div>
                <StopTargetForm
                    broker={account.broker}
                    symbol={symbol}
                    avgPrice={avgPrice}
                    blended={share?.blended}
                    price={price}
                    maxQuantity={holding!.manualQuantity}
                    exits={exits}
                    levels={levels}
                    quote={quote.data}
                    draft={draft}
                    onDraft={(next) => setPopup({ kind: 'exit', draft: next })}
                    onDone={(result, seen) => {
                        if (seen) setPopup(null);
                        showToast(result);
                    }}
                />
            </>
        );
    /** 보유를 다시 읽는 동안에는 칸이 없어 머리도 비어 있다. */
    const exitHead = avgPrice == null && <p className="font-semibold">{POPUP_NAMES.exit}</p>;
    const position = holding && (
        <MyPosition
            broker={account.broker}
            holding={holding}
            price={price}
            exits={exits}
            onExit={(draft) => setPopup({ kind: 'exit', draft })}
        />
    );
    const myOrders = (
        <div ref={listRef}>
            <MyOrders
                account={account}
                accounts={accounts.data}
                chosenTab={listTab}
                onTab={setListTab}
                onPick={openSymbol}
                onLate={showToast}
            />
        </div>
    );
    // 넓은 화면에는 주문칸이 늘 있어 주문 탭이 없다.
    const views = VIEWS.filter(([value]) => !(wide && value === 'order'));
    const shown: View = wide && view === 'order' ? 'chart' : view;
    /** 고른 종목: 머리와 탭, 그 탭의 내용. */
    const content = symbol && (
        <>
            {/* 내려 읽는 동안에도 무엇을 얼마에 보고 있는지 남고, 차트와 분석을 한 번에 오간다. */}
            <section
                ref={headRef}
                className="border-line bg-page sticky top-(--top) z-20 -mx-3 border-b px-3 pt-2"
            >
                <QuoteHeader
                    symbol={symbol}
                    quote={quote.data}
                    loading={quote.isLoading}
                    updatedAt={quote.dataUpdatedAt}
                    stale={stale}
                    warning={warning}
                />
                <div className="flex" role="tablist">
                    {views.map(([value, text]) => (
                        <button
                            key={value}
                            type="button"
                            role="tab"
                            aria-selected={shown === value}
                            onClick={() => openView(value)}
                            className={`min-h-11 flex-1 border-b-2 text-sm ${
                                shown === value
                                    ? 'border-neutral-100 font-medium text-neutral-100'
                                    : 'border-transparent text-neutral-500'
                            }`}
                        >
                            {text}
                        </button>
                    ))}
                </div>
            </section>
            {!wide && position}
            <div
                ref={viewRef}
                onPointerDownCapture={(e) => {
                    touched.current = (e.target as Element).closest('li');
                }}
                className="flex flex-col gap-3"
            >
                {shown === 'chart' && (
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
                {shown === 'order' && (
                    <section className={CARD}>{orderPanel(docked, false)}</section>
                )}
                {shown === 'analysis' && (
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
                {shown === 'news' && <SymbolNews symbol={symbol} />}
            </div>
        </>
    );

    return (
        // 창이 덮은 만큼(`--sheet`) 끝을 늘린다. 맨 아래의 분석도 창 위로 끌어올려 읽을 수 있다.
        <div className="mx-auto flex max-w-xl flex-col gap-3 pb-(--sheet) lg:max-w-7xl">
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

            {wide ? (
                <div className="grid grid-cols-[minmax(0,1fr)_26rem] items-start gap-4">
                    <div ref={topRef} className="flex min-w-0 flex-col gap-3">
                        {content}
                    </div>
                    {/* 차트와 분석을 내려 읽어도 주문칸과 걸어 둔 것은 옆에 그대로 있다. */}
                    <div className="scrollbar-hide sticky top-(--top) flex max-h-[calc(100dvh-var(--top))] flex-col gap-3 overflow-y-auto pt-2 pb-4">
                        {position}
                        {popup?.kind === 'exit' ? (
                            // 자르되(clip) 스크롤하는 칸으로 만들지 않는다. 그러면 거는 버튼이 화면 아래에 붙지 않는다.
                            <section
                                aria-label={POPUP_NAMES.exit}
                                className="border-line bg-card overflow-clip rounded-lg border"
                            >
                                <SheetFrame head={exitHead} onClose={() => setPopup(null)}>
                                    {exitForm(popup.draft)}
                                </SheetFrame>
                            </section>
                        ) : (
                            symbol && (
                                <section className={CARD}>{orderPanel(docked, false)}</section>
                            )
                        )}
                        {myOrders}
                    </div>
                </div>
            ) : (
                <>
                    {symbol && (
                        <div ref={topRef} className="flex flex-col gap-3">
                            {content}
                            {shown !== 'order' && (
                                // 차트나 뉴스를 보다가 엄지로 바로 주문 창을 연다. 모바일에서는 하단 메뉴 바로 위에 붙는다.
                                <div className="border-line bg-page sticky bottom-(--dock) z-10 -mx-3 flex gap-2 border-t px-3 py-2">
                                    {openOrder('sell')}
                                    {waiting > 0 && (
                                        <button
                                            type="button"
                                            onClick={showOpenOrders}
                                            className="bg-fill-strong min-h-12 shrink-0 rounded-lg px-4 text-sm text-neutral-100"
                                        >
                                            대기 {waiting}
                                        </button>
                                    )}
                                    {openOrder('buy')}
                                </div>
                            )}
                        </div>
                    )}
                    {myOrders}
                </>
            )}
            {symbol && popup && !wide && (
                <Sheet
                    key={popup.kind}
                    label={POPUP_NAMES[popup.kind]}
                    // 주문과 손절, 익절은 뒤의 차트와 분석을 보면서 적는다.
                    beside={popup.kind !== 'open'}
                    head={
                        popup.kind === 'open' ? (
                            <p className="font-semibold">{POPUP_NAMES.open}</p>
                        ) : (
                            popup.kind === 'exit' && exitHead
                        )
                    }
                    onClose={() => setPopup(null)}
                    onHeight={(height) => {
                        const before = covered.current;
                        covered.current = height;
                        if (height > before) reveal(before);
                    }}
                >
                    {popup.kind !== 'open' && warning}
                    {popup.kind === 'order' ? (
                        orderPanel(popup, true)
                    ) : popup.kind === 'open' ? (
                        <div className={CARD}>
                            <OpenOrders
                                accounts={accounts.data}
                                onPick={openSymbol}
                                onLate={showToast}
                            />
                        </div>
                    ) : (
                        exitForm(popup.draft)
                    )}
                </Sheet>
            )}
            {toasts.length > 0 && (
                <div className="fixed inset-x-3 top-[calc(0.5rem+env(safe-area-inset-top))] z-50 mx-auto flex max-w-md flex-col gap-2">
                    {toasts.map(({ id, message }) => (
                        <Toast
                            key={id}
                            message={message}
                            onClose={() => setToasts((now) => now.filter((t) => t.id !== id))}
                            onShowOpen={showOpenOrders}
                            onSetExits={
                                message.bought?.symbol === symbol &&
                                message.bought.broker === broker
                                    ? setExits
                                    : undefined
                            }
                        />
                    ))}
                </div>
            )}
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

/** 끌어올린 줄이 창이나 종목 머리에 바싹 붙지 않게 두는 틈. */
const SPOT_GAP_PX = 8;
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

/** 머리의 가격이 정규장의 것이 아닌가: 정규장 밖의 장이 열려 있거나, 모두 닫혀 있고 마지막 애프터장의 체결이 있다. */
const isOutside = (quote: Quote | undefined) =>
    quote?.extended != null || !['regular', 'closed'].includes(sessionOf(quote));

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
    // 한산한 종목의 시간외 가격은 몇 시간 전 체결일 수 있다. 닫혀 있으면 마지막 애프터장의 것이라 언제인지 시각으로 적는다.
    const tradedAt =
        outside?.at == null
            ? null
            : session === 'closed'
              ? `${SESSION_NAMES.after} ${clockText(outside.at)}`
              : agoText(updatedAt - outside.at);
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
                                    : quote.tradesAt
                                      ? `, ${clockText(quote.tradesAt)} 데이장 개장`
                                      : quote.opensAt && `, ${clockText(quote.opensAt)} 개장`}
                            </span>
                            {tradedAt && <span>{tradedAt}</span>}
                            {isOutside(quote) && !outside && (
                                <span className={quote.extendedFailed ? 'text-yellow-500' : ''}>
                                    {quote.extendedFailed
                                        ? '시세를 읽지 못했습니다'
                                        : '아직 체결 없음'}
                                </span>
                            )}
                            {isOutside(quote) && quote.changePct != null && (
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
    const facts = [
        // 머리의 가격이 정규장의 것이 아니면, 여기의 값은 끝난 장의 것이다. 지금 장의 고가로 읽으면 안 된다.
        ...(isOutside(quote) ? fact('정규장', quote?.price) : []),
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
