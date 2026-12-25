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
    type OrderCondition,
    type Quote,
    type TriggerBasis,
} from '@/lib/api';
import { OrderBook } from '@/components/OrderBook';
import { FIELD_CARD, PriceField, QuantityField, TradeHead } from '@/components/PriceField';
import { Choices } from '@/components/Stepper';
import type { ToastMessage } from '@/components/Toast';
import { once } from '@/lib/once';
import { isClosing, planOrder, planSpecial } from '@/lib/order-plan';
import { sendingKey } from '@/lib/query-client';
import { putOrder, putReservation, refreshMine, TRADING } from '@/lib/refresh';
import {
    firstReading,
    readSplitForm,
    sharesOf,
    startSplit,
    typedQuantity,
    withEnd,
    withFirst,
    withLeft,
    withQuantity,
    withQuote,
    withRow,
    type SplitForm,
} from '@/lib/split-form';
import { useConfirm } from '@/lib/useConfirm';
import {
    dailyPrice,
    decimalInput,
    describeCondition,
    describeReservation,
    errorText,
    exitHints,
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

/** 종가나 시가에서 재는 동안 정한 것. */
interface DailyForm {
    basis: TriggerBasis;
    /** 몇 %. 아직 정하지 않았으면 null이고, 하려던 일(`aim`)의 첫 배지다. */
    pct: DailyPct | null;
    /** 종가를 고를 때 하려던 일과 그 방향. 반대 방향에서는 그 방향의 처음 일(익절, 저가 매수)이다. */
    aim: { side: Side; reads: PriceReading | null };
}
const pctOf = (side: Side, { pct, aim }: DailyForm) =>
    pct ?? toDailyPct(firstPercent(side, aim.side === side ? aim.reads : null));
const conditionOf = ({ isUp }: DailyPct) => (isUp ? 'price_gte' : 'price_lte');
const readingOf = (side: Side, condition: OrderCondition): PriceReading =>
    restsAtBroker({ side, condition }) ? 'limit' : 'stop';

/**
 * 주문칸에 적은 것 전부. 창을 닫거나 탭을 옮겨 칸이 사라져도 이어 적게 부모가 들고 있는다.
 *
 * 지금 보이지 않는 것도 적은 그대로 둔다: 시장가를 보는 동안의 가격, 지정가를 보는 동안의 장 마감, 종가에서 재거나(`daily`) 나누는(`split`)
 * 동안의 가격과 수량. 덮어쓰거나 지우면, 되돌아왔을 때 적어 둔 손절이 지금 파는 지정가가 되고 장 마감에 내려던 것이 지금 나간다.
 */
export interface OrderForm {
    side: Side;
    kind: Kind | null;
    /**
     * 시장가를 장 마감이나, 고른 그때의 다음 개장에 낸다. null이면 지금이다(정규장이 닫혀 있으면 장 시작). 그 개장이 지났거나 다가왔으면 더는
     * "다음 장"이 아니다: 남겨 두면 하루 더 뒤로 밀린다.
     */
    when: 'at_close' | { opensAt: string | null | undefined } | null;
    /** 적은 가격. */
    atText: string | null;
    /** 가격칸에 저절로 채운 현재가. 직접 적은 가격과 가른다. */
    autoText: string | null;
    /** 적은 가격을 무엇으로 읽었는가. 적은 그때 정하고, 시세가 움직였다고 바꾸지 않는다. */
    reads: PriceReading | null;
    /** 그 가격을 어떻게 정했는가. 방향을 바꾸거나 시세를 늦게 받으면 이것으로 다시 읽는다. */
    source: PriceSource;
    daily: DailyForm | null;
    split: SplitForm | null;
    quantityText: string;
    /**
     * 고른 유효 기간. 하는 일(걸어 두는 지정가, 지켜보는 손절)마다 따로고, 방향을 바꾸거나 주문이 나가면 잊는다: 앞에서 고른 "오늘만"이 손절에
     * 옮아 가면 오늘 밤에 손절이 사라진다.
     */
    days: Partial<Record<PriceReading, number>>;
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
    /** 그때의 현재가. */
    price: number | null;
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
    const [split, setSplit] = useState(first.split ?? null);
    const single: Kind = chosenKind ?? 'market';
    /** 보이는 방식. 나누는 동안은 지정가다. */
    const kind = split ? 'limit' : single;
    // 시장가는 정규장에서만 바로 나간다. 처음 받은 시세로 지금 낼 수 있는 쪽을 골라 두고, 그 뒤로는 저절로 바꾸지 않는다 —
    // 가격을 적는 사이 장이 열려 지정가가 시장가로 바뀌면, 같은 버튼이 다른 주문을 낸다.
    useEffect(() => {
        if (chosenKind === null && quote) setKind(quote.marketOpen ? 'market' : 'limit');
    }, [chosenKind, quote]);
    const [when, setWhen] = useState(first.when ?? null);
    const [daily, setDaily] = useState(first.daily ?? null);
    const marketOpen = quote?.marketOpen === true;
    /** 고른 때. 장이 닫히면 "다음 장"은 곧 "장 시작"이고, 그 장이 열리면 "지금"이다. */
    const timing =
        when === null || when === 'at_close'
            ? when
            : marketOpen && when.opensAt === quote.opensAt
              ? 'at_open'
              : null;
    /** 가격 하나로 정할 수 없는 방식으로 내는 중이면 그것. */
    const special = split ? 'split' : single === 'market' ? timing : (daily?.basis ?? null);
    /** 가격 하나를 적는 칸이 보이는가. */
    const isPriceShown = kind === 'limit' && special === null;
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
    const [days, setDays] = useState(first.days ?? {});
    const [applied, setApplied] = useState(first.start === undefined ? start : first.start);
    const [notice, setNotice] = useState<Notice | null>(null);

    const form = useMemo<OrderForm>(
        () => ({
            side,
            kind: chosenKind,
            when,
            atText,
            autoText,
            reads,
            source,
            daily,
            split,
            quantityText,
            days,
            start: applied,
        }),
        [
            side,
            chosenKind,
            when,
            atText,
            autoText,
            reads,
            source,
            daily,
            split,
            quantityText,
            days,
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
    const splitting = split != null;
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
        setSplit((now) => now && { ...now, quantityText: null, edited: null });
    }, [account.broker]);

    /** 지금 거래되는 가격: 정규장 밖이면 그 장의 가격, 아니면 정규장 가격. */
    const price = quote?.extended?.price ?? quote?.price ?? null;
    /** 마지막으로 안 현재가. 나눠 거는 가격은 이것으로 세고 읽는다: 시세가 끊긴 동안 나누고 고쳐도, 끊긴 적이 없는 것과 같다. */
    const [lastPrice, setLastPrice] = useState(price ?? first.split?.base ?? null);
    if (price != null && price !== lastPrice) setLastPrice(price);
    const avgPrice = myAvgPrice(holding);
    // 가격칸은 처음 한 번만 현재가로 채운다 — 시세를 따라 움직이면 누르는 순간의 가격이 본 가격과 다르다. 안 보이는 동안에는 채우지 않고, 다시
    // 보일 때 그때의 가격으로 채운다.
    useEffect(() => {
        if (!isPriceShown || atText !== null || price == null) return;
        const text = priceText(price);
        setAutoText(text);
        setAtText(text);
        setReading('limit', 'typed');
    }, [isPriceShown, atText, price]);
    // 시세를 모르거나 안 보이는 채로 정한 가격은 시세를 받고 보일 때 읽는다. 안 보이는 동안 읽어 두면, 그사이 시세가 움직여 고른 뜻과 달라진다.
    useEffect(() => {
        if (isPriceShown && reads === null) setReads(readBy(source, side, Number(atText), price));
    }, [isPriceShown, reads, source, side, atText, price]);
    // 시세를 모르는 채로 나누기 시작했거나 가격을 정했으면 처음 받은 시세로 센다.
    useEffect(() => {
        if (split && price != null) setSplit(withQuote(side, split, price));
    }, [side, split, price]);

    // 떠 있는 채로 뒤의 차트나 분석에서 다른 가격을 골랐다. 나눠 거는 중이면 첫 가격만 바꾼다. 방향이 다르면 새 주문이다: 고른 것은 "이
    // 가격에 매수"인데 매도 칸에 가격만 넣으면 반대로 나간다.
    useEffect(() => {
        if (!start || applied === start) return;
        isWritten.current = true;
        setApplied(start);
        const text = priceText(start.price);
        if (split && side === firstSide) return setSplit(withFirst(split, text, lastPrice));
        setQuantityText(typedQuantity({ split, quantityText }));
        setSplit(null);
        setKind('limit');
        setDaily(null);
        setAtText(text);
        setAutoText(null);
        setReading(start.reads, 'picked');
        if (side === firstSide) return;
        setSide(firstSide);
        setDays({});
        setWhen(null);
    }, [start, applied, side, firstSide, split, quantityText, lastPrice]);

    const label = sideLabel(side);
    const at = Number(atText) || 0;
    const parts = split && readSplitForm(side, split, quantityText, price);
    /** 수량 칸에 보이는 것. 나누려면 회차마다 한 주는 있어야 한다. 올려서 보여주기만 하고 밖에 적은 수량은 그대로 둔다. */
    const shownQuantity = parts ? parts.quantityText : quantityText;
    // 나눠 걸면 회차의 합이 보내는 수량이다. 수량 칸을 따로 믿으면 확인한 것보다 많이 나갈 수 있다.
    const quantity = parts ? sharesOf(parts.rows) : Number(quantityText) || 0;
    const tranches = parts && parts.problem == null ? parts.tranches : null;
    /** 지금 보이는 종가 기준. 시장가를 보거나 나누는 동안에는 밑에 깔려 있다. */
    const shownDaily = kind === 'limit' && !split ? daily : null;
    const dailyPct = shownDaily && pctOf(side, shownDaily);
    const condition = parts ? parts.condition : dailyPct && conditionOf(dailyPct);
    /** 보이는 것이 하는 일: 걸어 두는 지정가인가, 지켜보는 손절이나 돌파 매수인가. 회차를 고쳤으면 첫 가격이 아니라 회차가 정한다. */
    const shownReading = condition
        ? readingOf(side, condition)
        : split
          ? firstReading(side, split)
          : reads;
    // 시세를 모르는 채로 적은 가격은 적은 그대로 나가는 지정가다.
    const readAs = shownReading ?? 'limit';
    // 팔려고 거는 예약은 남아 있어야 하는 것(손절, 나눠 파는 익절)이라 30일로 시작한다. 지정가 하나는 당일 주문이다.
    const chosenDays = days[readAs] ?? (side === 'sell' && (special || readAs === 'stop') ? 30 : 1);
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
    const owned = account.holdings == null ? null : (holding?.manualQuantity ?? 0);
    const max =
        side === 'sell'
            ? owned && Math.max(0, owned - (isDirect ? pendingSell : 0))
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

    const reading =
        special && special !== 'split'
            ? readReservation({
                  when: special,
                  pct: dailyPct ? signedPct(dailyPct) : 0,
                  price,
                  quote,
              })
            : null;
    const reservation = plan ? plan.reservation : (reading?.reservation ?? null);
    /** 무엇이 어떻게 되는가: 가격 아래 한 줄과 내는 버튼. */
    const doing = special
        ? planSpecial({
              broker: account.broker,
              side,
              special,
              condition,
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
        parts?.problem ??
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
              ? { side, condition: condition! }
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
        ? `${resting ? '' : `가격이 ${condition === 'price_gte' ? '오르면' : '내리면'} `}${what} ${inParts}${resting ? '지정가' : '시장가'} ${label}, 평균 ${usd(amount! / quantity)}`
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
                setDays({});
                // 다른 방식에 남겨 둔 것도 앞 주문의 것이다.
                setWhen(null);
                setDaily(null);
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
                // 걸린 회차는 지우고 남은 것만 둔다. 그대로 두면 다시 누를 때 두 번 걸린다.
                const left = withLeft(
                    sent.form.split!,
                    sent.rows!.slice(created.length),
                    sent.price,
                );
                setSplit(left);
                if (!isUnknown(failure)) giveBack({ ...sent.form, split: left });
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
            setWhen(null);
            setDaily(null);
            setSplit(null);
            setAtText(null);
            setReading(null, 'typed');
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
                        condition: condition!,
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
        // 지금 내는 시장가와 장 시작, 다음 장은 같은 것이다: 답을 잃은 사이 장이 열리고 닫히면 하나가 다른 하나가 된다.
        ...((plan || special === 'at_open') && {
            asked: {
                ...base,
                quantity,
                kind,
                ...(kind === 'limit' && { at, readAs, chosenDays }),
            },
        }),
    };
    const { armed, press } = useConfirm(
        () =>
            (isReserved ? reserve : place).mutate({
                form,
                summary,
                rows: parts && parts.rows,
                price,
                ...request,
            }),
        // 확인하는 사이 나가는 것이 달라지면 다시 확인받는다: 시세가 적은 가격을 지나쳤다, 장이 열려 예약이던 것이 지금 나간다, 장이 닫혀
        // "오늘만"이 다음 장이 됐다.
        JSON.stringify([request, summary, doing.action, doing.name, doing.text, lasts, problem]),
    );

    /** 나누기를 그만둔다. 그 안에서 적은 수량은 가지고 나온다. */
    const leaveSplit = () => {
        setQuantityText(typedQuantity({ split, quantityText }));
        setSplit(null);
    };
    /** 저절로 채운 가격은 다시 보일 때 그때의 시세로 채운다. 직접 정한 가격은 둔다. */
    const refill = () => {
        if (atText === autoText) setAtText(null);
    };
    const putPrice = (text: string, next: PriceReading | null, by: PriceSource) => {
        if (split) return setSplit(withFirst(split, text, lastPrice));
        setAtText(text);
        setAutoText(null);
        setReading(next, by);
    };
    /** 가격 하나로 낸다. */
    const toPrice = (text: string, next: PriceReading | null, by: PriceSource) => {
        setKind('limit');
        setDaily(null);
        setAtText(text);
        setAutoText(null);
        setReading(next, by);
    };
    const typePrice = (text: string) =>
        putPrice(text, readPrice(side, Number(text), price), 'typed');
    /** 배지를 눌렀다. 나눠 거는 중이면 첫 가격이고, 아니면 지정가칸에 넣는다. */
    const pickPrice = (
        text: string,
        next = readPicked(side, Number(text), price),
        by: PriceSource = 'picked',
    ) => (split ? putPrice : toPrice)(text, next, by);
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
    const changeKind = (next: Kind) => {
        setKind(next);
        leaveSplit();
        refill();
    };
    /** 종가나 시가에서 잰다. null이면 현재가나 평단에서 재는 가격으로 돌아간다. */
    const changeDaily = (basis: TriggerBasis | null) => {
        if (!basis) {
            setDaily(null);
            return refill();
        }
        const isUntouched = split?.firstText == null;
        if (daily && single === 'limit' && isUntouched) {
            // 손대지 않은 나누기는 없던 것이다. 나누기 전에 정한 %에서 기준만 바꾼다.
            setDaily({ ...daily, basis });
            return leaveSplit();
        }
        // 보이던 것에서 이어 간다: 손절로 적거나 나누던 것이면 손절의 첫 배지다. 시장가에서는 보이던 가격이 없다. 앞에서 적어 둔 손절을 따라가면
        // 고르지 않은 쪽에서 시작한다.
        const aim = split
            ? shownReading
            : single === 'market'
              ? null
              : (reads ?? readBy(source, side, at, lastPrice));
        setDaily({ basis, pct: null, aim: { side, reads: aim } });
        setKind('limit');
        leaveSplit();
    };
    /** 지금 한 번에 내려던 것에서 나누기 시작한다. */
    const splitFrom = (
        next: Side,
        reads: PriceReading | null,
        kept?: Pick<SplitForm, 'count' | 'quantityText' | 'by'>,
    ) => {
        const common = {
            by: source,
            ...kept,
            side: next,
            price: lastPrice,
            owned: next === 'sell' ? owned : null,
        };
        if (single === 'market') return startSplit({ ...common, from: null, aim: null });
        if (!daily) {
            // 저절로 채운 현재가는 정한 가격이 아니다.
            return startSplit({ ...common, from: atText === autoText ? null : atText, aim: reads });
        }
        const pct = pctOf(next, daily);
        const at = dailyPrice(daily.basis, signedPct(pct), quote);
        return startSplit({
            ...common,
            from: at == null ? null : priceText(at),
            aim: readingOf(next, conditionOf(pct)),
        });
    };
    /** 한 번에 내거나 나눈다. 첫 가격을 고치지 않고 돌아오면 나누기 전 그대로고, 고쳤으면 그 가격 하나로 낸다. */
    const changeSplit = (on: boolean) => {
        if (on) return setSplit(splitFrom(side, reads));
        if (split!.firstText != null && parts!.first > 0) {
            toPrice(split!.firstText, firstReading(side, split!), 'picked');
        } else {
            refill();
        }
        leaveSplit();
    };
    const changeSide = (next: Side) => {
        // 지금 내겠다고 고른 것은 앞의 방향 이야기다.
        const by = source === 'now' ? 'picked' : source;
        const isAuto = atText === autoText;
        const read = isAuto ? 'limit' : readBy(by, next, at, price);
        setSide(next);
        setDays({});
        setReading(isAuto || isPriceShown ? read : null, by);
        // 첫 가격을 고치지 않았으면 그 방향의 것으로 다시 나눈다.
        if (split && split.firstText == null) setSplit(splitFrom(next, read, { ...split, by }));
    };
    const changeQuantity = (text: string) =>
        split ? setSplit(withQuantity(split, text)) : setQuantityText(text);
    const changeCount = (count: number) => {
        // 나누는 중에 적은 수량이 새 횟수보다 적으면 올려서 보여준다.
        setQuantityText(typedQuantity({ split, quantityText }));
        setSplit({ ...split!, count, quantityText: null, edited: null });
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
            // 창에서는 머리에 있어 `fieldset`의 밖이다.
            disabled={isSending ? ['buy', 'sell'] : undefined}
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
    const priceLabel = split ? '첫 가격' : '가격';
    const priceField = (
        <PriceField
            label={priceLabel}
            name={dailyPct ? priceRole({ side, condition: condition! }) : (role ?? priceLabel)}
            value={parts ? parts.firstText : kind === 'limit' ? (atText ?? '') : null}
            placeholder={price != null ? priceText(price) : undefined}
            // 나눠 걸면 회차마다 가격이 다르다. 손익은 평균으로 아래에 적는다.
            shares={!split && side === 'sell' ? quantity : undefined}
            presets={presets}
            onType={typePrice}
            onStep={stepPrice}
            onPick={pickPrice}
            daily={
                dailyPct && {
                    basis: shownDaily.basis,
                    value: dailyPct,
                    at: reading!.at,
                    isOpen: marketOpen,
                    onChange: (pct) => setDaily({ ...shownDaily, pct }),
                }
            }
            onDaily={changeDaily}
            {...reference}
        />
    );
    const session = quote && sessionOf(quote);
    /** 하루짜리가 오늘의 일이 아닌가: 모두 닫혀 있거나, 정규장에서만 되는 것인데 정규장이 끝났다. */
    const isNextDay =
        session === 'closed' || (session === 'after' && (readAs === 'stop' || shownDaily != null));
    const daysChoice = (
        <Choices
            small={!book}
            label="유효 기간"
            options={[
                [1, isNextDay ? '하루만' : '오늘만'],
                [30, '30일'],
            ]}
            value={chosenDays}
            onChange={(value) => setDays({ ...days, [readAs]: value })}
        />
    );
    /** 시장가를 언제 내는가. 정규장이 닫혀 있으면 "지금"이 곧 장 시작이다. */
    const whenChoice = (
        <Choices
            small={!book}
            label="언제"
            options={[
                ['now', marketOpen ? '지금' : '장 시작'] as const,
                ['at_close', '장 마감'] as const,
                ...(marketOpen ? [['at_open', '다음 장'] as const] : []),
            ]}
            value={timing ?? 'now'}
            disabled={isClosing(quote) ? ['at_close'] : undefined}
            onChange={(next) =>
                setWhen(
                    next === 'now'
                        ? null
                        : next === 'at_close'
                          ? next
                          : { opensAt: quote?.opensAt },
                )
            }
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
            <Choices
                label="주문 방식"
                options={KINDS}
                value={split ? 'limit' : chosenKind}
                onChange={changeKind}
            />
            {priceField}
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
                        disabled={
                            side === 'sell' && owned != null && owned < 2 ? ['split'] : undefined
                        }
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
    const editRow = (index: number, change: Partial<SplitRow>) =>
        setSplit(withRow(split!, parts!.rows, index, change, lastPrice));
    /** 나눠 거는 회차. 누른 곳 아래에 새로 생기므로 상자 하나로 따로 둔다. */
    const splitArea = parts && (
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
                        value={split!.count}
                        disabled={
                            side === 'sell' && max != null
                                ? SPLIT_COUNTS.filter((count) => count > max)
                                : undefined
                        }
                        onChange={changeCount}
                    />
                </div>
            </div>
            <PriceField
                label="마지막 가격"
                value={parts.endText}
                start={parts.first}
                onType={(text) => setSplit(withEnd(split!, text, lastPrice))}
                {...reference}
            />
            <ol className="space-y-1" aria-label="회차">
                {parts.rows.map((row, i) => (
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
            {/* 보내는 동안에는 고칠 수 없다. 그사이 적은 것이 답에 지워지거나 앞 주문의 남은 회차에 덮이면, 고르지 않은 것이 나간다. */}
            <fieldset
                disabled={isSending}
                className="min-w-0"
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
            </fieldset>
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
