import { useEffect, useMemo, useRef, useState } from 'react';
import { useIsMutating, useMutation, useQueryClient } from '@tanstack/react-query';
import {
    api,
    brokerLabel,
    type Account,
    type AccountHolding,
    type ChartData,
    type ConditionalOrder,
    type ManualOrder,
    type Quote,
    type TriggerBasis,
} from '@/lib/api';
import { OrderBook } from '@/components/OrderBook';
import {
    FIELD_CARD,
    PercentField,
    PriceChips,
    PriceField,
    QuantityField,
    TradeHead,
} from '@/components/PriceField';
import { Choices } from '@/components/Stepper';
import type { ToastMessage } from '@/components/Toast';
import { once } from '@/lib/once';
import { isClosing, planOrder, planSpecial, type Special } from '@/lib/order-plan';
import { sendingKey } from '@/lib/query-client';
import { putOrder, putReservation, refreshMine, TRADING } from '@/lib/refresh';
import { useConfirm } from '@/lib/useConfirm';
import {
    canSplitFrom,
    decimalInput,
    describeCondition,
    describeReservation,
    errorText,
    exitHints,
    FIRST_SPLITS,
    firstPercent,
    integerInput,
    isNoAnswer,
    isPast,
    isUnknown,
    MAX_SPLITS,
    monthText,
    myAvgPrice,
    orderStatus,
    pricePresets,
    priceRole,
    priceText,
    readBy,
    readPicked,
    readPrice,
    readReservation,
    roleTone,
    readSplits,
    reasonText,
    reservedTexts,
    restsAtBroker,
    routeText,
    sessionOf,
    shortDateTime,
    sideLabel,
    signed,
    signedPct,
    signedUsd,
    splitEnd,
    splitRows,
    splitStart,
    toDailyPct,
    tone,
    usd,
    type DailyPct,
    type OrderStart,
    type PriceReading,
    type PriceSource,
    type Side,
    type SplitRow,
} from '@/lib/trade';

type Kind = 'market' | 'limit';
const KINDS = [
    ['market', '시장가'],
    ['limit', '지정가'],
] as const;
const SPLIT_COUNTS = Array.from({ length: MAX_SPLITS - 1 }, (_, i) => i + 2);

/** 주문칸에 적은 것 전부. 창을 닫거나 탭을 옮겨 칸이 사라져도 이어 적게 부모가 들고 있는다. */
export interface OrderForm {
    side: Side;
    kind: Kind | null;
    /** 가격 하나로 정할 수 없는 방식. null이면 시장가나 지정가다. */
    special: Special | null;
    /** 적은 가격. 나눠 걸면 첫 가격이다. */
    atText: string | null;
    /** 가격칸에 저절로 채운 현재가. 직접 적은 가격과 가른다. */
    autoText: string | null;
    /** 적은 가격을 무엇으로 읽었는가. 적은 그때 정하고, 시세가 움직였다고 바꾸지 않는다. */
    reads: PriceReading | null;
    /** 그 가격을 어떻게 정했는가. 방향을 바꾸거나 시세를 늦게 받으면 이것으로 다시 읽는다. */
    source: PriceSource;
    quantityText: string;
    /** 나눠 거는 중에 적은 수량이다. 횟수보다 적어도 올려 보여주지 않는다. */
    isOwnShort: boolean;
    /** 종가나 시가에서 몇 %. 아직 정하지 않았으면 null이고, 그 일의 첫 배지다. */
    pct: DailyPct | null;
    /**
     * 고른 유효 기간. 방식마다 따로고, 방향을 바꾸거나 주문이 나가면 잊는다: 앞에서 고른 "오늘만"이 다음 손절에 옮아 가면 오늘 밤에 손절이
     * 사라진다.
     */
    days: Partial<Record<PriceReading | Special, number>>;
    splits: number;
    /** 나눠 걸기의 마지막 가격. 정하지 않았으면 null이고, 첫 가격과 횟수를 따라간다. */
    splitEndText: string | null;
    /** 첫 가격을 정한 그때의 현재가. 마지막 가격을 이것으로 센다. */
    splitBase: number | null;
    edited: SplitRow[] | null;
    /** 마지막으로 넣은, 차트나 분석에서 고른 가격. */
    start: OrderStart | null;
}

type NewOrder = Omit<Parameters<typeof api.placeOrder>[0], 'requestId'>;
type NewReservation = Omit<Parameters<typeof api.createCondition>[0], 'requestId'>;
/**
 * 누른 순간의 주문. 답을 기다리는 동안에도 시세가 오고 칸이 바뀌므로, 보내는 것도 결과의 문장도 화면이 아니라 이것에서 나온다.
 */
interface Pressed {
    /** 적은 것. 거절되면 되돌려 준다. */
    form: OrderForm;
    summary: string;
    order?: NewOrder;
    /** 예약. 나눠 걸면 회차마다 하나다. */
    parts?: NewReservation[];
    /**
     * 사람이 적은 것. 같은 것을 다시 누르면 같은 요청이다(`once`). 보내는 것으로 가르면 안 된다: 답을 잃은 사이 장이 열려 예약이던 것이
     * 주문이 되면, 두 번 산다.
     */
    asked?: object;
    rows: SplitRow[] | null;
}

/**
 * 예약에서 사람이 적은 것만. 답을 잃은 사이 바뀌는 것은 뺀다: 장이 열리면 다음 장이 되는 `expects`, 시세가 회차를 모두 지나치면 뒤집히는
 * 회차의 방향. 넣으면 다시 누른 것이 다른 요청이 되어 두 번 산다.
 */
const writtenOf = ({ expects: _, ...content }: NewReservation) =>
    content.triggerPrice ? { ...content, condition: 'by-price' } : content;

/** 결과를 부모에게 넘길 때 같이 주는 것. */
export interface ResultInfo {
    /** 주문칸이 아직 떠 있어 결과를 스스로 보여준다. 답이 오기 전에 창을 닫았거나 다른 화면으로 옮겼으면 false다. */
    seen: boolean;
    /** 할 일이 끝났다. 창이면 닫아도 된다. */
    done: boolean;
    /** 주문이나 예약이 적힌 목록. */
    list?: 'open' | 'history';
}

/**
 * 호가창과 주문칸. 호가를 누르면 그 가격의 지정가 주문이 되고, 같은 버튼을 두 번 눌러 낸다. `book`이 아니면 호가창 없이 낮게
 * 놓는다: 차트나 분석을 보면서 내는 창이다.
 *
 * 주문 내용이 바뀌면 확인 단계를 푼다 — 확인한 것과 다른 주문이 나가면 안 된다. 종목이나 고른 가격이 바뀌면 부모가 `key`로 새로 만든다.
 */
