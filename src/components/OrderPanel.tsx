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
import { CARD } from '@/components/Panel';
import { SheetHead } from '@/components/Sheet';
import { BasisChoice, PercentChips } from '@/components/PercentChips';
import { LevelChips } from '@/components/PriceLadder';
import { Chip, ChipRow, Choices, Row, Stepper } from '@/components/Stepper';
import type { ToastMessage } from '@/components/Toast';
import { once } from '@/lib/once';
import { planOrder } from '@/lib/order-plan';
import { sendingKey } from '@/lib/query-client';
import { putOrder, putReservation, refreshMine, TRADING } from '@/lib/refresh';
import { useBasis } from '@/lib/useBasis';
import { useConfirm } from '@/lib/useConfirm';
import {
    absentText,
    AFTER_OPEN_MS,
    decimalInput,
    describeCondition,
    describeReservation,
    errorText,
    exitHints,
    integerInput,
    isNoAnswer,
    isUnknown,
    levelsFor,
    MAX_SPLITS,
    monthText,
    myShare,
    orderStatus,
    priceStep,
    priceText,
    readPrice,
    readReservation,
    readSplits,
    reasonText,
    reservedTexts,
    restsAtBroker,
    routeText,
    sessionOf,
    shortDateTime,
    sideLabel,
    signed,
    signedUsd,
    splitRows,
    tone,
    usd,
    type OrderStart,
    type PriceReading,
    type Side,
    type SplitRow,
    type When,
} from '@/lib/trade';

/** 지정가가 현재가에서 이만큼 떨어져 있으면 잘못 친 가격일 수 있어 노란색으로 적는다. */
const FAR_PRICE = 0.1;

