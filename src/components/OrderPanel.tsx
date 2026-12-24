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
} from '@/lib/api';
import { OrderBook } from '@/components/OrderBook';
import { Facts, type Fact } from '@/components/Panel';
import { LevelChips } from '@/components/PriceLadder';
import { Choices, Stepper } from '@/components/Stepper';
import type { ToastMessage } from '@/components/Toast';
import { once } from '@/lib/once';
import { sendingKey } from '@/lib/query-client';
import { useConfirm } from '@/lib/useConfirm';
import {
    AFTER_OPEN_MS,
    decimalInput,
    describeCondition,
    describeReservation,
    errorText,
    exitHints,
    fillsNow,
    integerInput,
    isNoAnswer,
    isUnknown,
    levelsFor,
    MAX_SPLITS,
    monthText,
    myShare,
    orderStart,
    orderStatus,
    priceStep,
    priceText,
    readReservation,
    readSplits,
    reasonText,
    reservedTexts,
    restsAtBroker,
    routeText,
    SESSION_NAMES,
    sessionOf,
    shortDateTime,
    sideLabel,
    signed,
    signedUsd,
    splitRows,
    tone,
    usd,
    type OrderStart,
    type Side,
    type SplitRow,
    type When,
} from '@/lib/trade';

/** 지정가가 현재가에서 이만큼 떨어져 있으면 잘못 친 가격일 수 있다고 알린다. */
const FAR_PRICE = 0.1;

type Kind = 'limit' | 'market' | 'reserve';
const KINDS = [
    ['limit', '지정가'],
    ['market', '시장가'],
    ['reserve', '예약'],
] as const;
const WHENS: ReadonlyArray<readonly [When, string]> = [
    ['price', '가격'],
    ['now', '현재가 대비 %'],
    ['avg', '내 평단 대비 %'],
    ['open', '시가 대비 %'],
    ['prev_close', '전일 종가 대비 %'],
    ['at_open', '장 시작'],
    ['at_close', '장 마감 직전'],
];
const PORTIONS = [10, 25, 50, 100];
/** 서버가 장 마감 예약을 내는 때(`api/cron/conditions.ts`). */
const BEFORE_CLOSE_MS = 5 * 60_000;