export function OrderPanel({
    account,
    symbol,
    holding,
    pendingSell,
    reservedSell = 0,
    reservedCash = 0,
    quote,
    firstSide = 'buy',
    book = true,
    onResult,
    onShowOpen,
    onSetExits,
    levels = [],
    start = null,
    saved,
    onForm,
}: {
    account: Account;
    symbol: string;
    holding: AccountHolding | undefined;
    /** 대기 중인 매도 주문이 묶고 있는 수량. */
    pendingSell: number;
    /** 걸어 둔 매도 예약의 수량 합. */
    reservedSell?: number;
    /** 이 계좌에서 증권사에 걸어 둔 매수 예약이 묶고 있는 현금. 직접 내는 매수는 이것까지 쓴다(서버가 예약을 거두고 낸다). */
    reservedCash?: number;
    quote: Quote | undefined;
    /** 처음에 고른 쪽. 고른 가격(`start`)이 바뀌면 그 가격의 방향이다. */
    firstSide?: Side;
    /** 호가창을 같이 놓는다. */
    book?: boolean;
    /** 답이 왔다. 거절이거나, 답을 받지 못한 것일 수도 있다. */
    onResult: (result: Notice, info: ResultInfo) => void;
    /** 대기 목록으로 간다. */
    onShowOpen?: () => void;
    /** 방금 산 주식의 손절, 익절을 거는 창을 연다. */
    onSetExits?: () => void;
    /** 분석이 낸 가격. 누르면 주문 가격이 된다. */
    levels?: ChartData['levels'];
    /** 차트나 분석에서 가격을 골라 들어왔으면 그 가격으로 시작한다. */
    start?: OrderStart | null;
    /** 앞에서 적다가 사라진 칸의 것. 처음 그릴 때 한 번 읽는다. */
    saved?: () => Partial<OrderForm>;
    /**
     * 적은 것이 바뀌었다. 부모가 들고 있다가 다시 그릴 때 `saved`로 준다. 보낸 주문은 남기지 않는다(null): 다시 연 창은 새 주문이라,
     * 그대로 채워 두면 두 번 산다. 거절됐으면 되돌린다(`isReturned`): 그사이 새로 적은 것이 있으면 그것이 먼저다.
     */
    onForm?: (form: OrderForm | null, isReturned?: boolean) => void;
}) {
    const queryClient = useQueryClient();
    const [first] = useState<Partial<OrderForm>>(saved ?? {});
    const [side, setSide] = useState(first.side ?? firstSide);
    const [chosenKind, setKind] = useState<Kind | null>(first.kind ?? (start ? 'limit' : null));
    // 시장가는 정규장에서만 바로 나간다. 처음 받은 시세로 지금 낼 수 있는 쪽을 골라 두고, 그 뒤로는 저절로 바꾸지 않는다 —
    // 가격을 적는 사이 장이 열려 지정가가 시장가로 바뀌면, 같은 버튼이 다른 주문을 낸다.
    const kind: Kind = chosenKind ?? 'market';
    useEffect(() => {
        if (chosenKind === null && quote) setKind(quote.marketOpen ? 'market' : 'limit');
    }, [chosenKind, quote]);
    const [special, setSpecial] = useState(first.special ?? null);
    const splitting = special === 'split';
    /** 종가나 시가에서 재는 중이면 그 기준. */
    const dailyBasis = special === 'open' || special === 'prev_close' ? special : null;
    const [atText, setAtText] = useState(
        () => first.atText ?? (start ? priceText(start.price) : null),
    );
    const [autoText, setAutoText] = useState(first.autoText ?? null);
    // 아직 읽지 않은 채(null)로 되살린 가격을 처음 고른 가격의 것으로 읽지 않는다.
    const [reads, setReads] = useState(
        first.reads === undefined ? (start?.reads ?? null) : first.reads,
    );
    const [source, setSource] = useState<PriceSource>(first.source ?? (start ? 'picked' : 'typed'));
    /** 적은 가격을 무엇으로 읽을지 정한다. */
    const setReading = (next: PriceReading | null, by: PriceSource) => {
        setReads(next);
        setSource(by);
    };
    const [quantityText, setQuantityText] = useState(first.quantityText ?? '1');
    const [isOwnShort, setOwnShort] = useState(first.isOwnShort ?? false);
    const [pct, setPct] = useState(first.pct ?? null);
    const [days, setDays] = useState(first.days ?? {});
    const [splits, setSplits] = useState(first.splits ?? FIRST_SPLITS);
    const [splitEndText, setSplitEndText] = useState(first.splitEndText ?? null);
    const [splitBase, setSplitBase] = useState(first.splitBase ?? null);
    // 회차를 직접 고친 것. 첫 가격, 마지막 가격, 횟수, 수량을 바꾸면 다시 고르게 나눈다.
    const [edited, setEdited] = useState(first.edited ?? null);
    const [applied, setApplied] = useState(first.start === undefined ? start : first.start);
    const [notice, setNotice] = useState<Notice | null>(null);

    const form = useMemo<OrderForm>(
        () => ({
            side,
            kind: chosenKind,
            special,
            atText,
            autoText,
            reads,
            source,
            quantityText,
            isOwnShort,
            pct,
            days,
            splits,
            splitEndText,
            splitBase,
            edited,
            start: applied,
        }),
        [
            side,
            chosenKind,
            special,
            atText,
            autoText,
            reads,
            source,
            quantityText,
            isOwnShort,
            pct,
            days,
            splits,
            splitEndText,
            splitBase,
            edited,
            applied,
        ],
    );
    const report = useRef(onForm);
    useEffect(() => {
        report.current = onForm;
    });
    /** 사람이 적은 것인가. 열기만 한 칸이나, 주문을 보낸 뒤 저절로 비워진 칸이 적던 것을 덮으면 안 된다. */
    const isWritten = useRef(first.start !== undefined);
    useEffect(() => {
        if (isWritten.current) report.current?.(form);
    }, [form]);

    const splitRef = useRef<HTMLElement>(null);
    const footRef = useRef<HTMLDivElement>(null);
    const wasSplitting = useRef(splitting);
    // 회차는 누른 곳 아래, 붙어 있는 주문 버튼 뒤에 생긴다. 보이는 데까지 넘긴다.
    useEffect(() => {
        const isNew = splitting && !wasSplitting.current;
        wasSplitting.current = splitting;
        const rows = splitRef.current;
        if (!isNew || !rows) return;
        rows.style.scrollMarginBottom = `calc(var(--dock) + ${footRef.current!.offsetHeight + 8}px)`;
        const isStill = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
        rows.scrollIntoView?.({ block: 'nearest', behavior: isStill ? 'auto' : 'smooth' });
    }, [splitting]);

    // 다른 계좌의 현금과 보유로 정한 수량이다. 그대로 두면 "최대"로 고른 수량이 새 계좌의 주문이 된다.
    const typedFor = useRef(account.broker);
    useEffect(() => {
        if (typedFor.current === account.broker) return;
        typedFor.current = account.broker;
        setQuantityText('1');
        setOwnShort(false);
        setEdited(null);
    }, [account.broker]);

    /** 지금 거래되는 가격: 정규장 밖이면 그 장의 가격, 아니면 정규장 가격. */
    const price = quote?.extended?.price ?? quote?.price ?? null;
    const avgPrice = myAvgPrice(holding);
    // 가격칸은 처음 한 번만 현재가로 채운다 — 시세를 따라 움직이면 누르는 순간의 가격이 본 가격과 다르다. 나눠 걸면 첫 가격이라, 현재가가
    // 아니라 거기서 떨어진 가격이다. 종가에서 재는 동안에는 안 보이는 칸이라, 다시 보일 때 그때의 가격으로 채운다.
    useEffect(() => {
        if (kind !== 'limit' || dailyBasis || atText !== null || price == null) return;
        const text = priceText(splitting ? splitStart(side, reads, price) : price);
        setAutoText(text);
        setAtText(text);
        setSplitBase(price);
        setReading(splitting ? null : 'limit', 'typed');
    }, [kind, dailyBasis, atText, price, splitting, side, reads]);
    // 시세를 모르는 채로 나누기 시작했으면 처음 받은 시세로 센다.
    useEffect(() => {
        if (splitting && splitBase == null && price != null) setSplitBase(price);
    }, [splitting, splitBase, price]);
    /** 읽은 것이 화면에 보이는가. 안 보이는 동안(시장가, 나눠 걸기) 읽어 두면, 그사이 시세가 움직여 고른 뜻과 달라진다. */
    const isReadShown = kind === 'limit' && special === null;
    // 시세를 모르거나 안 보이는 채로 정한 가격은 시세를 받고 보일 때 읽는다.
    useEffect(() => {
        if (isReadShown && reads === null) setReads(readBy(source, side, Number(atText), price));
    }, [isReadShown, reads, source, side, atText, price]);

    // 떠 있는 채로 뒤의 차트나 분석에서 다른 가격을 골랐다. 나눠 거는 중이면 첫 가격만 바꾼다. 방향이 다르면 새 주문이다: 고른 것은 "이
    // 가격에 매수"인데 매도 칸에 가격만 넣으면 반대로 나간다.
    useEffect(() => {
        if (!start || applied === start) return;
        isWritten.current = true;
        setApplied(start);
        setKind('limit');
        setAtText(priceText(start.price));
        setAutoText(null);
        setSplitBase(price);
        setEdited(null);
        const isFirst = splitting && side === firstSide;
        setReading(isFirst ? null : start.reads, 'picked');
        if (isFirst) return;
        setSpecial(null);
        if (side === firstSide) return;
        setSide(firstSide);
        setDays({});
    }, [start, applied, side, firstSide, splitting, price]);

    const label = sideLabel(side);
    const at = Number(atText) || 0;
    const endText = splitEndText ?? splitEnd(side, at, splitBase, splits);
    /**
     * 나누려면 회차마다 한 주는 있어야 한다. 올려서 보여주기만 하고 적은 수량은 그대로 둔다: 한 번에 내기로 돌아왔을 때 1주가 3주로 바뀌어
     * 있으면 안 된다.
     */
    const shownQuantity =
        splitting && !isOwnShort && Number(quantityText) < splits ? String(splits) : quantityText;
    const typedQuantity = Number(shownQuantity) || 0;
    const rows = splitting
        ? (edited ?? splitRows(typedQuantity, at, Number(endText), splits))
        : null;
    // 나눠 걸면 회차의 합이 보내는 수량이다. 수량 칸을 따로 믿으면 확인한 것보다 많이 나갈 수 있다.
    const quantity = rows ? sharesOf(rows) : typedQuantity;
    const split = rows && readSplits(rows, price);
    const tranches = split && split.problem == null ? split.tranches : null;
    const editRow = (index: number, change: Partial<SplitRow>) => {
        const next = rows!.map((r, i) => (i === index ? { ...r, ...change } : r));
        setEdited(next);
        setQuantityText(String(sharesOf(next)));
        setOwnShort(true);
    };
    // 팔려고 거는 예약은 남아 있어야 하는 것(손절, 나눠 파는 익절)이라 30일로 시작한다. 지정가 하나는 당일 주문이다.
    // 시세를 모르는 채로 적은 가격은 아직 읽지 못했다. 지금 내면 적은 그대로 나가는 지정가다.
    const readAs = reads ?? 'limit';
    const daysOf = special ?? readAs;
    const chosenDays = days[daysOf] ?? (side === 'sell' && daysOf !== 'limit' ? 30 : 1);
    const plan = special
        ? null
        : planOrder({
              broker: account.broker,
              side,
              kind,
              at,
              reads: readAs,
              days: chosenDays,
              quote,
              price,
          });
    const isReserved = plan == null || plan.reservation != null;
    const isStop = plan != null && kind === 'limit' && readAs === 'stop';
    /** 직접 내는 주문인가. 지금 나가는 지정가는 30일이어도 그렇다: 기간만 다르고, 지금 가진 것으로만 낸다. */
    const isDirect = plan != null && (!isReserved || plan.isNow);

    // 팔 수 있는 수량은 봇 몫과 대기 중인 매도를 뺀 것이다. 걸어 두는 예약은 나갈 때 서버가 다시 보므로 대기 매도를 빼지 않는다.
    const buyPrice = plan && kind === 'limit' && at > 0 ? at : price;
    // 예약끼리는 서로의 현금을 쓰지 못한다. 먼저 값에 닿은 것이 쓴다.
    const cash = account.cash == null ? null : account.cash + (isDirect ? reservedCash : 0);
    // 보유를 못 읽었으면 0주가 아니라 모르는 것이다. 막지 않고, 낼 때 서버가 다시 확인한다.
    const holdingsUnknown = side === 'sell' && account.holdings == null;
    const max =
        side === 'sell'
            ? holdingsUnknown
                ? null
                : Math.max(0, (holding?.manualQuantity ?? 0) - (isDirect ? pendingSell : 0))
            : buyPrice && cash != null
              ? Math.floor(cash / buyPrice)
              : null;
    /** 최대 수량에서 뺀 것. 걸어 두는 예약이면 대기 중인 매도는 빼지 않았다. */
    const subtracted = [
        holding?.botQuantity && `봇 ${holding.botQuantity}주`,
        isDirect && pendingSell > 0 && `대기 중인 매도 ${pendingSell}주`,
    ]
        .filter(Boolean)
        .join(', ');
    // 걸어 두는 매수는 현금으로 막지 않는다. 나갈 때의 가격과 현금은 지금 알 수 없다.
    const overMax = max != null && quantity > max && (isDirect || side === 'sell');

    const dailyPct = pct ?? toDailyPct(firstPercent(side, reads));
    const dailyCondition = dailyPct.isUp ? 'price_gte' : 'price_lte';
    const reading =
        special && !splitting
            ? readReservation({ when: special, pct: signedPct(dailyPct), price, quote })
            : null;
    const reservation = plan ? plan.reservation : (reading?.reservation ?? null);
    /** 무엇이 어떻게 되는가: 가격 아래 한 줄과 내는 버튼. */
    const doing = special
        ? planSpecial({
              broker: account.broker,
              side,
              special,
              // 회차의 가격이 빠졌거나 현재가 양쪽에 걸쳤으면 방향을 아직 모른다.
              condition: !splitting
                  ? dailyCondition
                  : split!.problem == null
                    ? split!.condition
                    : null,
              days: chosenDays,
              quote,
          })
        : plan!;
    const quantityProblem =
        quantity < 1
            ? '수량을 입력하세요'
            : !overMax
              ? null
              : side === 'buy'
                ? max > 0
                    ? `${max}주까지 살 수 있습니다`
                    : `현금 ${usd(cash!)}로는 1주를 살 수 없습니다`
                : max! > 0
                  ? `${max}주까지 팔 수 있습니다`
                  : pendingSell > 0
                    ? '대기 중인 매도 주문이 있어 더 팔 수 없습니다'
                    : (holding?.botQuantity ?? 0) > 0
                      ? '모두 봇의 주식입니다. 포지션 화면에서 청산할 수 있습니다'
                      : '이 계좌에 팔 주식이 없습니다';
    const problem =
        doing.problem ??
        (!plan && price == null ? '시세를 읽지 못해 예약할 수 없습니다' : null) ??
        reading?.problem ??
        quantityProblem ??
        split?.problem ??
        null;

    const amountPrice = !plan ? (reading?.at ?? null) : kind === 'limit' ? at : price;
    const amount = tranches
        ? tranches.reduce((sum, t) => sum + t.price * t.quantity, 0)
        : amountPrice
          ? amountPrice * quantity
          : null;
    const cost = side === 'sell' && avgPrice != null ? avgPrice * quantity : 0;
    /** 이 가격(나눠 걸면 평균)에 사면 어디서 팔지: 분석이 낸 가격을 가까운 것부터 둘씩. */
    const buyAt = side !== 'buy' ? null : tranches ? amount! / quantity : amountPrice || price;
    const exits = exitHints(levels, buyAt, book ? 2 : 1);
    const overCash = amount != null && account.cash != null && amount > account.cash;
    /** 때가 정하는 예약인가. 가격도 기간도 없다. */
    const isTimed = reservation?.condition === 'at_open' || reservation?.condition === 'at_close';
    /** 따로 고른 방식의 예약. 나눠 걸면 방향은 회차가 정한다. */
    const planned =
        plan || isTimed
            ? null
            : tranches
              ? { side, condition: split!.condition }
              : reservation && { side, ...reservation };
    const resting = planned != null && restsAtBroker(planned);
    const validDays = plan?.validDays ?? chosenDays;
    /** 언제까지 유효한 주문인가. "당일"이 언제인지는 밤에 보면 알 수 없어 시각으로 적는다. 시각 예약이 언제 나가는지는 위에 있다. */
    const lasts = isTimed
        ? null
        : !isReserved
          ? kind === 'limit' && '당일 유효'
          : validDays > 1
            ? monthText(quote)
            : quote?.closesAt && (isStop || (planned && !resting))
              ? `${shortDateTime(quote.closesAt)}까지`
              : '당일 유효';
    const cashNote =
        side !== 'buy' || !overCash || overMax
            ? null
            : isDirect
              ? '매수 예약이 묶은 현금까지 쓰고, 그 예약은 남은 현금으로 다시 겁니다.'
              : `지금 현금(${usd(account.cash!)})보다 많습니다.`;
    /** 가격이나 수량을 누르는 동안 버튼 위의 말이 두 줄까지 늘 수 있는가. 그러면 그 자리를 미리 비운다. */
    const isWordy = plan
        ? kind === 'limit' || (side === 'buy' && account.cash != null && reservedCash > 0)
        : !isTimed;
    /** 어디에 있게 되는지 여기서 말할 것. 증권사에 걸리는 것은 적은 가격 아래에 있다. */
    const route = isStop
        ? plan.reservation && { side, ...plan.reservation }
        : resting
          ? null
          : planned;
    /** 버튼 위의 아랫줄: 언제까지, 어디에, 현금 사정. */
    const notes = [
        [lasts, route && routeText(account.broker, route, quote)].filter(Boolean).join(', '),
        cashNote,
    ]
        .filter(Boolean)
        .join('. ');
    const what = `${symbol} ${quantity}주`;
    const inParts = tranches && tranches.length > 1 ? `${tranches.length}번에 나눠 ` : '';
    /** 예약의 조건을 목록과 같은 모양으로. */
    const reserved = reservation && {
        side,
        condition: reservation.condition,
        triggerPrice: reservation.triggerPrice?.toString() ?? null,
        triggerBasis: reservation.triggerBasis ?? null,
        triggerPct: reservation.triggerPct?.toString() ?? null,
    };
    const summary = tranches
        ? // 지정가인지 시장가인지까지 적는다. 확인하는 사이 가격이 회차를 모두 지나치면 손절로 건 것이 익절이 된다.
          `${resting ? '' : `가격이 ${split!.condition === 'price_gte' ? '오르면' : '내리면'} `}${what} ${inParts}${resting ? '지정가' : '시장가'} ${label}, 평균 ${usd(amount! / quantity)}`
        : isStop
          ? `${what} ${usd(at)} ${plan.name}`
          : plan && kind === 'limit'
            ? `${what} ${usd(at)} 지정가 ${label}`
            : !reserved
              ? plan
                  ? `${what} 시장가 ${label}`
                  : ''
              : resting
                ? `${what} ${describeReservation(reserved)} ${label}`
                : `${describeCondition(reserved)} ${what} 시장가 ${label}`;

    /** 끝난 주문의 안내는 다음 주문을 고르기 시작하면 지운다. 시간으로 지우면 누르려던 것이 그 순간 움직인다. */
    const startWriting = () => {
        isWritten.current = true;
        if (notice?.ok) setNotice(null);
    };

    const mounted = useRef(true);
    useEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
        };
    }, []);
    const tell = (result: Notice, info: Partial<ResultInfo> = {}) => {
        setNotice(result);
        onResult(result, { seen: mounted.current, done: false, ...info });
    };
    /** 다 팔면 서버가 걸어 둔 손절, 익절도 취소한다. 정규장의 예약은 바로 주문돼 현금을 묶거나 체결된다. */
    const refresh = () => void refreshMine(queryClient, TRADING);
    const mutationKey = sendingKey(account.broker, symbol);
    const onMutate = () => {
        setNotice(null);
        isWritten.current = false;
        report.current?.(null);
    };
    /** 나가지 않은 것이 확실하면 적은 것을 되돌린다. 모르면 두지 않는다. */
    const giveBack = (form: OrderForm) => {
        isWritten.current = true;
        report.current?.(form, true);
    };
    const onError = (err: Error, sent: Pressed) => {
        // 그사이 장이 열리거나 닫혀 거절됐을 수 있다.
        void queryClient.invalidateQueries({ queryKey: ['quote'] });
        if (!isUnknown(err)) {
            giveBack(sent.form);
            return tell({ ok: false, text: errorText(err) });
        }
        tell({
            ok: false,
            open: true,
            text: !isNoAnswer(err)
                ? errorText(err)
                : sent.order
                  ? '답을 받지 못했습니다. 주문이 나갔을 수 있으니 대기와 내역을 확인하세요. 같은 주문은 다시 눌러도 한 번만 나갑니다.'
                  : '답을 받지 못했습니다. 예약이 걸렸을 수 있으니 대기 목록을 확인하세요. 같은 예약은 다시 눌러도 한 번만 걸립니다.',
        });
    };

    const place = useMutation({
        mutationKey,
        mutationFn: ({ order, asked }: Pressed) =>
            once(asked!, (requestId) => api.placeOrder({ ...order!, requestId })),
        onMutate,
        onSuccess: ({ order, duplicate }, sent) => {
            putOrder(queryClient, order);
            const result = describeResult(order);
            if (duplicate) {
                // 답을 못 받은 앞의 주문이다. 이번에 새로 나간 것처럼 말하면 한 번 더 산 줄 안다.
                return tell({
                    ...result,
                    text: result.ok
                        ? `앞에서 이미 나간 주문입니다. ${result.text}`
                        : `앞에서 낸 ${result.text}`,
                });
            }
            if (result.ok) {
                setQuantityText('1');
                setEdited(null);
                setDays({});
                // 지금 내겠다고 고른 것은 나간 주문의 것이다. 남으면 이어서 손절을 걸려고 내린 가격이 바로 파는 주문이 된다.
                setSource('picked');
            } else {
                // 거절됐으면 고쳐서 다시 낸다. 적은 것을 지우지 않는다.
                giveBack(sent.form);
            }
            tell(result, {
                done: result.ok,
                list: order.resolvedAt == null && order.status !== 'filled' ? 'open' : 'history',
            });
        },
        onError,
        onSettled: refresh,
    });

    const reserve = useMutation({
        mutationKey,
        mutationFn: async ({ parts, asked }: Pressed) => {
            // 회차마다 예약 하나. 서로 묶지 않는다(각자 가격에 닿을 때 나간다).
            const created: ConditionalOrder[] = [];
            /** 답을 못 받은 앞의 요청이 이미 건 것. */
            const earlier: ConditionalOrder[] = [];
            for (const content of parts!) {
                try {
                    const { order, duplicate } = await once(
                        asked ?? writtenOf(content),
                        (requestId) => api.createCondition({ ...content, requestId }),
                    );
                    created.push(order);
                    putReservation(queryClient, order);
                    if (duplicate) earlier.push(order);
                } catch (err) {
                    if (created.length === 0) throw err;
                    return { created, failure: err, earlier };
                }
            }
            return { created, failure: null, earlier };
        },
        onMutate,
        onSuccess: ({ created, failure, earlier }, sent) => {
            const told = reservedTexts(
                created,
                sent.parts!.map((content) => content.quantity),
            );
            const isWaiting = created.some((o) => o.status === 'active');
            if (failure) {
                // 걸린 회차는 지우고 남은 것만 둔다. 그대로 두면 다시 누를 때 두 번 걸린다. 나누는 기준도 남은 것에 맞춘다: 앞의 첫 가격으로
                // 두면, 횟수나 수량을 바꾸는 순간 이미 건 회차가 다시 생긴다.
                const left = sent.rows!.slice(created.length);
                const rest = {
                    atText: left[0]!.price,
                    autoText: null,
                    splits: Math.max(2, left.length),
                    splitEndText: left.length > 1 ? left.at(-1)!.price : null,
                    splitBase: price,
                    edited: left,
                    quantityText: String(sharesOf(left)),
                    isOwnShort: true,
                };
                setAtText(rest.atText);
                setAutoText(rest.autoText);
                setSplits(rest.splits);
                setSplitEndText(rest.splitEndText);
                setSplitBase(rest.splitBase);
                setEdited(rest.edited);
                setQuantityText(rest.quantityText);
                setOwnShort(rest.isOwnShort);
                if (!isUnknown(failure)) giveBack({ ...sent.form, ...rest });
                const others = isUnknown(failure)
                    ? '그다음 것은 답을 받지 못해 걸렸을 수 있으니 대기 목록을 확인하세요.'
                    : `나머지는 실패했습니다: ${errorText(failure)}`;
                return tell(
                    {
                        ok: false,
                        open: true,
                        text: `${sent.parts!.length}건 중 ${created.length}건만 예약했습니다. ${told} ${others}`,
                    },
                    { list: 'open' },
                );
            }
            // 앞에서 건 것은 그때의 가격과 조건으로 걸려 있다. 지금 화면의 말로 적으면 안 된다.
            const [first] = earlier;
            const said =
                first && created.length === 1
                    ? `앞에서 이미 건 예약입니다. ${symbol} ${first.quantity}주 ${describeReservation(first)}.`
                    : `예약했습니다. ${sent.summary}.${first ? ` ${earlier.length}건은 앞에서 이미 건 것입니다(${earlier.map(describeReservation).join(', ')}).` : ''}`;
            // 다음 주문은 처음부터다. 가격칸은 지금 가격으로 다시 채워진다.
            setSpecial(null);
            setAtText(null);
            setReading(null, 'typed');
            setPct(null);
            setSplits(FIRST_SPLITS);
            setSplitEndText(null);
            setEdited(null);
            setDays({});
            setQuantityText('1');
            tell(
                {
                    ok: true,
                    open: isWaiting,
                    ...(!isWaiting &&
                        sent.form.side === 'buy' && { bought: { broker: account.broker, symbol } }),
                    text: `${said} ${told}`.trim(),
                },
                { done: true, list: isWaiting ? 'open' : 'history' },
            );
        },
        onError,
        onSettled: refresh,
    });
    /** 보내는 중인가. 답을 기다리는 사이 장이 열려 예약이 주문이 돼도, 앞의 것이 끝나기 전에는 내지 않는다. */
    const isSending = place.isPending || reserve.isPending;
    /** 창을 닫았다 열어도, 앞에서 낸 주문의 답을 아직 기다리는 중이면 그렇다고 말한다. */
    const isWaitingForAnother = useIsMutating({ mutationKey }) > (isSending ? 1 : 0);
    const base = { broker: account.broker, symbol, side };
    /** 시각 예약이면 화면이 적은 그 장의 개장이나 마감. 누르는 사이 장이 열리면 "장 시작"은 하루 뒤라, 서버가 견준다. */
    const expects = { at_open: quote?.opensAt, at_close: quote?.closesAt }[
        reservation?.condition as string
    ];
    /** 지금 누르면 나가는 것. */
    const request: Pick<Pressed, 'order' | 'parts' | 'asked'> = {
        ...(!isReserved
            ? { order: { ...base, quantity, ...(kind === 'limit' && { limitPrice: at }) } }
            : tranches
              ? {
                    parts: tranches.map((t) => ({
                        ...base,
                        validDays,
                        // 방향은 고친 회차에서 읽는다. 첫 가격 칸은 고치기 전의 것일 수 있다.
                        condition: split!.condition,
                        quantity: t.quantity,
                        triggerPrice: t.price,
                    })),
                }
              : reservation && {
                    parts: [
                        {
                            ...base,
                            ...(isTimed ? { expects } : { validDays }),
                            ...(isDirect && { direct: true }),
                            quantity,
                            ...reservation,
                        },
                    ],
                }),
        ...(plan && {
            asked: {
                ...base,
                quantity,
                kind,
                ...(kind === 'limit' && { at, readAs, chosenDays }),
            },
        }),
    };
    const { armed, press } = useConfirm(
        () => (isReserved ? reserve : place).mutate({ form, summary, rows, ...request }),
        // 확인하는 사이 나가는 것이 달라지면 다시 확인받는다: 시세가 적은 가격을 지나쳤다, 장이 열려 예약이던 것이 지금 나간다.
        JSON.stringify([request, summary, doing.action, doing.name, doing.text, problem]),
    );

    const putPrice = (text: string, next: PriceReading | null, by: PriceSource) => {
        setAtText(text);
        setAutoText(null);
        setSplitBase(price);
        setEdited(null);
        setReading(splitting ? null : next, by);
    };
    const typePrice = (text: string) =>
        putPrice(text, readPrice(side, Number(text), price), 'typed');
    /** 배지를 눌렀다. 나눠 거는 중이면 첫 가격이고, 아니면 지정가칸에 넣는다. */
    const pickPrice = (
        text: string,
        next = readPicked(side, Number(text), price),
        by: PriceSource = 'picked',
    ) => {
        setKind('limit');
        if (!splitting) setSpecial(null);
        putPrice(text, next, by);
    };
    /** 지정가라고 고른 것. 현재가를 지나친 가격이면 지금 내겠다는 것이고, 아니면 걸어 두는 여느 지정가다. */
    const limitSource = (value: number): PriceSource =>
        readPicked(side, value, price) === 'limit' ? 'picked' : 'now';
    /** 호가를 누르면 늘 그 가격의 지정가다. 싼 종목은 바로 옆 호가도 1%가 넘게 떨어져 있다. */
    const pickFromBook = (picked: number) =>
        pickPrice(priceText(picked), 'limit', limitSource(picked));
    /**
     * +, −로 옮긴 가격도 고른 가격이다: 현재가 아래로 내린 매도는 손절이다. 그대로 두는 것은 셋이다.
     * - 손절. 손절선을 올리던 손가락이 "지금 팔기"로 바뀐 버튼을 누르면 안 된다. 손절일 수 없는 가격이면 막고, 옆에서 지정가로 바꾸게 한다.
     * - 지금 내겠다고 고른 것(`now`). 현재가를 지나친 동안만이다: 위로 올려 익절이 됐다가 다시 내려오면 손절이다.
     * - 지나치지 않는 쪽으로 옮긴 지정가. 창을 연 뒤 시세가 올랐으면 +를 눌러도 아직 현재가 아래다. 올리던 매도가 손절이 되면 안 된다.
     */
    const stepPrice = (text: string) => {
        const to = Number(text);
        const picked = readPicked(side, to, price);
        if (reads === 'stop') return putPrice(text, 'stop', 'picked');
        if (source === 'now' && picked !== 'limit') return putPrice(text, 'limit', 'now');
        const isBack = reads === 'limit' && !isPast(side, to, at || price || 0);
        putPrice(text, isBack ? 'limit' : picked, 'picked');
    };
    /** 방식을 바꾼다. 저절로 채운 가격은 바꾼 방식에 맞게 지금 시세로 다시 채운다. 직접 정한 가격은 둔다. */
    const changeSpecial = (next: Special | null) => {
        setSpecial(next);
        if (atText === autoText) setAtText(null);
    };
    const changeKind = (next: Kind) => {
        // 나누거나, 종가에서 재거나, 장 마감을 고른 채로 고른 것을 또 눌러도 그대로다.
        if (special && next === kind) return;
        setKind(next);
        changeSpecial(null);
    };
    /** 종가나 시가에서 잰다. null이면 현재가나 평단에서 재는 가격으로 돌아간다. */
    const changeDaily = (basis: TriggerBasis | null) => {
        // 보이던 것에서 이어 간다: 손절로 적거나 나누던 것이면 손절의 첫 배지다. 나누던 것은 첫 가격을 정한 그때의 시세로 본다. 시장가에서는
        // 보이던 가격이 없다. 앞에서 적어 둔 손절을 따라가면 고르지 않은 쪽에서 시작한다.
        if (kind === 'market') setReads(null);
        else if (splitting) setReads(readPicked(side, at, splitBase));
        if (basis) setKind('limit');
        changeSpecial(basis);
    };
    const changeEnd = (text: string | null) => {
        setSplitEndText(text);
        setEdited(null);
    };
    /** 한 번에 내거나 나눈다. 나누면 바로 걸 수 있게 채운다: 보이던 가격에서 시작하고, 없으면 그 일의 첫 배지에서 시작한다. */
    const changeSplit = (on: boolean) => {
        if (on === splitting) return;
        if (!on) return changeSpecial(null);
        const own = dailyBasis
            ? (reading?.at ?? 0)
            : kind === 'market' || atText === autoText
              ? 0
              : at;
        /** 하려던 일. 시장가에서는 보이던 가격이 없다. */
        const aim: PriceReading | null = dailyBasis
            ? restsAtBroker({ side, condition: dailyCondition })
                ? 'limit'
                : 'stop'
            : kind === 'market'
              ? null
              : reads;
        const isUsable = canSplitFrom(side, own, aim, price);
        setKind('limit');
        setSpecial('split');
        // 그대로 쓸 수 없으면 비운다. 같은 일의 첫 배지로 채워진다.
        if (!isUsable) setAtText(null);
        else if (dailyBasis) {
            setAtText(priceText(own));
            setAutoText(null);
        }
        setReads(isUsable ? null : aim);
        setSplitBase(price);
        changeEnd(null);
        setOwnShort(false);
        // 가진 것보다 많이 나눌 수는 없다.
        if (side === 'sell' && max != null) setSplits(Math.max(2, Math.min(splits, max)));
    };
    const changeSide = (next: Side) => {
        setSide(next);
        setDays({});
        // 지금 내겠다고 고른 것은 앞의 방향 이야기다.
        const by = source === 'now' ? 'picked' : source;
        const isAuto = atText === autoText;
        // 저절로 채운 첫 가격은 그 방향의 것이다(매도 +5%, 매수 -3%).
        if (isAuto && splitting) {
            setAtText(null);
            setEdited(null);
        }
        setReading(isAuto ? 'limit' : isReadShown ? readBy(by, next, at, price) : null, by);
    };
    const changeQuantity = (text: string) => {
        setQuantityText(text);
        setOwnShort(splitting);
        setEdited(null);
    };
    // 나누는 기준을 바꾸면 고친 회차는 지우고 처음부터 고르게 나눈다.
    const changeSplits = (count: number) => {
        setSplits(count);
        setOwnShort(false);
        setEdited(null);
    };
    const changePct = (quote?.extended ?? quote)?.changePct;
    /** 창에서는 바탕 위의 상자, 호가창 옆에서는 줄로 나눈 칸이다. */
    const area = book ? 'border-line mt-1 flex flex-col gap-2 border-t pt-3' : FIELD_CARD;
    const sideChoice = (
        <Choices
            label="매수, 매도"
            options={[
                ['buy', '매수', 'bg-green-500 text-on-buy font-semibold'],
                ['sell', '매도', 'bg-red-500 font-semibold text-white'],
            ]}
            value={side}
            onChange={changeSide}
        />
    );
    // 얼마에 팔지는 익절과 같은 물음이다. 거기서 고른 기준을 같이 쓴다.
    const basisOf = side === 'sell' ? ('target' as const) : ('buy' as const);
    const reference = { price, avgPrice, basisOf };
    /** 기다리는 쪽이 먼저다: 매도는 익절 다음에 손절, 매수는 싸게 사기 다음에 돌파. */
    const presets =
        side === 'sell'
            ? [pricePresets('target', levels, price), pricePresets('stop', levels, price)]
            : [pricePresets('buy', levels, price), pricePresets('breakout', [], price)];
    /** 적은 가격이 하는 일. 가격칸의 이름이 되므로 아래에 또 적지 않는다. */
    const role = plan && kind === 'limit' && roleTone(plan.name) ? plan.name : null;
    /** 가격칸 하나: 지정가의 가격이나, 나눠 걸기의 첫 가격. */
    const priceField = (label: string, value: string) => (
        <PriceField
            label={label}
            name={role ?? label}
            value={value}
            placeholder={price != null ? priceText(price) : undefined}
            // 나눠 걸면 회차마다 가격이 다르다. 손익은 평균으로 아래에 적는다.
            shares={plan && side === 'sell' ? quantity : undefined}
            presets={presets}
            onType={typePrice}
            onStep={stepPrice}
            onPick={pickPrice}
            onDaily={changeDaily}
            {...reference}
        />
    );
    const daysChoice = (
        <Choices
            small={!book}
            label="유효 기간"
            options={[
                [1, quote && sessionOf(quote) === 'closed' ? '하루만' : '오늘만'],
                [30, '30일'],
            ]}
            value={chosenDays}
            onChange={(value) => setDays({ ...days, [daysOf]: value })}
        />
    );
    /** 시장가를 언제 내는가. 정규장이 닫혀 있으면 "지금"이 곧 장 시작이다. */
    const marketOpen = quote?.marketOpen === true;
    const whenChoice = (
        <Choices
            small={!book}
            label="언제"
            options={[
                ['now', marketOpen ? '지금' : '장 시작'] as const,
                ['at_close', '장 마감'] as const,
                ...(marketOpen ? [['at_open', '다음 장'] as const] : []),
            ]}
            value={
                special === 'at_close' || (special === 'at_open' && marketOpen) ? special : 'now'
            }
            disabled={isClosing(quote) ? ['at_close'] : undefined}
            onChange={(when) => setSpecial(when === 'now' ? null : when)}
        />
    );
    /**
     * 누르면 어떻게 되는가. 적은 가격을 보고 앱이 정한 것이라, 아니면 여기서 한 번에 바꾼다. 시세가 움직이면 말이 길어지고 바꾸는 줄이 생기고
     * 사라진다. 그 자리를 미리 비워 둔다: 아래의 +, −가 손가락 밑에서 밀려난다.
     */
    const how = (kind === 'limit' || quote) && (
        <div
            className={`border-line flex border-t ${book ? 'flex-col gap-1.5 pt-1.5' : '-mb-1.5 items-center justify-between gap-3 pt-0.5'}`}
        >
            <div
                className={`flex min-w-0 flex-col ${book ? 'min-h-12' : 'min-h-9 justify-center'}`}
            >
                <p className="text-xs break-keep text-neutral-200" data-testid="order-how">
                    {!role && doing.name && <b className="text-ink font-semibold">{doing.name} </b>}
                    {doing.text}
                </p>
                {plan?.flip && (
                    <button
                        type="button"
                        onClick={() => {
                            const { to } = plan.flip!;
                            setReading(to, to === 'limit' ? limitSource(at) : 'picked');
                        }}
                        className="text-2xs relative self-start text-blue-400 before:absolute before:-inset-x-2 before:-inset-y-3.5"
                    >
                        {plan.flip.text} <span aria-hidden>›</span>
                    </button>
                )}
            </div>
            {kind === 'limit' ? daysChoice : whenChoice}
        </div>
    );
    const priceArea = (
        // 호가창 옆에서는 바로 위가 방향이다. 줄로 가르지 않는다.
        <section className={book ? 'flex flex-col gap-2' : area}>
            <Choices label="주문 방식" options={KINDS} value={kind} onChange={changeKind} />
            {kind === 'market' ? (
                <PriceChips
                    label="가격"
                    value={null}
                    presets={presets}
                    onPick={pickPrice}
                    onDaily={changeDaily}
                    {...reference}
                />
            ) : dailyBasis ? (
                <PercentField
                    name={priceRole({ side, condition: dailyCondition })}
                    basis={dailyBasis}
                    value={dailyPct}
                    at={reading!.at}
                    isOpen={marketOpen}
                    shares={side === 'sell' ? quantity : undefined}
                    percents={presets.flatMap(({ percents }) => percents)}
                    onChange={setPct}
                    onBasis={changeDaily}
                    avgPrice={avgPrice}
                    basisOf={basisOf}
                />
            ) : (
                priceField(splitting ? '첫 가격' : '가격', atText ?? '')
            )}
            {how}
        </section>
    );
    const quantityArea = (
        <section className={area}>
            <QuantityField
                value={shownQuantity}
                max={max}
                isCapped={side === 'sell'}
                beside={
                    <Choices
                        small
                        label="나눠 걸기"
                        options={[
                            ['once', '한 번에'],
                            ['split', '나눠서'],
                        ]}
                        value={splitting ? 'split' : 'once'}
                        // 한 주는 나눌 수 없다.
                        disabled={side === 'sell' && max != null && max < 2 ? ['split'] : undefined}
                        onChange={(next) => changeSplit(next === 'split')}
                    />
                }
                hint={
                    side === 'buy' &&
                    (cash == null
                        ? '현금 조회 실패'
                        : // 예약이 묶은 돈까지 넣으면 계좌의 현금보다 많다. 같은 이름으로 다른 금액을 적지 않는다.
                          `${cash === account.cash ? '현금' : '주문 가능'} ${usd(cash)}`)
                }
                onChange={changeQuantity}
            />
            <div className="text-2xs space-y-1 pt-0.5 break-keep text-neutral-500 empty:hidden">
                {side === 'sell' && (holding?.botQuantity ?? 0) + pendingSell > 0 && (
                    // 가격을 옮기는 사이 이 줄이 사라지면 버튼이 움직인다. 할 말이 없어도 자리는 둔다.
                    <p className={subtracted ? '' : 'invisible'}>{subtracted}를 뺀 수량입니다.</p>
                )}
                {side === 'sell' && reservedSell > 0 && (
                    <p>매도 예약 {reservedSell}주가 걸려 있습니다.</p>
                )}
                {holdingsUnknown && (
                    <p className="text-yellow-500">보유 수량을 확인하지 못했습니다.</p>
                )}
            </div>
        </section>
    );
    /** 나눠 거는 회차. 누른 곳 아래에 새로 생기므로 상자 하나로 따로 둔다. */
    const splitArea = rows && (
        <section ref={splitRef} className={`scroll-mt-(--head) ${area}`}>
            <div className="@container -my-1.5">
                <div className="flex flex-wrap items-center justify-between gap-x-3">
                    <p className="text-ink text-sm font-medium">
                        나눠 {side === 'sell' ? '팔기' : '사기'}
                    </p>
                    <Choices
                        small
                        fluid
                        label="횟수"
                        options={SPLIT_COUNTS.map((count) => [count, `${count}번`] as const)}
                        value={splits}
                        disabled={
                            side === 'sell' && max != null
                                ? SPLIT_COUNTS.filter((count) => count > max)
                                : undefined
                        }
                        onChange={changeSplits}
                    />
                </div>
            </div>
            <PriceField
                label="마지막 가격"
                value={endText}
                start={at}
                onType={changeEnd}
                {...reference}
            />
            <ol className="space-y-1" aria-label="회차">
                {rows.map((row, i) => (
                    <li key={i} className="flex items-center gap-1.5 text-xs">
                        <span className="w-3 shrink-0 text-neutral-500">{i + 1}</span>
                        <SmallInput
                            label={`${i + 1}회 가격`}
                            value={row.price}
                            placeholder="가격"
                            onChange={(text) => editRow(i, { price: decimalInput(text) })}
                        />
                        <SmallInput
                            label={`${i + 1}회 수량`}
                            whole
                            value={row.quantity}
                            onChange={(text) => editRow(i, { quantity: integerInput(text) })}
                            className="w-14 shrink-0"
                        />
                        주
                    </li>
                ))}
            </ol>
        </section>
    );
    const areas = (
        <>
            {priceArea}
            {quantityArea}
            {splitArea}
            {/* 살 때 같이 걸리는 것이 아니다. */}
            {buyAt != null && exits.length > 0 && (
                <div
                    role="group"
                    aria-label="팔 가격 참고"
                    className={`text-2xs flex gap-x-2 text-neutral-500 tabular-nums ${book ? 'flex-col' : 'flex-wrap px-1'}`}
                >
                    <span>팔 가격 참고</span>
                    {exits.map((l) => (
                        <span key={`${l.name}:${l.price}`}>
                            {l.name} {usd(l.price)} {signed((l.price / buyAt - 1) * 100, 1)}%
                        </span>
                    ))}
                </div>
            )}
        </>
    );

    return (
        <div>
            <div
                onPointerDownCapture={startWriting}
                onClickCapture={startWriting}
                onChangeCapture={startWriting}
            >
                {book ? (
                    <div className="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)] gap-3">
                        <OrderBook
                            symbol={symbol}
                            broker={account.broker}
                            price={price}
                            // 정규장 밖의 등락은 정규장 종가와 견준다.
                            previousClose={
                                (quote?.extended ? quote.price : quote?.previousClose) ?? null
                            }
                            onPick={pickFromBook}
                        />
                        <div className="flex min-w-0 flex-col gap-2">
                            {sideChoice}
                            {areas}
                        </div>
                    </div>
                ) : (
                    <div className="flex flex-col gap-2">
                        <TradeHead
                            broker={account.broker}
                            symbol={symbol}
                            avgPrice={avgPrice}
                            price={price}
                            changePct={changePct}
                        >
                            <div className="w-32">{sideChoice}</div>
                        </TradeHead>
                        {areas}
                    </div>
                )}
            </div>
            {/* 주문 버튼과 그 결과는 늘 보여야 한다. 다른 탭의 매도 / 매수 버튼과 같은 자리에 붙는다. */}
            <div
                ref={footRef}
                className={`border-line bg-card sticky bottom-(--dock) z-10 -mx-3 mt-1.5 -mb-3 border-t px-3 pt-2.5 pb-3 ${book ? 'rounded-b-lg' : ''}`}
            >
                {/* 안내는 버튼 위에 놓는다. 생기고 사라져도 버튼은 제자리다. */}
                {isWaitingForAnother && (
                    <p role="status" className="mb-2 text-xs text-yellow-500">
                        앞에서 낸 주문의 답을 기다리고 있습니다.
                    </p>
                )}
                {notice && (
                    <div className="mb-2 flex items-center justify-between gap-2 text-xs break-keep">
                        <p
                            role={notice.ok ? 'status' : 'alert'}
                            className={notice.ok ? 'text-green-400' : 'text-red-400'}
                        >
                            {notice.text}
                        </p>
                        {notice.open && onShowOpen && (
                            <button
                                type="button"
                                onClick={onShowOpen}
                                className="bg-fill-strong min-h-11 shrink-0 rounded px-3 text-neutral-100"
                            >
                                대기 목록
                            </button>
                        )}
                        {/* 결과를 띄워 둔 채 계좌를 바꾸면 다른 계좌의 주식에 걸게 된다. */}
                        {notice.bought?.broker === account.broker && onSetExits && (
                            <button
                                type="button"
                                onClick={onSetExits}
                                className="bg-fill-strong min-h-11 shrink-0 rounded px-3 text-neutral-100"
                            >
                                손절, 익절 걸기
                            </button>
                        )}
                    </div>
                )}
                {/* 이 칸이 자라면 위의 버튼을 덮는다. 두 줄이 될 수 있는 만큼 비워 두고, 주문과 아랫줄이 그 자리를 나눠 쓴다. */}
                <div
                    className={
                        isWordy
                            ? 'min-h-14.75 max-[22rem]:min-h-18.75'
                            : 'min-h-10.25 max-[22rem]:min-h-14.25'
                    }
                >
                    <div className="flex min-h-5.75 items-start justify-between gap-3">
                        <p
                            className="min-w-0 text-xs break-keep text-neutral-200"
                            data-testid="order-summary"
                        >
                            {problem ?? `${brokerLabel(account.broker)}에서 ${summary}`}
                        </p>
                        {/* 수량을 잘못 넣은 것은 금액에서 가장 먼저 보인다. */}
                        {!problem && amount != null && (
                            <p className="text-ink shrink-0 text-sm font-semibold tabular-nums">
                                {plan && kind === 'limit' && !isStop ? '' : '약 '}
                                {usd(amount)}
                            </p>
                        )}
                    </div>
                    {/* 수량이나 가격을 연달아 누르는 동안 생기고 사라지는 말은 모두 이 자리다. 칸 옆에 생기면 버튼이 손가락 밑에서 밀려난다. */}
                    <div className="text-2xs flex items-start justify-between gap-3">
                        <p
                            className={`min-w-0 break-keep ${cashNote ? 'text-yellow-500' : 'text-neutral-500'}`}
                            data-testid="order-notes"
                        >
                            {!problem && notes}
                        </p>
                        {/* 가격 하나를 적었으면 그 옆에 있다. */}
                        {!problem &&
                            amount != null &&
                            cost > 0 &&
                            (kind === 'market' || splitting) && (
                                <p className={`shrink-0 tabular-nums ${tone(amount - cost)}`}>
                                    {signedUsd(amount - cost)} (
                                    {signed((amount / cost - 1) * 100, 1)}%)
                                </p>
                            )}
                    </div>
                </div>
                <button
                    type="button"
                    disabled={problem != null || isSending}
                    onClick={press}
                    className={`mt-2.5 min-h-12 w-full rounded-lg text-sm font-semibold disabled:opacity-40 ${
                        side === 'buy' ? 'text-on-buy bg-green-500' : 'bg-red-500 text-white'
                    } ${armed ? 'ring-ink ring-2' : ''}`}
                >
                    {isSending
                        ? `${reserve.isPending ? '예약' : '주문'} 중…`
                        : `${armed ? `한 번 더 누르면 ${brokerLabel(account.broker)}에서 ` : ''}${doing.action}`}
                </button>
            </div>
        </div>
    );
}

