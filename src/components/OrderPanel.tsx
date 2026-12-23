import { useEffect, useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
    api,
    brokerLabel,
    type Account,
    type AccountHolding,
    type ChartData,
    type ManualOrder,
    type Quote,
} from '@/lib/api';
import { OrderBook } from '@/components/OrderBook';
import { LevelChips } from '@/components/PriceLadder';
import { Choices, Stepper } from '@/components/Stepper';
import { useConfirm } from '@/lib/useConfirm';
import {
    decimalInput,
    describeCondition,
    errorText,
    exitHints,
    fillsNow,
    integerInput,
    isNoAnswer,
    levelsFor,
    MAX_SPLITS,
    myShare,
    orderStart,
    orderStatus,
    priceStep,
    priceText,
    readReservation,
    readSplits,
    reasonText,
    SESSION_NAMES,
    sessionOf,
    shortDate,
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
const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
/** 서버가 장 시작과 장 마감 예약을 내는 때(`api/cron/conditions.ts`). */
const AFTER_OPEN_MS = MINUTE_MS;
const BEFORE_CLOSE_MS = 5 * MINUTE_MS;

/**
 * 호가창과 주문칸. 호가를 누르면 그 가격의 지정가 주문이 되고, 같은 버튼을 두 번 눌러 낸다.
 *
 * 주문 내용이 바뀌면 확인 단계를 푼다 — 확인한 것과 다른 주문이 나가면 안 된다. 종목이 바뀌면 부모가 `key`로 새로 만든다.
 */
export function OrderPanel({
    account,
    symbol,
    holding,
    pendingSell,
    reservedSell = 0,
    quote,
    firstSide = 'buy',
    onPlaced,
    onShowOpen,
    onSetExits,
    levels = [],
    start = null,
}: {
    account: Account;
    symbol: string;
    holding: AccountHolding | undefined;
    /** 대기 중인 매도 주문이 묶고 있는 수량. */
    pendingSell: number;
    /** 걸어 둔 매도 예약의 수량 합. */
    reservedSell?: number;
    quote: Quote | undefined;
    /** 처음에 고른 쪽. */
    firstSide?: Side;
    /** 주문이나 예약을 냈다. `open`이면 대기 목록에 남아 있다. 결과가 거절일 수도 있다. */
    onPlaced: (open: boolean, result: Notice) => void;
    /** 대기 목록으로 간다. */
    onShowOpen?: () => void;
    /** 방금 산 주식의 손절, 익절을 거는 창을 연다. */
    onSetExits?: () => void;
    /** 분석이 낸 가격. 누르면 주문 가격이 된다. */
    levels?: ChartData['levels'];
    /** 차트나 분석에서 가격을 골라 들어왔으면 그 가격으로 시작한다. */
    start?: OrderStart | null;
}) {
    const queryClient = useQueryClient();
    const [side, setSide] = useState(firstSide);
    const [chosenKind, setKind] = useState<Kind | null>(start?.kind ?? null);
    // 시장가는 정규장에서만 낼 수 있다. 처음 받은 시세로 지금 낼 수 있는 쪽을 골라 두고, 그 뒤로는 저절로 바꾸지 않는다 —
    // 가격을 적는 사이 장이 열려 지정가가 시장가로 바뀌면, 같은 버튼이 다른 주문을 낸다.
    const kind: Kind = chosenKind ?? 'market';
    useEffect(() => {
        if (chosenKind === null && quote) setKind(quote.marketOpen ? 'market' : 'limit');
    }, [chosenKind, quote]);
    const startText = (kind: OrderStart['kind']) =>
        start?.kind === kind ? priceText(start.price) : null;
    const [limitText, setLimitText] = useState(() => startText('limit'));
    const [quantityText, setQuantityText] = useState('1');
    const [chosenWhen, setWhen] = useState<When>('price');
    const [triggerText, setTriggerText] = useState(() => startText('reserve') ?? '');
    const [pctText, setPctText] = useState('');
    const [up, setUp] = useState(false);
    const [chosenDays, setValidDays] = useState<number | null>(null);
    const [splits, setSplits] = useState(1);
    const [splitEndText, setSplitEndText] = useState('');
    // 회차를 직접 고친 것. 첫 가격, 마지막 가격, 횟수, 수량을 바꾸면 다시 고르게 나눈다.
    const [edited, setEdited] = useState<SplitRow[] | null>(null);
    const [notice, setNotice] = useState<Notice | null>(null);

    // 다른 계좌의 현금과 보유로 정한 수량이다. 그대로 두면 "최대"로 고른 수량이 새 계좌의 주문이 된다.
    useEffect(() => {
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
            setLimitText(priceText(price));
        }
    }, [kind, limitText, price]);

    const label = sideLabel(side);
    const splitting = kind === 'reserve' && when === 'price' && splits > 1;
    const typedQuantity = Number(quantityText) || 0;
    const rows = splitting
        ? (edited ?? splitRows(typedQuantity, Number(triggerText), Number(splitEndText), splits))
        : null;
    useEffect(() => setEdited(null), [triggerText, splitEndText, splits, when]);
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
            : buyPrice && account.cash != null
              ? Math.floor(account.cash / buyPrice)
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
                              : `현금 ${usd(account.cash!)}로는 1주를 살 수 없습니다`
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
    const exits = exitHints(levels, buyAt);
    const overCash = amount != null && account.cash != null && amount > account.cash;
    /** 장 시작, 장 마감 예약이 나가는 때. 장중에 건 "장 시작"은 다음 장이다. */
    const timedAt =
        when === 'at_open' && quote?.opensAt
            ? Date.parse(quote.opensAt) + AFTER_OPEN_MS
            : when === 'at_close' && quote?.closesAt
              ? Date.parse(quote.closesAt) - BEFORE_CLOSE_MS
              : null;
    const isTimed = when === 'at_open' || when === 'at_close';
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
                  ? `${shortDate(Date.now() + validDays * DAY_MS)}까지`
                  : quote?.closesAt
                    ? `${shortDateTime(quote.closesAt)}까지`
                    : '당일 유효';
    const conditionText = reading.reservation
        ? describeCondition({
              condition: reading.reservation.condition,
              triggerPrice: reading.reservation.triggerPrice?.toString() ?? null,
              triggerBasis: reading.reservation.triggerBasis ?? null,
              triggerPct: reading.reservation.triggerPct?.toString() ?? null,
          })
        : '';
    const summary =
        kind === 'market'
            ? `${symbol} ${quantity}주 시장가 ${label}`
            : kind === 'limit'
              ? `${symbol} ${quantity}주 ${usd(limitPrice)} 지정가 ${label}`
              : tranches
                ? // 방향까지 적는다. 확인하는 사이 가격이 회차를 모두 지나치면 손절로 건 것이 익절이 된다.
                  `가격이 ${split!.condition === 'price_gte' ? '오르면' : '내리면'} ${symbol} ${quantity}주 ${tranches.length > 1 ? `${tranches.length}번에 나눠 ` : ''}${label}, 평균 ${usd(amount! / quantity)}`
                : `${conditionText} ${symbol} ${quantity}주 시장가 ${label}`;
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
    const clearNotice = () => {
        if (notice?.ok) setNotice(null);
    };

    // 이 주문의 번호. 답을 받지 못했으면 그대로 두어, 다시 눌러도 서버가 같은 주문을 또 내지 않는다.
    const requestId = useRef<string | null>(null);
    useEffect(() => {
        requestId.current = null;
    }, [account.broker, summary, kind]);

    const place = useMutation({
        mutationFn: () =>
            api.placeOrder({
                broker: account.broker,
                symbol,
                side,
                quantity,
                ...(kind === 'limit' ? { limitPrice } : {}),
                requestId: (requestId.current ??= crypto.randomUUID()),
            }),
        onMutate: () => setNotice(null),
        onSuccess: ({ order, duplicate }) => {
            requestId.current = null;
            const result = describeResult(order);
            if (duplicate) {
                // 답을 못 받은 앞의 주문이다. 이번에 새로 나간 것처럼 말하면 한 번 더 산 줄 안다.
                return setNotice({
                    ...result,
                    text: `앞에서 이미 나간 주문입니다. ${result.text}`,
                });
            }
            setNotice(result);
            setQuantityText('1');
            setEdited(null);
            onPlaced(order.resolvedAt == null && order.status !== 'filled', result);
        },
        onError: (err) => {
            if (!isNoAnswer(err)) {
                requestId.current = null;
                return setNotice({ ok: false, text: errorText(err) });
            }
            setNotice({
                ok: false,
                open: true,
                text: '답을 받지 못했습니다. 주문이 나갔을 수 있으니 대기와 내역을 확인하세요. 같은 주문은 다시 눌러도 한 번만 나갑니다.',
            });
        },
        onSettled: () => {
            // 다 팔면 서버가 걸어 둔 손절, 익절도 취소한다.
            for (const key of ['accounts', 'manual-orders', 'conditions']) {
                void queryClient.invalidateQueries({ queryKey: [key] });
            }
        },
    });

    const reserve = useMutation({
        mutationFn: async () => {
            const base = {
                broker: account.broker,
                symbol,
                side,
                ...(isTimed ? {} : { validDays }),
            };
            if (!tranches) {
                await api.createCondition({ ...base, quantity, ...reading.reservation! });
                return;
            }
            // 회차마다 예약 하나. 서로 묶지 않는다(각자 가격에 닿을 때 나간다).
            let done = 0;
            try {
                for (const t of tranches) {
                    await api.createCondition({
                        ...base,
                        // 방향은 고친 회차에서 읽는다. 첫 가격 칸은 고치기 전의 것일 수 있다.
                        condition: split!.condition,
                        quantity: t.quantity,
                        triggerPrice: t.price,
                    });
                    done++;
                }
            } catch (err) {
                if (done === 0) throw err;
                // 걸린 회차는 지우고 남은 것만 둔다. 그대로 두면 다시 누를 때 두 번 걸린다.
                const left = rows!.slice(done);
                setEdited(left);
                setQuantityText(String(sharesOf(left)));
                const rest = isNoAnswer(err)
                    ? '그다음 것은 답을 받지 못해 걸렸을 수 있으니 대기 목록을 확인하세요.'
                    : `나머지는 실패했습니다: ${errorText(err)}`;
                throw Object.assign(
                    new Error(`${tranches.length}건 중 ${done}건만 예약했습니다. ${rest}`),
                    { open: true },
                );
            }
        },
        onMutate: () => setNotice(null),
        onSuccess: () => {
            const result = { ok: true, open: true, text: `예약했습니다. ${summary}` };
            setNotice(result);
            setTriggerText('');
            setPctText('');
            setSplits(1);
            setSplitEndText('');
            setEdited(null);
            onPlaced(true, result);
        },
        onError: (err) =>
            setNotice(
                isNoAnswer(err)
                    ? {
                          ok: false,
                          open: true,
                          text: '답을 받지 못했습니다. 예약이 걸렸을 수 있으니 대기 목록을 확인하세요.',
                      }
                    : { ok: false, open: 'open' in err, text: errorText(err) },
            ),
        onSettled: () => void queryClient.invalidateQueries({ queryKey: ['conditions'] }),
    });
    const submit = kind === 'reserve' ? reserve : place;
    const { armed, press, disarm } = useConfirm(() => submit.mutate());
    // 확인하는 사이 가격이 조건 가격을 넘나들면 문장의 "이하"가 "이상"으로 바뀐다 — 그때도 다시 확인받는다.
    const rowsKey = JSON.stringify(rows);
    useEffect(
        () => disarm(),
        [disarm, account.broker, summary, kind, when, validDays, rowsKey, problem],
    );

    /** 호가를 누르면 지금 채우고 있는 가격칸에 넣는다. 가격칸이 없으면 지정가로 바꾼다. */
    const pickPrice = (picked: number) => {
        if (kind === 'reserve' && when === 'price') return setTriggerText(priceText(picked));
        setKind('limit');
        setLimitText(priceText(picked));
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

    return (
        <div>
            <div onPointerDownCapture={clearNotice} onChangeCapture={clearNotice}>
                {chips.length > 0 && (
                    <div
                        className="scrollbar-hide mb-2 flex gap-1.5 overflow-x-auto"
                        role="group"
                        aria-label="분석이 낸 가격"
                    >
                        <LevelChips levels={chips} onPick={pickPrice} />
                    </div>
                )}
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
                        <Choices
                            label="주문 방식"
                            options={KINDS}
                            value={kind}
                            onChange={setKind}
                        />

                        {kind === 'limit' && (
                            <Field name="가격">
                                <Stepper
                                    label="가격"
                                    decimal
                                    value={limitText ?? ''}
                                    onChange={setLimitText}
                                    onStep={stepPrice(limitText, setLimitText)}
                                />
                            </Field>
                        )}
                        {kind === 'reserve' && (
                            <>
                                <Field name="조건">
                                    <select
                                        aria-label="예약 조건"
                                        value={when}
                                        onChange={(e) => setWhen(e.target.value as When)}
                                        className="border-line bg-page min-h-11 w-full rounded border px-2 text-sm"
                                    >
                                        {WHENS.filter(
                                            ([value]) => value !== 'avg' || avgPrice != null,
                                        ).map(([value, text]) => (
                                            <option key={value} value={value}>
                                                {text}
                                            </option>
                                        ))}
                                    </select>
                                </Field>
                                {when === 'price' && (
                                    <Field name={splitting ? '첫 가격' : '조건 가격'}>
                                        <Stepper
                                            label={splitting ? '첫 가격' : '조건 가격'}
                                            decimal
                                            value={triggerText}
                                            placeholder={
                                                price != null ? priceText(price) : undefined
                                            }
                                            onChange={setTriggerText}
                                            onStep={stepPrice(triggerText, setTriggerText)}
                                        />
                                    </Field>
                                )}
                                {when !== 'price' && !isTimed && (
                                    <div className="flex items-center gap-1">
                                        <input
                                            aria-label="퍼센트"
                                            inputMode="decimal"
                                            value={pctText}
                                            placeholder="3"
                                            onFocus={(e) => e.target.select()}
                                            onChange={(e) =>
                                                setPctText(decimalInput(e.target.value))
                                            }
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
                                )}
                                {basisHint && (
                                    <p className="text-2xs text-neutral-400">{basisHint}</p>
                                )}
                                {!isTimed && (
                                    <Choices
                                        label="유효 기간"
                                        options={[
                                            [1, '당일'],
                                            [30, '30일'],
                                        ]}
                                        value={validDays}
                                        onChange={setValidDays}
                                    />
                                )}
                                {when === 'price' && (
                                    <div className="flex gap-1">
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
                                                    onChange={(text) =>
                                                        setSplitEndText(decimalInput(text))
                                                    }
                                                />
                                            </Field>
                                        )}
                                    </div>
                                )}
                                {rows && (
                                    <ol className="space-y-1" aria-label="회차">
                                        {rows.map((row, i) => (
                                            <li key={i} className="flex items-center gap-1 text-xs">
                                                <span className="w-3 shrink-0 text-neutral-500">
                                                    {i + 1}
                                                </span>
                                                <SmallInput
                                                    label={`${i + 1}회 가격`}
                                                    value={row.price}
                                                    placeholder="가격"
                                                    onChange={(text) =>
                                                        editRow(i, { price: decimalInput(text) })
                                                    }
                                                />
                                                <SmallInput
                                                    label={`${i + 1}회 수량`}
                                                    whole
                                                    value={row.quantity}
                                                    onChange={(text) =>
                                                        editRow(i, { quantity: integerInput(text) })
                                                    }
                                                    className="w-14 shrink-0"
                                                />
                                                주
                                            </li>
                                        ))}
                                    </ol>
                                )}
                            </>
                        )}

                        <Field name="수량">
                            <Stepper
                                label="수량"
                                value={quantityText}
                                onChange={changeQuantity}
                                onStep={(direction) => setQuantity(quantity + direction)}
                            />
                        </Field>
                        <div className="flex gap-1">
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
                        <dl className="text-2xs space-y-0.5 text-neutral-400">
                            <Line
                                name={side === 'buy' ? '매수 가능' : '매도 가능'}
                                value={max == null ? '-' : `${max}주`}
                            />
                            <Line
                                name={kind === 'limit' ? '주문 금액' : '예상 금액'}
                                value={amount ? usd(amount) : '-'}
                            />
                            {tranches && <Line name="평균 가격" value={usd(amount! / quantity)} />}
                            {side === 'buy' && (
                                <Line
                                    name="주문 가능 금액"
                                    value={account.cash == null ? '-' : usd(account.cash)}
                                />
                            )}
                            {cost > 0 && amount != null && (
                                <Line
                                    name="예상 손익"
                                    value={`${signedUsd(amount - cost)} (${signed((amount / cost - 1) * 100, 1)}%)`}
                                    className={tone(amount - cost)}
                                />
                            )}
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
                                        value={`${usd(l.price)} ${signed((l.price / buyAt - 1) * 100, 1)}%`}
                                    />
                                ))}
                            </dl>
                        )}
                    </div>
                </div>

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
                {kind === 'reserve' && side === 'buy' && overCash && (
                    <p className="text-2xs mt-2 text-yellow-500">
                        지금 현금({usd(account.cash!)})보다 많습니다.
                    </p>
                )}
                {/* 머리의 가격은 시간외 가격인데 예약은 그것을 보지 않는다. */}
                {kind === 'reserve' && !isTimed && quote?.extended && (
                    <p className="text-2xs mt-2 text-neutral-500">예약은 정규장 가격으로 봅니다.</p>
                )}
            </div>
            {/* 주문 버튼과 그 결과는 늘 보여야 한다. 다른 탭의 매도 / 매수 버튼과 같은 자리에 붙는다. */}
            <div className="border-line bg-card sticky bottom-(--dock) z-10 -mx-3 mt-3 -mb-3 rounded-b-lg border-t px-3 pt-2 pb-3">
                {/* 안내는 버튼 위에 놓는다. 생기고 사라져도 버튼은 제자리다. */}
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

interface Notice {
    ok: boolean;
    text: string;
    /** 대기 목록에 남아 있다. */
    open?: boolean;
    /** 방금 산 것. 손절, 익절을 이어서 걸 수 있다. */
    bought?: { broker: string; symbol: string };
}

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