/** 주문칸에 적은 것 전부. 창을 닫거나 탭을 옮겨 칸이 사라져도 이어 적게 부모가 들고 있는다. */
export interface OrderForm {
    side: Side;
    kind: Kind | null;
    limitText: string | null;
    /** 지정가 칸에 저절로 채운 현재가. 직접 적은 가격과 가른다. */
    autoLimit: string | null;
    quantityText: string;
    when: When;
    triggerText: string;
    pctText: string;
    up: boolean;
    validDays: number | null;
    splits: number;
    splitEndText: string;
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
    /**
     * 예약. 나눠 걸면 회차마다 하나다. `asked`는 사람이 적은 조건이다: 현재가나 평단에서 몇 %인지로 적으면 보내는 가격은 시세를 따라
     * 바뀌므로, 답을 못 받아 다시 누른 것인지는 이것으로 안다.
     */
    parts?: Array<{ asked: object; content: NewReservation }>;
    rows: SplitRow[] | null;
}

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
    const [chosenKind, setKind] = useState<Kind | null>(first.kind ?? start?.kind ?? null);
    // 시장가는 정규장에서만 낼 수 있다. 처음 받은 시세로 지금 낼 수 있는 쪽을 골라 두고, 그 뒤로는 저절로 바꾸지 않는다 —
    // 가격을 적는 사이 장이 열려 지정가가 시장가로 바뀌면, 같은 버튼이 다른 주문을 낸다.
    const kind: Kind = chosenKind ?? 'market';
    useEffect(() => {
        if (chosenKind === null && quote) setKind(quote.marketOpen ? 'market' : 'limit');
    }, [chosenKind, quote]);
    const startText = (kind: OrderStart['kind']) =>
        start?.kind === kind ? priceText(start.price) : null;
    const [limitText, setLimitText] = useState(() => first.limitText ?? startText('limit'));
    const [autoLimit, setAutoLimit] = useState(first.autoLimit ?? null);
    const [quantityText, setQuantityText] = useState(first.quantityText ?? '1');
    const [chosenWhen, setWhen] = useState<When>(first.when ?? 'price');
    const [triggerText, setTriggerText] = useState(
        () => first.triggerText ?? startText('reserve') ?? '',
    );
    const [pctText, setPctText] = useState(first.pctText ?? '');
    const [up, setUp] = useState(first.up ?? false);
    const [chosenDays, setValidDays] = useState(first.validDays ?? null);
    const [splits, setSplits] = useState(first.splits ?? 1);
    const [splitEndText, setSplitEndText] = useState(first.splitEndText ?? '');
    // 회차를 직접 고친 것. 첫 가격, 마지막 가격, 횟수, 수량을 바꾸면 다시 고르게 나눈다.
    const [edited, setEdited] = useState(first.edited ?? null);
    const [applied, setApplied] = useState(first.start === undefined ? start : first.start);
    const [notice, setNotice] = useState<Notice | null>(null);

    const form = useMemo<OrderForm>(
        () => ({
            side,
            kind: chosenKind,
            limitText,
            autoLimit,
            quantityText,
            when: chosenWhen,
            triggerText,
            pctText,
            up,
            validDays: chosenDays,
            splits,
            splitEndText,
            edited,
            start: applied,
        }),
        [
            side,
            chosenKind,
            limitText,
            autoLimit,
            quantityText,
            chosenWhen,
            triggerText,
            pctText,
            up,
            chosenDays,
            splits,
            splitEndText,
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

    // 다른 계좌의 현금과 보유로 정한 수량이다. 그대로 두면 "최대"로 고른 수량이 새 계좌의 주문이 된다.
    const typedFor = useRef(account.broker);
    useEffect(() => {
        if (typedFor.current === account.broker) return;
        typedFor.current = account.broker;
        setQuantityText('1');
        setEdited(null);
    }, [account.broker]);

    /** 지금 거래되는 가격: 정규장 밖이면 그 장의 가격, 아니면 정규장 가격. */
    const price = quote?.extended?.price ?? quote?.price ?? null;
    const mine = holding && myShare(holding);
    // 봇의 주식이 섞인 평단으로는 내 손익도, 평단 대비 %도 셀 수 없다.
    const avgPrice = mine && !mine.blended && mine.avgPrice > 0 ? mine.avgPrice : null;
    // 평단 기준을 고른 뒤 이 종목이 없는 계좌로 바꾸면 기준이 사라진다.
    const when = chosenWhen === 'avg' && avgPrice == null ? 'price' : chosenWhen;
    // 지정가 칸은 처음 한 번만 현재가로 채운다 — 시세를 따라 움직이면 누르는 순간의 가격이 본 가격과 다르다.
    useEffect(() => {
        if (kind === 'limit' && limitText === null && price != null) {
            setAutoLimit(priceText(price));
            setLimitText(priceText(price));
        }
    }, [kind, limitText, price]);

    // 떠 있는 채로 뒤의 차트나 분석에서 다른 가격을 골랐다. 예약으로 바꿔 둔 방식과 기간, 수량은 두고 가격만 바꾼다. 방향이 다르면 새
    // 주문이다: 고른 것은 "이 가격에 매수"인데 매도 칸에 가격만 넣으면 반대로 나간다.
    useEffect(() => {
        if (!start || applied === start) return;
        isWritten.current = true;
        setApplied(start);
        const picked = priceText(start.price);
        if (side === firstSide && kind === 'reserve' && when === 'price') {
            return setTriggerText(picked);
        }
        if (side !== firstSide) {
            setSide(firstSide);
            setValidDays(null);
            setSplits(1);
        }
        setKind(start.kind);
        if (start.kind === 'limit') return setLimitText(picked);
        setWhen('price');
        setTriggerText(picked);
    }, [start, applied, side, firstSide, kind, when]);

    const label = sideLabel(side);
    const splitting = kind === 'reserve' && when === 'price' && splits > 1;
    const typedQuantity = Number(quantityText) || 0;
    const rows = splitting
        ? (edited ?? splitRows(typedQuantity, Number(triggerText), Number(splitEndText), splits))
        : null;
    const splitBy = [triggerText, splitEndText, splits, when].join('|');
    const wasSplitBy = useRef(splitBy);
    useEffect(() => {
        // 다시 그려진 칸이 직접 고친 회차를 지우지 않는다. 나누는 기준이 바뀔 때만 지운다.
        if (wasSplitBy.current === splitBy) return;
        wasSplitBy.current = splitBy;
        setEdited(null);
    }, [splitBy]);
    // 나눠 걸면 회차의 합이 보내는 수량이다. 수량 칸을 따로 믿으면 확인한 것보다 많이 나갈 수 있다.
    const quantity = rows ? sharesOf(rows) : typedQuantity;
    const split = rows && readSplits(rows, price);
    const tranches = split && split.problem == null ? split.tranches : null;
    const editRow = (index: number, change: Partial<SplitRow>) => {
        const next = rows!.map((r, i) => (i === index ? { ...r, ...change } : r));
        setEdited(next);
        setQuantityText(String(sharesOf(next)));
    };
    // 팔려고 거는 것은 남아 있어야 하는 것(손절, 익절)이라 30일로 시작한다.
    const validDays = chosenDays ?? (side === 'sell' ? 30 : 1);
    const limitPrice = Number(limitText);
    const limitOk = kind !== 'limit' || limitPrice > 0;

    // 팔 수 있는 수량은 봇 몫과 대기 중인 매도를 뺀 것이다. 예약은 나갈 때 서버가 다시 보므로 대기 매도를 빼지 않는다.
    const buyPrice = kind === 'limit' && limitOk ? limitPrice : price;
    // 예약끼리는 서로의 현금을 쓰지 못한다. 먼저 값에 닿은 것이 쓴다.
    const cash =
        account.cash == null ? null : account.cash + (kind === 'reserve' ? 0 : reservedCash);
    // 보유를 못 읽었으면 0주가 아니라 모르는 것이다. 막지 않고, 낼 때 서버가 다시 확인한다.
    const holdingsUnknown = side === 'sell' && account.holdings == null;
    const max =
        side === 'sell'
            ? holdingsUnknown
                ? null
                : Math.max(
                      0,
                      (holding?.manualQuantity ?? 0) - (kind === 'reserve' ? 0 : pendingSell),
                  )
            : buyPrice && cash != null
              ? Math.floor(cash / buyPrice)
              : null;
    // 예약 매수는 현금으로 막지 않는다. 나갈 때의 가격과 현금은 지금 알 수 없다.
    const overMax = max != null && quantity > max && (kind !== 'reserve' || side === 'sell');

    const reading = readReservation({
        when,
        priceText: triggerText,
        pctText,
        up,
        price,
        avgPrice,
        open: quote?.open ?? null,
        previousClose: quote?.previousClose ?? null,
        marketOpen: quote?.marketOpen ?? false,
    });
    const problem =
        kind !== 'limit' && price == null
            ? '시세를 읽지 못했습니다. 지정가로는 주문할 수 있습니다'
            : kind === 'market' && quote?.marketOpen === false
              ? '시장가는 정규장에서만 주문할 수 있습니다'
              : !limitOk
                ? '가격을 입력하세요'
                : kind === 'reserve' && !splitting && reading.problem
                  ? reading.problem
                  : quantity < 1
                    ? '수량을 입력하세요'
                    : overMax
                      ? side === 'buy'
                          ? max > 0
                              ? `${max}주까지 살 수 있습니다`
                              : `현금 ${usd(cash!)}로는 1주를 살 수 없습니다`
                          : max! > 0
                            ? `${max}주까지 팔 수 있습니다`
                            : pendingSell > 0
                              ? '대기 중인 매도 주문이 있어 더 팔 수 없습니다'
                              : (holding?.botQuantity ?? 0) > 0
                                ? '모두 봇의 주식입니다. 포지션 화면에서 청산할 수 있습니다'
                                : '이 계좌에 팔 주식이 없습니다'
                      : (split?.problem ?? null);

    const amountPrice = kind === 'limit' ? limitPrice : kind === 'reserve' ? reading.at : price;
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
    /** 장 시작, 장 마감 예약이 나가는 때. 장중에 건 "장 시작"은 다음 장이다. */
    const timedAt =
        when === 'at_open' && quote?.opensAt
            ? Date.parse(quote.opensAt) + AFTER_OPEN_MS
            : when === 'at_close' && quote?.closesAt
              ? Date.parse(quote.closesAt) - BEFORE_CLOSE_MS
              : null;
    const isTimed = when === 'at_open' || when === 'at_close';
    /** 걸 예약. 나눠 걸면 방향은 회차가 정한다. */
    const planned =
        kind === 'reserve' && !isTimed
            ? tranches
                ? { side, condition: split!.condition }
                : reading.reservation && { side, ...reading.reservation }
            : null;
    const resting = planned != null && restsAtBroker(planned);
    // 닫힌 장에서는 체결되지 않고 거절되거나 기다린다.
    const immediate =
        kind === 'limit' &&
        limitOk &&
        sessionOf(quote) !== 'closed' &&
        fillsNow(side, limitPrice, price);
    /** 언제까지 유효한 주문인가, 시각 예약이면 언제 나가는가. "당일"이 언제인지는 밤에 보면 알 수 없어 시각으로 적는다. */
    const lasts =
        kind === 'limit'
            ? immediate
                ? '바로 체결'
                : '당일 유효'
            : kind !== 'reserve'
              ? null
              : isTimed
                ? timedAt && shortDateTime(timedAt)
                : validDays > 1
                  ? monthText(quote)
                  : quote?.closesAt && !resting
                    ? `${shortDateTime(quote.closesAt)}까지`
                    : '당일 유효';
    const reserved = reading.reservation && {
        side,
        condition: reading.reservation.condition,
        triggerPrice: reading.reservation.triggerPrice?.toString() ?? null,
        triggerBasis: reading.reservation.triggerBasis ?? null,
        triggerPct: reading.reservation.triggerPct?.toString() ?? null,
    };
    const what = `${symbol} ${quantity}주`;
    const inParts = tranches && tranches.length > 1 ? `${tranches.length}번에 나눠 ` : '';
    const summary =
        kind === 'market'
            ? `${what} 시장가 ${label}`
            : kind === 'limit'
              ? `${what} ${usd(limitPrice)} 지정가 ${label}`
              : tranches
                ? // 지정가인지 시장가인지까지 적는다. 확인하는 사이 가격이 회차를 모두 지나치면 손절로 건 것이 익절이 된다.
                  `${resting ? '' : `가격이 ${split!.condition === 'price_gte' ? '오르면' : '내리면'} `}${what} ${inParts}${resting ? '지정가' : '시장가'} ${label}, 평균 ${usd(amount! / quantity)}`
                : !reserved
                  ? ''
                  : resting
                    ? `${what} ${describeReservation(reserved)} ${label}`
                    : `${describeCondition(reserved)} ${what} 시장가 ${label}`;
    const farPrice =
        kind === 'limit' &&
        limitOk &&
        price != null &&
        Math.abs(limitPrice / price - 1) >= FAR_PRICE
            ? `현재가보다 ${Math.round(Math.abs(limitPrice / price - 1) * 100)}% ${
                  limitPrice > price ? '높은' : '낮은'
              } 가격입니다.`
            : null;

    /** 그 가격까지 기다리려고 적은 지정가인가. 장이 닫혀 있으면 같은 가격의 예약으로 바꿀 수 있다. */
    const waits =
        kind === 'limit' &&
        limitOk &&
        price != null &&
        limitPrice !== price &&
        orderStart(side, limitPrice, price).kind === 'limit';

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
    const refresh = () => {
        for (const key of ['accounts', 'manual-orders', 'conditions']) {
            void queryClient.invalidateQueries({ queryKey: [key] });
        }
    };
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
        mutationFn: ({ order }: Pressed) =>
            once(order!, (requestId) => api.placeOrder({ ...order!, requestId })),
        onMutate,
        onSuccess: ({ order, duplicate }, sent) => {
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
        mutationFn: async ({ parts }: Pressed) => {
            // 회차마다 예약 하나. 서로 묶지 않는다(각자 가격에 닿을 때 나간다).
            const created: ConditionalOrder[] = [];
            /** 답을 못 받은 앞의 요청이 이미 건 것. */
            let earlier: ConditionalOrder | null = null;
            for (const { asked, content } of parts!) {
                try {
                    const { order, duplicate } = await once(asked, (requestId) =>
                        api.createCondition({ ...content, requestId }),
                    );
                    created.push(order);
                    if (duplicate) earlier = order;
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
                sent.parts!.map(({ content }) => content.quantity),
            );
            const isWaiting = created.some((o) => o.status === 'active');
            if (failure) {
                // 걸린 회차는 지우고 남은 것만 둔다. 그대로 두면 다시 누를 때 두 번 걸린다.
                const left = sent.rows!.slice(created.length);
                setEdited(left);
                setQuantityText(String(sharesOf(left)));
                if (!isUnknown(failure)) {
                    giveBack({ ...sent.form, edited: left, quantityText: String(sharesOf(left)) });
                }
                const rest = isUnknown(failure)
                    ? '그다음 것은 답을 받지 못해 걸렸을 수 있으니 대기 목록을 확인하세요.'
                    : `나머지는 실패했습니다: ${errorText(failure)}`;
                return tell(
                    {
                        ok: false,
                        open: true,
                        text: `${sent.parts!.length}건 중 ${created.length}건만 예약했습니다. ${told} ${rest}`,
                    },
                    { list: 'open' },
                );
            }
            setTriggerText('');
            setPctText('');
            setSplits(1);
            setSplitEndText('');
            setEdited(null);
            setQuantityText('1');
            tell(
                {
                    ok: true,
                    open: isWaiting,
                    ...(!isWaiting &&
                        sent.form.side === 'buy' && { bought: { broker: account.broker, symbol } }),
                    // 앞에서 건 것이면 그때의 가격으로 걸려 있다. 지금 화면의 가격으로 적으면 안 된다.
                    text: (earlier && created.length === 1
                        ? `앞에서 이미 건 예약입니다. ${symbol} ${earlier.quantity}주 ${describeReservation(earlier)}. ${told}`
                        : `예약했습니다. ${sent.summary}. ${told}`
                    ).trim(),
                },
                { done: true, list: isWaiting ? 'open' : 'history' },
            );
        },
        onError,
        onSettled: refresh,
    });
    const submit = kind === 'reserve' ? reserve : place;
    /** 창을 닫았다 열어도, 앞에서 낸 주문의 답을 아직 기다리는 중이면 그렇다고 말한다. */
    const isWaitingForAnother = useIsMutating({ mutationKey }) > (submit.isPending ? 1 : 0);
    const { armed, press, disarm } = useConfirm(() => {
        const base = { broker: account.broker, symbol, side };
        const pressed = { form, summary, rows };
        if (kind !== 'reserve') {
            const order = { ...base, quantity, ...(kind === 'limit' ? { limitPrice } : {}) };
            return place.mutate({ ...pressed, order });
        }
        const terms = { ...base, ...(isTimed ? {} : { validDays }) };
        const contents: NewReservation[] = tranches
            ? tranches.map((t) => ({
                  ...terms,
                  // 방향은 고친 회차에서 읽는다. 첫 가격 칸은 고치기 전의 것일 수 있다.
                  condition: split!.condition,
                  quantity: t.quantity,
                  triggerPrice: t.price,
              }))
            : [{ ...terms, quantity, ...reading.reservation! }];
        const isFromPct = when === 'now' || when === 'avg';
        reserve.mutate({
            ...pressed,
            parts: contents.map((content) => ({
                content,
                asked: isFromPct ? { ...terms, quantity, when, pctText, up } : content,
            })),
        });
    });
    // 확인하는 사이 가격이 조건 가격을 넘나들면 문장의 "이하"가 "이상"으로 바뀐다 — 그때도 다시 확인받는다.
    // 장이 열리거나 닫히면 같은 예약이 지금 주문되는지 나중에 되는지가 달라진다.
    const rowsKey = JSON.stringify(rows);
    const marketOpen = quote?.marketOpen;
    useEffect(
        () => disarm(),
        [disarm, account.broker, summary, kind, when, validDays, rowsKey, problem, marketOpen],
    );

    /** 호가를 누르면 지금 채우고 있는 가격칸에 넣는다. 가격칸이 없으면 지정가로 바꾼다. */
    const pickPrice = (picked: number) => {
        if (kind === 'reserve' && when === 'price') return setTriggerText(priceText(picked));
        setKind('limit');
        setLimitText(priceText(picked));
    };
    /** 방식을 바꿔도 고르거나 적은 가격은 따라간다. 예약의 가격이 지정가로는 바로 체결될 것이면 두고 간다. */
    const changeKind = (next: Kind) => {
        setKind(next);
        const typedLimit = limitText !== autoLimit ? limitText : null;
        if (next === 'reserve' && typedLimit && !triggerText) setTriggerText(typedLimit);
        const isTaken = !triggerText || fillsNow(side, Number(triggerText), price);
        if (next === 'limit' && !typedLimit && when === 'price' && !isTaken) {
            setLimitText(triggerText);
        }
    };
    const stepPrice = (text: string | null, set: (text: string) => void) => (direction: 1 | -1) => {
        const from = Number(text) || price;
        if (!from) return;
        const step = priceStep(from);
        set(priceText(Math.max(step, from + direction * step)));
    };
    const changeQuantity = (text: string) => {
        setQuantityText(text);
        setEdited(null);
    };
    const setQuantity = (next: number) =>
        changeQuantity(String(Math.max(1, Math.floor(next) || 1)));

    const basisHint =
        when === 'open' || when === 'prev_close'
            ? reading.at != null
                ? `오늘 기준 ${usd(reading.at)}`
                : null
            : (when === 'now' || when === 'avg') && reading.at != null
              ? `조건 가격 ${usd(reading.at)}`
              : isTimed
                ? [
                      timedAt && shortDateTime(timedAt),
                      when === 'at_open' ? '개장 1분 뒤' : '마감 5분 전',
                  ]
                      .filter(Boolean)
                      .join(', ')
                : null;

    const chips = levelsFor(side === 'buy' ? 'buy' : 'target', levels, price);

    const sideChoice = (
        <div className="flex gap-1" role="radiogroup" aria-label="매수, 매도">
            {(['buy', 'sell'] as const).map((s) => (
                <button
                    key={s}
                    type="button"
                    role="radio"
                    aria-checked={side === s}
                    onClick={() => setSide(s)}
                    className={`min-h-11 flex-1 rounded text-sm font-semibold ${
                        side !== s
                            ? 'bg-fill text-neutral-500'
                            : s === 'buy'
                              ? 'bg-green-500/20 text-green-400'
                              : 'bg-red-500/20 text-red-400'
                    }`}
                >
                    {sideLabel(s)}
                </button>
            ))}
        </div>
    );
    const kindChoice = (
        <Choices label="주문 방식" options={KINDS} value={kind} onChange={changeKind} />
    );
    const limitField = kind === 'limit' && (
        <Field name="가격">
            <Stepper
                label="가격"
                decimal
                value={limitText ?? ''}
                onChange={setLimitText}
                onStep={stepPrice(limitText, setLimitText)}
            />
        </Field>
    );
    const whenField = kind === 'reserve' && (
        <Field name="조건">
            <select
                aria-label="예약 조건"
                value={when}
                onChange={(e) => setWhen(e.target.value as When)}
                className="border-line bg-page min-h-11 w-full rounded border px-2 text-sm"
            >
                {WHENS.filter(([value]) => value !== 'avg' || avgPrice != null).map(
                    ([value, text]) => (
                        <option key={value} value={value}>
                            {text}
                        </option>
                    ),
                )}
            </select>
        </Field>
    );
    const triggerField = kind === 'reserve' && when === 'price' && (
        <Field name={splitting ? '첫 가격' : '조건 가격'}>
            <Stepper
                label={splitting ? '첫 가격' : '조건 가격'}
                decimal
                value={triggerText}
                placeholder={price != null ? priceText(price) : undefined}
                onChange={setTriggerText}
                onStep={stepPrice(triggerText, setTriggerText)}
            />
        </Field>
    );
    const byPct = kind === 'reserve' && when !== 'price' && !isTimed;
    const pctField = byPct && (
        <div className="col-span-2 flex items-center gap-1">
            <input
                aria-label="퍼센트"
                inputMode="decimal"
                value={pctText}
                placeholder="3"
                onFocus={(e) => e.target.select()}
                onChange={(e) => setPctText(decimalInput(e.target.value))}
                className="border-line bg-page min-h-11 w-full min-w-0 rounded border px-1 text-center font-mono"
            />
            <span className="text-xs text-neutral-400">%</span>
            <Choices
                label="방향"
                options={[
                    ['down', '내리면'],
                    ['up', '오르면'],
                ]}
                value={up ? 'up' : 'down'}
                onChange={(d) => setUp(d === 'up')}
                className="shrink-0"
            />
        </div>
    );
    const basisLine = kind === 'reserve' && basisHint && (
        <p className="text-2xs col-span-2 text-neutral-400">{basisHint}</p>
    );
    const daysChoice = kind === 'reserve' && !isTimed && (
        <Choices
            label="유효 기간"
            options={[
                [1, '당일'],
                [30, '30일'],
            ]}
            value={validDays}
            onChange={setValidDays}
        />
    );
    const splitFields = kind === 'reserve' && when === 'price' && (
        <div className="col-span-2 flex gap-1">
            <Field name="나눠 걸기" className="min-w-0 flex-1">
                <select
                    aria-label="나눠 걸기"
                    value={splits}
                    onChange={(e) => setSplits(Number(e.target.value))}
                    className="border-line bg-page min-h-11 w-full rounded border px-2 text-xs"
                >
                    {Array.from({ length: MAX_SPLITS }, (_, i) => (
                        <option key={i} value={i + 1}>
                            {i === 0 ? '안 나눔' : `${i + 1}번`}
                        </option>
                    ))}
                </select>
            </Field>
            {splitting && (
                <Field name="마지막 가격" className="min-w-0 flex-1">
                    <SmallInput
                        label="마지막 가격"
                        value={splitEndText}
                        onChange={(text) => setSplitEndText(decimalInput(text))}
                    />
                </Field>
            )}
        </div>
    );
    const rowList = kind === 'reserve' && rows && (
        <ol className="col-span-2 space-y-1" aria-label="회차">
            {rows.map((row, i) => (
                <li key={i} className="flex items-center gap-1 text-xs">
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
    );
    const quantityField = (
        <Field
            name="수량"
            // 옆에 놓을 가격칸이 없으면 한 줄을 다 쓴다.
            className={kind === 'market' || byPct ? 'col-span-2' : undefined}
        >
            <Stepper
                label="수량"
                value={quantityText}
                onChange={changeQuantity}
                onStep={(direction) => setQuantity(quantity + direction)}
            />
        </Field>
    );
    const portions = (
        <div className="col-span-2 flex gap-1">
            {PORTIONS.map((portion) => (
                <button
                    key={portion}
                    type="button"
                    disabled={!max}
                    onClick={() => setQuantity(((max ?? 0) * portion) / 100)}
                    className="bg-fill min-h-11 flex-1 rounded text-xs text-neutral-300 disabled:opacity-40"
                >
                    {portion === 100 ? '최대' : `${portion}%`}
                </button>
            ))}
        </div>
    );
    const facts: Array<[name: string, value: string, className?: string]> = [
        [side === 'buy' ? '매수 가능' : '매도 가능', max == null ? '-' : `${max}주`],
        [kind === 'limit' ? '주문 금액' : '예상 금액', amount ? usd(amount) : '-'],
        ...(tranches ? [['평균 가격', usd(amount! / quantity)] as [string, string]] : []),
        ...(side === 'buy'
            ? [['주문 가능 금액', cash == null ? '-' : usd(cash)] as [string, string]]
            : []),
        ...(cost > 0 && amount != null
            ? [
                  [
                      '예상 손익',
                      `${signedUsd(amount - cost)} (${signed((amount / cost - 1) * 100, 1)}%)`,
                      tone(amount - cost),
                  ] as [string, string, string],
              ]
            : []),
    ];
    const exitText = (at: number) => `${usd(at)} ${signed((at / buyAt! - 1) * 100, 1)}%`;

    return (
        <div>
            <div
                onPointerDownCapture={startWriting}
                onClickCapture={startWriting}
                onChangeCapture={startWriting}
            >
                {chips.length > 0 && (
                    <div
                        className="scrollbar-hide mb-2 flex gap-1.5 overflow-x-auto"
                        role="group"
                        aria-label="분석이 낸 가격"
                    >
                        <LevelChips levels={chips} onPick={pickPrice} />
                    </div>
                )}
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
                            onPick={pickPrice}
                        />
                        <div className="flex min-w-0 flex-col gap-2">
                            {sideChoice}
                            {kindChoice}
                            {limitField}
                            {whenField}
                            {triggerField}
                            {pctField}
                            {basisLine}
                            {daysChoice}
                            {splitFields}
                            {rowList}
                            {quantityField}
                            {portions}
                            <dl className="text-2xs space-y-0.5 text-neutral-400">
                                {facts.map(([name, value, className]) => (
                                    <Line
                                        key={name}
                                        name={name}
                                        value={value}
                                        className={className}
                                    />
                                ))}
                            </dl>
                            {buyAt != null && exits.length > 0 && (
                                <dl className="border-line text-2xs space-y-0.5 border-t pt-2 text-neutral-400">
                                    {/* 살 때 같이 걸리는 것이 아니다. */}
                                    <p className="text-neutral-500">
                                        팔 가격 참고 ({tranches && '평균 '}
                                        {usd(buyAt)} 기준)
                                    </p>
                                    {exits.map((l) => (
                                        <Line
                                            key={`${l.name}:${l.price}`}
                                            name={l.name}
                                            value={exitText(l.price)}
                                        />
                                    ))}
                                </dl>
                            )}
                        </div>
                    </div>
                ) : (
                    <div className="grid grid-cols-2 gap-2">
                        {sideChoice}
                        {kindChoice}
                        {limitField}
                        {whenField}
                        {daysChoice && <Field name="유효 기간">{daysChoice}</Field>}
                        {triggerField}
                        {pctField}
                        {quantityField}
                        {basisLine}
                        {splitFields}
                        {rowList}
                        {portions}
                        <div className="col-span-2">
                            <Facts
                                items={facts.map(
                                    ([name, value, className]): Fact => [
                                        name,
                                        <span key={name} className={className}>
                                            {value}
                                        </span>,
                                    ],
                                )}
                            />
                        </div>
                        {buyAt != null && exits.length > 0 && (
                            <div className="border-line col-span-2 border-t pt-1.5">
                                {/* 살 때 같이 걸리는 것이 아니다. */}
                                <Facts
                                    items={exits.map(
                                        (l): Fact => [`팔 가격 참고, ${l.name}`, exitText(l.price)],
                                    )}
                                />
                            </div>
                        )}
                    </div>
                )}

                {side === 'sell' && (holding?.botQuantity ?? 0) + pendingSell > 0 && (
                    <p className="text-2xs mt-2 text-neutral-500">
                        {[
                            holding?.botQuantity && `봇 ${holding.botQuantity}주`,
                            pendingSell > 0 && `대기 중인 매도 ${pendingSell}주`,
                        ]
                            .filter(Boolean)
                            .join(', ')}
                        를 뺀 수량입니다.
                    </p>
                )}
                {side === 'sell' && reservedSell > 0 && (
                    <p className="text-2xs mt-2 break-keep text-neutral-500">
                        매도 예약 {reservedSell}주가 걸려 있습니다.
                    </p>
                )}
                {holdingsUnknown && (
                    <p className="text-2xs mt-2 text-yellow-500">
                        보유 수량을 확인하지 못했습니다.
                    </p>
                )}
                {side === 'buy' && overCash && !overMax && (
                    <p className="text-2xs mt-2 break-keep text-yellow-500">
                        {kind === 'reserve'
                            ? `지금 현금(${usd(account.cash!)})보다 많습니다.`
                            : '매수 예약이 묶은 현금까지 씁니다. 그 예약은 남은 현금으로 다시 겁니다.'}
                    </p>
                )}
                {/* 머리의 가격은 시간외 가격인데 지켜보는 예약은 그것을 보지 않는다. */}
                {planned && !resting && quote?.extended && (
                    <p className="text-2xs mt-2 text-neutral-500">정규장 가격으로 지켜봅니다.</p>
                )}
            </div>
            {/* 주문 버튼과 그 결과는 늘 보여야 한다. 다른 탭의 매도 / 매수 버튼과 같은 자리에 붙는다. */}
            <div className="border-line bg-card sticky bottom-(--dock) z-10 -mx-3 mt-3 -mb-3 rounded-b-lg border-t px-3 pt-2 pb-3">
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
                {quote?.marketOpen === false && kind !== 'reserve' && (
                    <div className="mb-2 flex flex-wrap items-center justify-end gap-x-2 gap-y-1 text-xs text-neutral-400">
                        {kind === 'limit' && (
                            // 버튼이 둘이면 말은 윗줄에 둔다.
                            <p className={waits ? 'w-full' : 'mr-auto'}>
                                {sessionOf(quote) === 'closed'
                                    ? '장이 닫혀 있어 거절될 수 있습니다.'
                                    : `${SESSION_NAMES[sessionOf(quote)]}이라 거절될 수 있습니다.`}
                            </p>
                        )}
                        {/* 적은 가격을 버리지 않는 쪽이 먼저다. */}
                        {waits && (
                            <button
                                type="button"
                                onClick={() => {
                                    setKind('reserve');
                                    setWhen('price');
                                    setTriggerText(limitText!);
                                }}
                                className={INSTEAD}
                            >
                                {usd(limitPrice)}에 예약
                            </button>
                        )}
                        <button
                            type="button"
                            onClick={() => {
                                setKind('reserve');
                                setWhen('at_open');
                            }}
                            className={INSTEAD}
                        >
                            장 시작에 시장가
                        </button>
                    </div>
                )}
                {farPrice && <p className="text-xs text-yellow-500">{farPrice}</p>}
                <div className="flex items-baseline justify-between gap-2 text-xs">
                    <p className="break-keep text-neutral-300" data-testid="order-summary">
                        {problem ?? `${brokerLabel(account.broker)}에서 ${summary}`}
                    </p>
                    {/* 수량을 잘못 넣은 것은 금액에서 가장 먼저 보인다. */}
                    {!problem && (
                        <p className="shrink-0 text-right text-neutral-400 tabular-nums">
                            {amount != null && (
                                <span className="font-semibold text-neutral-100">
                                    {kind === 'limit' ? '' : '약 '}
                                    {usd(amount)}
                                </span>
                            )}
                            {lasts && (
                                <span className={`block ${immediate ? 'text-yellow-500' : ''}`}>
                                    {lasts}
                                </span>
                            )}
                        </p>
                    )}
                </div>
                {!problem && planned && (
                    <p className="mt-0.5 text-xs break-keep text-neutral-400">
                        {routeText(account.broker, planned, quote)}
                    </p>
                )}
                <button
                    type="button"
                    disabled={problem != null || submit.isPending}
                    onClick={press}
                    className={`mt-2 min-h-12 w-full rounded-lg text-sm font-semibold disabled:opacity-40 ${
                        side === 'buy' ? 'text-on-buy bg-green-500' : 'bg-red-500 text-white'
                    } ${armed ? 'ring-ink ring-2' : ''}`}
                >
                    {submit.isPending
                        ? `${kind === 'reserve' ? '예약' : '주문'} 중…`
                        : `${armed ? `한 번 더 누르면 ${brokerLabel(account.broker)}에서 ` : ''}${label}${
                              kind === 'reserve' ? ' 예약' : ''
                          }`}
                </button>
            </div>
        </div>
    );
}

const sharesOf = (rows: SplitRow[]) => rows.reduce((sum, r) => sum + (Number(r.quantity) || 0), 0);

const INSTEAD = 'bg-fill-strong min-h-11 shrink-0 rounded px-3 text-neutral-100';

function Field({
    name,
    className,
    children,
}: {
    name: string;
    className?: string;
    children: React.ReactNode;
}) {
    return (
        <div className={className}>
            <p className="text-2xs mb-0.5 text-neutral-500">{name}</p>
            {children}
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
            className={`border-line bg-page min-h-11 rounded border px-1 text-center font-mono ${className}`}
        />
    );
}

function Line({
    name,
    value,
    className = 'text-neutral-200',
}: {
    name: string;
    value: string;
    className?: string;
}) {
    return (
        <div className="flex justify-between gap-2">
            <dt>{name}</dt>
            <dd className={`text-right font-mono ${className}`}>{value}</dd>
        </div>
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