const sharesOf = (rows: SplitRow[]) => rows.reduce((sum, r) => sum + (Number(r.quantity) || 0), 0);

/** 줄이기와 늘리기 버튼이 없는 좁은 칸. */
function SmallInput({
    label,
    value,
    onChange,
    whole = false,
    placeholder,
    className = 'w-full min-w-0',
}: {
    label: string;
    value: string;
    onChange: (text: string) => void;
    /** 정수만 받는다. */
    whole?: boolean;
    placeholder?: string;
    className?: string;
}) {
    return (
        <input
            aria-label={label}
            inputMode={whole ? 'numeric' : 'decimal'}
            value={value}
            placeholder={placeholder}
            onFocus={(e) => e.target.select()}
            onChange={(e) => onChange(e.target.value)}
            className={`border-line-strong bg-card text-ink min-h-11 rounded-lg border px-1 text-center font-mono ${className}`}
        />
    );
}

type Notice = ToastMessage & { ok: boolean };

function describeResult(order: ManualOrder): Notice {
    if (order.status === 'filled') {
        const at = order.filledPrice ? `${usd(Number(order.filledPrice))}에 ` : '';
        return {
            ok: true,
            ...(order.side === 'buy' && {
                bought: { broker: order.broker, symbol: order.symbol },
            }),
            text: `${order.symbol} ${order.filledQuantity}주를 ${at}${sideLabel(order.side)}했습니다.`,
        };
    }
    if (order.status === 'rejected' || order.status === 'canceled') {
        const reason = reasonText(order.rejectReason);
        return {
            ok: false,
            text: `${order.symbol} ${sideLabel(order.side)} 주문이 ${orderStatus(order.status)}됐습니다${reason ? `: ${reason}` : ''}.`,
        };
    }
    return {
        ok: true,
        open: order.limitPrice != null,
        text: `${order.symbol} ${order.quantity}주 ${sideLabel(order.side)} 주문을 냈습니다.`,
    };
}