type Kind = 'market' | 'limit';
const KINDS = [
    ['market', '시장가'],
    ['limit', '지정가'],
] as const;
/** 가격 하나로 정할 수 없는 것. 드물게 쓰므로 따로 둔다. */
type Special = 'split' | When;
const SPECIALS: ReadonlyArray<readonly [Special, string]> = [
    ['split', '나눠 걸기'],
    ['open', '시가 대비 %'],
    ['prev_close', '전일 종가 대비 %'],
    ['at_open', '정규장 시작'],
    ['at_close', '정규장 마감 직전'],
];
const HOW_TONES: Record<string, string> = { 손절: 'text-red-400', 익절: 'text-green-400' };
const PORTIONS = [10, 25, 50, 100];
/** 기준(현재가, 평단)에서 몇 %. 기다리는 쪽이 먼저다: 매도는 익절 다음에 손절, 매수는 싸게 사기 다음에 돌파. */
const PERCENTS = {
    buy: [-1, -2, -3, -5, -10, -20, 3, 5],
    sell: [1, 2, 3, 5, 10, 20, -3, -5, -10],
} as const;
/** 서버가 장 마감 예약을 내는 때(`api/cron/conditions.ts`). */
const BEFORE_CLOSE_MS = 5 * 60_000;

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
    quantityText: string;
    pctText: string;
    up: boolean;
    /**
     * 고른 유효 기간. 방식마다 따로고, 방향을 바꾸거나 주문이 나가면 잊는다: 앞에서 고른 "오늘만"이 다음 손절에 옮아 가면 오늘 밤에 손절이
     * 사라진다.
     */
    days: Partial<Record<PriceReading | Special, number>>;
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
    const [atText, setAtText] = useState(
        () => first.atText ?? (start ? priceText(start.price) : null),
    );
    const [autoText, setAutoText] = useState(first.autoText ?? null);
    const [reads, setReads] = useState(first.reads ?? start?.reads ?? null);
    const [quantityText, setQuantityText] = useState(first.quantityText ?? '1');
    const [pctText, setPctText] = useState(first.pctText ?? '');
    const [up, setUp] = useState(first.up ?? false);
    const [days, setDays] = useState(first.days ?? {});
    const [splits, setSplits] = useState(first.splits ?? 2);
    const [splitEndText, setSplitEndText] = useState(first.splitEndText ?? '');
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
            quantityText,
            pctText,
            up,
            days,
            splits,
            splitEndText,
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
            quantityText,
            pctText,
            up,
            days,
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
    // 가격칸은 처음 한 번만 현재가로 채운다 — 시세를 따라 움직이면 누르는 순간의 가격이 본 가격과 다르다.
    useEffect(() => {
        if (kind === 'limit' && atText === null && price != null) {
            setAutoText(priceText(price));
            setAtText(priceText(price));
            setReads('limit');
        }
    }, [kind, atText, price]);
    // 시세를 모르는 채로 적었으면 처음 받은 시세로 읽는다.
    useEffect(() => {
        if (reads === null) setReads(readPrice(side, Number(atText), price));
    }, [reads, side, atText, price]);

    // 떠 있는 채로 뒤의 차트나 분석에서 다른 가격을 골랐다. 나눠 거는 중이면 첫 가격만 바꾼다. 방향이 다르면 새 주문이다: 고른 것은 "이
    // 가격에 매수"인데 매도 칸에 가격만 넣으면 반대로 나간다.
    useEffect(() => {
        if (!start || applied === start) return;
        isWritten.current = true;
        setApplied(start);
        setKind('limit');
        setAtText(priceText(start.price));
        setAutoText(null);
        setReads(start.reads);
        if (side === firstSide && special === 'split') return;
        setSpecial(null);
        if (side === firstSide) return;
        setSide(firstSide);
        setDays({});
    }, [start, applied, side, firstSide, special]);

    const label = sideLabel(side);
    const at = Number(atText) || 0;
    const splitting = special === 'split';
    /** 나눠 걸기의 첫 가격. 저절로 채워 둔 현재가는 고른 것이 아니다. */
    const firstText = atText === autoText ? '' : (atText ?? '');
    const typedQuantity = Number(quantityText) || 0;
    const rows = splitting
        ? (edited ?? splitRows(typedQuantity, Number(firstText), Number(splitEndText), splits))
        : null;
    const splitBy = [firstText, splitEndText, splits, special].join('|');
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

    const reading =
        special && special !== 'split'
            ? readReservation({
                  when: special,
                  pctText,
                  up,
                  price,
                  open: quote?.open ?? null,
                  previousClose: quote?.previousClose ?? null,
                  marketOpen: quote?.marketOpen ?? false,
              })
            : null;
    const reservation = plan ? plan.reservation : (reading?.reservation ?? null);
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
        plan?.problem ??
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
    /** 장 시작, 장 마감 예약이 나가는 때. 장중에 건 "장 시작"은 다음 장이다. */
    const timedAt =
        special === 'at_open' && quote?.opensAt
            ? Date.parse(quote.opensAt) + AFTER_OPEN_MS
            : special === 'at_close' && quote?.closesAt
              ? Date.parse(quote.closesAt) - BEFORE_CLOSE_MS
              : null;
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
    /** 언제까지 유효한 주문인가, 시각 예약이면 언제 나가는가. "당일"이 언제인지는 밤에 보면 알 수 없어 시각으로 적는다. */
    const lasts = isTimed
        ? timedAt && shortDateTime(timedAt)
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
    /** 버튼 위의 아랫줄: 언제까지, 어디로 어떻게, 현금 사정. 어떻게 나가는지는 적은 가격 아래에도 있다. */
    const notes = [
        lasts,
        planned && routeText(account.broker, planned, quote),
        isStop && absentText(account.broker),
        // 머리의 가격은 시간외 가격인데 지켜보는 예약은 그것을 보지 않는다.
        (isStop || (planned && !resting)) && quote?.extended && '정규장 가격으로 지켜봅니다.',
        cashNote,
    ]
        .filter(Boolean)
        .join(', ')
        .replaceAll('., ', '. ');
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
    const action = plan?.action ?? `${label} 예약`;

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
            // 앞에서 건 것은 그때의 가격과 조건으로 걸려 있다. 지금 화면의 말로 적으면 안 된다.
            const [first] = earlier;
            const said =
                first && created.length === 1
                    ? `앞에서 이미 건 예약입니다. ${symbol} ${first.quantity}주 ${describeReservation(first)}.`
                    : `예약했습니다. ${sent.summary}.${first ? ` ${earlier.length}건은 앞에서 이미 건 것입니다(${earlier.map(describeReservation).join(', ')}).` : ''}`;
            // 다음 주문은 처음부터다. 가격칸은 지금 가격으로 다시 채워진다.
            setSpecial(null);
            setAtText(null);
            setReads(null);
            setPctText('');
            setSplits(2);
            setSplitEndText('');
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
            asked: { ...base, quantity, kind, ...(kind === 'limit' && { at, readAs, chosenDays }) },
        }),
    };
    const { armed, press } = useConfirm(
        () => (isReserved ? reserve : place).mutate({ form, summary, rows, ...request }),
        // 확인하는 사이 나가는 것이 달라지면 다시 확인받는다: 시세가 적은 가격을 지나쳤다, 장이 열려 예약이던 것이 지금 나간다.
        JSON.stringify([request, summary, action, plan?.name, plan?.text, problem]),
    );

    /** 가격을 새로 적거나 골랐다. 지금 시세로 무엇인지 읽는다. */
    const writePrice = (text: string, read = readPrice(side, Number(text), price)) => {
        setAtText(text);
        setAutoText(null);
        setReads(read);
    };
    /** 가격을 골랐다. 나눠 거는 중이면 첫 가격이고, 아니면 지정가칸에 넣는다. */
    const pickPrice = (text: string, read?: PriceReading) => {
        setKind('limit');
        if (!splitting) setSpecial(null);
        writePrice(text, read);
    };
    /** 호가를 누르면 늘 그 가격의 지정가다. 싼 종목은 바로 옆 호가도 1%가 넘게 떨어져 있다. */
    const pickFromBook = (picked: number) => pickPrice(priceText(picked), 'limit');
    /**
     * +, −는 가격을 조금 옮길 뿐이라 읽은 대로 둔다. 현재가를 넘어가도 그렇다: 손절선을 옮기던 손가락이 "지금 팔기"로 바뀐 버튼을 누르면 안
     * 된다. 손절일 수 없는 가격이면 막고, 옆에서 지정가로 바꾸게 한다.
     */
    const writeStep = (text: string) => writePrice(text, reads ?? undefined);
    const changeKind = (next: Kind) => {
        setKind(next);
        // 저절로 채운 가격은 다시 고를 때 지금 가격으로 채운다. 직접 적은 가격은 둔다.
        if (atText === autoText) setAtText(null);
    };
    const changeSide = (next: Side) => {
        setSide(next);
        setDays({});
        setReads(atText === autoText ? 'limit' : readPrice(next, at, price));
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
        special === 'open' || special === 'prev_close'
            ? reading?.at != null && `오늘 기준 ${usd(reading.at)}`
            : special &&
              isTimed &&
              [
                  timedAt && shortDateTime(timedAt),
                  special === 'at_open' ? '개장 1분 뒤' : '마감 5분 전',
              ]
                  .filter(Boolean)
                  .join(', ');

    const chips = levelsFor(side === 'buy' ? 'buy' : 'target', levels, price);
    // 얼마에 팔지는 익절과 같은 물음이다. 거기서 고른 기준을 같이 쓴다.
    const [chosenBasis, setBasis] = useBasis(side === 'sell' ? 'target' : 'buy');
    const basis = avgPrice == null ? 'now' : chosenBasis;
    const percentFrom = basis === 'avg' ? avgPrice : price;
    /** 가격칸이 있는가. 시장가에서 배지를 누르면 그 가격의 지정가가 된다. */
    const hasPrice = plan != null || splitting;
    /** 지금 가격칸에 적혀 있는 것. 시장가면 없다. */
    const typedPrice = splitting ? firstText : plan && kind === 'limit' ? atText : null;
    const changePct = (quote?.extended ?? quote)?.changePct;
    /** 적은 가격이 지금 가격에서 얼마나 떨어져 있는가. 잘못 친 가격은 여기서 먼저 보인다. */
    const awayText = (value: number) =>
        !(value > 0) || price == null
            ? null
            : value === price
              ? '현재가'
              : `현재가에서 ${signed((value / price - 1) * 100, 1)}%`;

    /** 창에서는 바탕 위의 상자, 호가창 옆에서는 줄로 나눈 칸이다. */
    const area = `flex flex-col gap-2 ${book ? 'border-line mt-1 border-t pt-3' : CARD}`;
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
    const specialChoice = special && (
        <div className="flex items-center gap-1">
            <div className="min-w-0 flex-1">
                <Select
                    label="다른 방식"
                    value={special}
                    onChange={(value) => setSpecial(value as Special)}
                >
                    {SPECIALS.map(([value, text]) => (
                        <option key={value} value={value}>
                            {text}
                        </option>
                    ))}
                </Select>
            </div>
            <button
                type="button"
                aria-label="시장가나 지정가로 돌아가기"
                onClick={() => setSpecial(null)}
                className="min-h-11 w-11 shrink-0 text-neutral-400"
            >
                ✕
            </button>
        </div>
    );
    /** 가격칸 하나: 지정가의 가격이나, 나눠 걸기의 첫 가격. */
    const priceRow = (name: string, value: string) => (
        <Row
            name={name}
            hint={
                <span
                    className={
                        price != null && Math.abs(Number(value) / price - 1) >= FAR_PRICE
                            ? 'text-yellow-500'
                            : ''
                    }
                >
                    {awayText(Number(value))}
                </span>
            }
        >
            <Stepper
                label={name}
                decimal
                value={value}
                placeholder={price != null ? priceText(price) : undefined}
                onChange={writePrice}
                onStep={stepPrice(value, writeStep)}
            />
        </Row>
    );
    const pctInput = (
        <div className="flex flex-wrap items-center gap-1">
            <div className="flex min-w-16 flex-1 items-center gap-1">
                <SmallInput
                    label="퍼센트"
                    value={pctText}
                    placeholder="3"
                    onChange={(text) => setPctText(decimalInput(text))}
                />
                <span className="text-xs text-neutral-400">%</span>
            </div>
            <Choices
                label="방향"
                options={[
                    ['down', '내리면'],
                    ['up', '오르면'],
                ]}
                value={up ? 'up' : 'down'}
                onChange={(d) => setUp(d === 'up')}
                className="grow"
            />
        </div>
    );
    const daysChoice = (small: boolean) => (
        <Choices
            small={small}
            label="유효 기간"
            options={[
                [1, quote && sessionOf(quote) === 'closed' ? '하루만' : '오늘만'],
                [30, '30일'],
            ]}
            value={chosenDays}
            onChange={(value) => setDays({ ...days, [daysOf]: value })}
        />
    );
    /**
     * 누르면 어떻게 되는가. 적은 가격을 보고 앱이 정한 것이라, 아니면 여기서 한 번에 바꾼다. 시세가 움직이면 말이 길어지고 바꾸는 줄이 생기고
     * 사라진다. 그 자리를 미리 비워 둔다: 아래의 +, −가 손가락 밑에서 밀려난다.
     */
    const how = plan && (plan.name || kind === 'limit') && (
        <div
            className={`border-line flex border-t pt-1.5 ${book ? 'flex-col gap-1.5' : '-mb-1.5 items-center justify-between gap-3'}`}
        >
            <div className={`flex min-h-12 min-w-0 flex-col ${book ? '' : 'justify-center'}`}>
                <p className="text-xs break-keep text-neutral-200" data-testid="order-how">
                    <b className={`font-semibold ${HOW_TONES[plan.name] ?? 'text-ink'}`}>
                        {plan.name}
                    </b>{' '}
                    {plan.text}
                </p>
                {plan.flip && (
                    <button
                        type="button"
                        onClick={() => setReads(plan.flip!.to)}
                        className="text-2xs relative self-start text-blue-400 before:absolute before:-inset-x-2 before:-inset-y-3.5"
                    >
                        {plan.flip.text} <span aria-hidden>›</span>
                    </button>
                )}
            </div>
            {kind === 'limit' && daysChoice(!book)}
        </div>
    );
    const priceArea = (
        // 호가창 옆에서는 바로 위가 방향이다. 줄로 가르지 않는다.
        <section className={book ? 'flex flex-col gap-2' : area}>
            {specialChoice || (
                <Choices label="주문 방식" options={KINDS} value={kind} onChange={changeKind} />
            )}
            {plan && kind === 'limit' && priceRow('가격', atText ?? '')}
            {splitting && priceRow('첫 가격', firstText)}
            {(special === 'open' || special === 'prev_close') && pctInput}
            {basisHint && (
                <p className="text-2xs text-right break-keep text-neutral-500 tabular-nums">
                    {basisHint}
                </p>
            )}
            {percentFrom != null && hasPrice && (
                <ChipRow
                    // 방향을 바꾸면 다른 배지들이다. 넘겨 둔 자리를 물려받지 않는다.
                    key={side}
                    label="몇 %인 가격"
                    value={typedPrice}
                    lead={
                        <BasisChoice
                            label="% 기준"
                            value={basis}
                            hasAvg={avgPrice != null}
                            onChange={setBasis}
                        />
                    }
                >
                    <PercentChips
                        basis={basis}
                        from={percentFrom}
                        percents={PERCENTS[side]}
                        text={typedPrice}
                        onPick={pickPrice}
                    />
                </ChipRow>
            )}
            {chips.length > 0 && hasPrice && (
                <ChipRow label="분석이 낸 가격" value={typedPrice}>
                    <LevelChips
                        levels={chips}
                        onPick={(picked) => pickPrice(priceText(picked))}
                        chosen={typedPrice == null ? null : Number(typedPrice)}
                    />
                </ChipRow>
            )}
            {how}
        </section>
    );
    const quantityArea = (
        <section className={area}>
            <Row
                name="수량"
                hint={
                    side === 'buy'
                        ? cash == null
                            ? '현금 조회 실패'
                            : // 예약이 묶은 돈까지 넣으면 계좌의 현금보다 많다. 같은 이름으로 다른 금액을 적지 않는다.
                              `${cash === account.cash ? '현금' : '주문 가능'} ${usd(cash)}`
                        : avgPrice != null && `평단 ${usd(avgPrice)}`
                }
            >
                <Stepper
                    label="수량"
                    value={quantityText}
                    onChange={changeQuantity}
                    onStep={(direction) => setQuantity(quantity + direction)}
                />
            </Row>
            <div className="-my-1.5 flex flex-wrap gap-x-1.5">
                {PORTIONS.map((portion) => (
                    <Chip
                        key={portion}
                        disabled={!max}
                        active={portion === 100 ? !!max && quantity === max : undefined}
                        onClick={() => setQuantity(((max ?? 0) * portion) / 100)}
                        className={portion === 100 ? 'flex-[2] basis-24' : 'flex-1'}
                    >
                        {portion === 100 ? `최대${max == null ? '' : ` ${max}주`}` : `${portion}%`}
                    </Chip>
                ))}
            </div>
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
    const reserveArea = special && !isTimed && (
        <section className={area}>
            {/* 둘이 나란히 들어가지 않는 폭이면 위아래로 놓는다. */}
            <div className="flex flex-wrap gap-x-3 gap-y-2">
                <Field name="유효 기간">{daysChoice(false)}</Field>
                {splitting && (
                    <Field name="횟수">
                        <Select
                            label="횟수"
                            value={splits}
                            onChange={(value) => setSplits(Number(value))}
                        >
                            {Array.from({ length: MAX_SPLITS - 1 }, (_, i) => (
                                <option key={i} value={i + 2}>
                                    {i + 2}번
                                </option>
                            ))}
                        </Select>
                    </Field>
                )}
            </div>
            {splitting && (
                <Row name="마지막 가격" hint={awayText(Number(splitEndText))}>
                    <Stepper
                        label="마지막 가격"
                        decimal
                        value={splitEndText}
                        onChange={setSplitEndText}
                        onStep={stepPrice(splitEndText || firstText, setSplitEndText)}
                    />
                </Row>
            )}
            {rows && (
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
            )}
        </section>
    );
    const areas = (
        <>
            {priceArea}
            {quantityArea}
            {reserveArea}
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
            {!special && (
                // 드물게 쓰는 것이라 작게 둔다. 고르는 칸이 글자를 덮고 있어 누르면 바로 목록이 뜬다.
                <label className="text-2xs relative -my-1 flex min-h-11 items-center px-1 text-neutral-500 focus-within:text-neutral-200">
                    나눠 걸기, 시가나 장 마감 기준 <span aria-hidden>&nbsp;›</span>
                    <select
                        aria-label="다른 방식"
                        value=""
                        onChange={(e) => setSpecial(e.target.value as Special)}
                        className="absolute inset-0 w-full opacity-0"
                    >
                        <option value="" disabled hidden />
                        {SPECIALS.map(([value, text]) => (
                            <option key={value} value={value}>
                                {text}
                            </option>
                        ))}
                    </select>
                </label>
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
                        <SheetHead>
                            <div className="flex items-center gap-3">
                                <div className="w-36 shrink-0">{sideChoice}</div>
                                {/* 뒤의 종목 머리는 자판이 올라오면 가려진다. 어느 계좌의 무엇인지 창에도 늘 있어야 한다. */}
                                <div className="min-w-0 tabular-nums">
                                    <p className="text-2xs truncate text-neutral-500">
                                        {brokerLabel(account.broker)} {symbol}
                                    </p>
                                    <p className="truncate text-sm font-semibold">
                                        {price != null && usd(price)}{' '}
                                        {changePct != null && (
                                            <span
                                                className={`text-xs font-normal ${tone(changePct)}`}
                                            >
                                                {signed(changePct)}%
                                            </span>
                                        )}
                                    </p>
                                </div>
                            </div>
                        </SheetHead>
                        {areas}
                    </div>
                )}
            </div>
            {/* 주문 버튼과 그 결과는 늘 보여야 한다. 다른 탭의 매도 / 매수 버튼과 같은 자리에 붙는다. */}
            <div
                className={`border-line bg-card sticky bottom-(--dock) z-10 -mx-3 mt-2 -mb-3 border-t px-3 pt-2.5 pb-3 ${book ? 'rounded-b-lg' : ''}`}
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
                {/* 폭이 아주 좁으면 주문이 늘 두 줄이라 그 자리를 비워 둔다. */}
                <div className="flex min-h-5.75 items-start justify-between gap-3 max-[22rem]:min-h-9.75">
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
                <div
                    className={`text-2xs flex items-start justify-between gap-3 ${isWordy ? 'min-h-9' : 'min-h-4.5'}`}
                >
                    <p
                        className={`min-w-0 break-keep ${cashNote ? 'text-yellow-500' : 'text-neutral-500'}`}
                        data-testid="order-notes"
                    >
                        {!problem && notes}
                    </p>
                    {!problem && amount != null && cost > 0 && (
                        <p className={`shrink-0 tabular-nums ${tone(amount - cost)}`}>
                            {signedUsd(amount - cost)} ({signed((amount / cost - 1) * 100, 1)}%)
                        </p>
                    )}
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
                        : `${armed ? `한 번 더 누르면 ${brokerLabel(account.broker)}에서 ` : ''}${action}`}
                </button>
            </div>
        </div>
    );
}

const sharesOf = (rows: SplitRow[]) => rows.reduce((sum, r) => sum + (Number(r.quantity) || 0), 0);

function Field({ name, children }: { name: string; children: React.ReactNode }) {
    return (
        <div className="min-w-22 flex-1">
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
            className={`border-line-strong bg-card text-ink min-h-11 rounded-lg border px-1 text-center font-mono ${className}`}
        />
    );
}

/** 여럿 가운데 하나를 목록에서 고른다. */
function Select({
    label,
    value,
    onChange,
    children,
}: {
    label: string;
    value: string | number;
    onChange: (value: string) => void;
    children: React.ReactNode;
}) {
    return (
        <select
            aria-label={label}
            value={value}
            onChange={(e) => onChange(e.target.value)}
            className="border-line-strong bg-card text-ink min-h-11 w-full rounded-lg border px-2 text-sm"
        >
            {children}
        </select>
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
