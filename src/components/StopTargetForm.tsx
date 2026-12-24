import { useEffect, useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
    api,
    brokerLabel,
    type ChartData,
    type ConditionalOrder,
    type OrderCondition,
    type Quote,
} from '@/lib/api';
import { LevelChips } from '@/components/PriceLadder';
import { CARD } from '@/components/Panel';
import { SheetHead } from '@/components/Sheet';
import { Chip, ChipRow, Choices, Row, Stepper } from '@/components/Stepper';
import { once } from '@/lib/once';
import { useConfirm } from '@/lib/useConfirm';
import {
    endedText,
    errorText,
    exitPrices,
    isUnknown,
    levelsFor,
    monthText,
    partnerGroup,
    planExit,
    priceText,
    readExitBasis,
    rememberExitBasis,
    reservedText,
    routeText,
    sameSide,
    signed,
    signedUsd,
    stepPercent,
    tone,
    unpaired,
    usd,
    withPlaced,
    type ExitDraft,
    type ExitPlan,
    type ExitSide,
} from '@/lib/trade';

const EXIT_NAME = { stop: '손절', target: '익절' } as const;
const VALID_DAYS = 30;
/** 누른 순간의 내용. 답을 기다리는 동안 시세와 목록이 새로 와도, 보내는 것과 결과의 문장은 확인한 그대로다. */
interface Pressed {
    plans: Array<{ side: ExitSide; at: number; plan: ExitPlan }>;
    draft: ExitDraft;
    quantity: number;
    known: ConditionalOrder[];
    /** 결과의 첫 문장. */
    text: string;
}
const PRESETS = { stop: [-3, -5, -10], target: [5, 10, 20] } as const;

/**
 * 보유 종목에 손절, 익절을 한 번에 건다: 현재가나 내 평단에서 몇 %, 분석이 낸 가격, 또는 가격을 직접 정한다. 적는 것은 늘 가격이다.
 *
 * 새 주문 종류가 아니라 매도 예약 둘이다(가격이 손절가 이하가 되면, 익절가 이상이 되면). 익절은 증권사에 지정가로 걸리고, 손절은
 * 증권사에 그런 주문이 없어 서버가 지켜보다 시장가로 낸다(체결가가 정한 가격과 다를 수 있다). 같은 수량의 둘은 따로 걸어도 한 짝으로
 * 묶여, 하나가 나가면 서버가 나머지를 취소한다. 이미 보유 수량만큼 걸려 있으면 그 가격을 칸에 채워 두고, 바꾸면 하나 더 걸지 않고
 * 그것을 고친다(`withPlaced`, `planExit`). 비운 칸과 손대지 않은 칸은 그쪽을 건드리지 않는다: 절반만 익절하려고 수량을 줄였는데
 * 걸어 둔 손절까지 절반이 되면 남은 주식에 손절이 없다. 걸어 둔 것의 수량과 취소는 위 목록에서 한다. 30일 동안 유효하다.
 */
export function StopTargetForm({
    broker,
    symbol,
    avgPrice,
    blended = false,
    price,
    maxQuantity,
    exits,
    levels,
    quote,
    draft,
    onDraft,
    onDone,
}: {
    broker: string;
    symbol: string;
    /** 내 몫의 평단. 따로 셀 수 없으면 계좌 전체의 것이고 `blended`다. */
    avgPrice: number;
    blended?: boolean;
    /** 현재가. 못 읽었으면 걸 수 없다(지금 가격보다 위의 손절은 곧바로 나간다). */
    price: number | null;
    /** 수동으로 팔 수 있는 수량(봇 몫 제외). */
    maxQuantity: number;
    /** 이 종목에 걸려 있는 매도 예약. 아직 못 읽었으면 null이고, 그동안은 걸 수 없다(이미 있는지 모른다). */
    exits: ConditionalOrder[] | null;
    levels: ChartData['levels'];
    /** 정규장이 열려 있는지, 언제 여는지. 익절이 언제 증권사에 주문되는지가 여기서 갈린다. */
    quote?: Pick<Quote, 'marketOpen' | 'opensAt' | 'monthUntil'>;
    /** 적은 것은 부모가 들고 있다: 분석 탭에서 누른 가격도 이 칸에 들어온다. */
    draft: ExitDraft;
    onDraft: (draft: ExitDraft) => void;
    /** 걸었거나 바꿨다. 무엇을 했는지 한 문장으로 넘긴다. 답이 오기 전에 창을 닫았으면(`seen`이 false) 실패도 여기로 넘긴다. */
    onDone: (result: { ok: boolean; text: string }, seen: boolean) => void;
}) {
    const queryClient = useQueryClient();
    // 적지 않았으면 보유 수량을 따라간다. 적은 것은 보유가 바뀌어도 덮지 않는다.
    const [typedQty, setQtyText] = useState<string | null>(null);
    const qtyText = typedQty ?? String(maxQuantity);
    const [failure, setFailure] = useState<string | null>(null);

    const shown = withPlaced(draft, exits ?? [], maxQuantity);
    const { stop, target } = exitPrices(shown);
    const quantity = Number(qtyText);

    /** 걸거나 바꿀 쪽: 새로 걸 것인가, 걸어 둔 것을 고칠 것인가. 걸어 둔 그대로인 쪽은 빠진다. */
    const plans = (['stop', 'target'] as const).flatMap((side) => {
        const at = side === 'stop' ? stop : target;
        if (at == null || draft[side] == null) return [];
        const plan = planExit(side, exits ?? [], at, quantity, maxQuantity);
        return plan.kind === 'same' ? [] : [{ side, at, plan }];
    });
    const blocked = plans.map((p) => (p.plan.kind === 'blocked' ? p.plan.problem : null));
    const moved = plans.flatMap(({ side, at, plan }) =>
        plan.kind === 'replace' ? [{ name: EXIT_NAME[side], at, old: plan.old }] : [],
    );

    const problem =
        price == null
            ? '시세를 읽지 못해 걸 수 없습니다.'
            : plans.length === 0
              ? null
              : plans.some(({ at }) => !(at > 0))
                ? '가격을 확인하세요.'
                : !(quantity >= 1)
                  ? '수량을 입력하세요.'
                  : quantity > maxQuantity
                    ? `${maxQuantity}주까지 걸 수 있습니다.`
                    : plans.some(({ side, at }) => side === 'stop' && at >= price)
                      ? `손절 가격은 현재가(${usd(price)})보다 낮아야 합니다.`
                      : plans.some(({ side, at }) => side === 'target' && at <= price)
                        ? `익절 가격은 현재가(${usd(price)})보다 높아야 합니다.`
                        : !exits
                          ? '걸어 둔 예약을 확인하고 있습니다.'
                          : (blocked.find((text) => text != null) ?? null);
    const ready = problem == null && plans.length > 0;
    const summary = plans.map(({ side, at }) => `${EXIT_NAME[side]} ${usd(at)}`).join(', ');
    /** 수량을 바꿨는데 손대지 않은 쪽. 같이 줄어드는 줄 알 수 있어 그대로라고 적는다. */
    const untouched = (['stop', 'target'] as const).flatMap((side) => {
        const [old, ...more] = sameSide(side, exits ?? []);
        return draft[side] == null && old?.triggerPrice != null && more.length === 0
            ? old.quantity === quantity
                ? []
                : [`${EXIT_NAME[side]} ${usd(Number(old.triggerPrice))} ${old.quantity}주`]
            : [];
    });
    const verb = moved.length > 0 && moved.length === plans.length ? '바꾸기' : '걸기';

    const mounted = useRef(true);
    useEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
        };
    }, []);

    const submit = useMutation({
        mutationFn: async ({ plans, draft: typed, quantity, known }: Pressed) => {
            const moving = plans.flatMap(({ plan }) => (plan.kind === 'replace' ? [plan.old] : []));
            // 손절과 익절을 같이 적었으면 그 둘이 짝이다. 하나만 적었으면 걸어 둔 반대쪽과 짝이 될 수 있다.
            const free = unpaired(moving, known);
            let groupId =
                (plans.length === 1
                    ? partnerGroup(plans[0]!.side, known, quantity)
                    : free.find((o) => o.groupId != null)?.groupId) ?? crypto.randomUUID();
            /** `asked`는 이 예약이 앞서 체결한 것까지 더한, 걸려던 수량이다. 직접 판 것은 이 예약의 체결이 아니다. */
            const done: Array<{
                side: ExitSide;
                order: ConditionalOrder;
                asked: number;
            }> = [];
            try {
                for (const { side, at, plan } of plans) {
                    let order: ConditionalOrder;
                    let filled = 0;
                    if (plan.kind === 'replace') {
                        // 보유는 이미 준 체결을 아는데 예약은 아직 모를 수 있다. 적은 수량은 지금 가진 것에서 센 것이다.
                        filled =
                            (plan.old.filledQuantity ?? 0) +
                            Math.max(0, plan.old.quantity - maxQuantity);
                        const joins =
                            plans.length > 1 &&
                            free.includes(plan.old) &&
                            plan.old.groupId !== groupId;
                        ({ order } = await api.amendCondition(plan.old.id, {
                            triggerPrice: at,
                            quantity,
                            filled,
                            // 오늘까지였던 예약도 여기서 고치면 새로 건 것과 같은 기간이다.
                            validDays: VALID_DAYS,
                            ...(joins && { groupId }),
                        }));
                    } else {
                        const content = {
                            broker,
                            symbol,
                            side: 'sell' as const,
                            quantity,
                            validDays: VALID_DAYS,
                            condition: (side === 'stop'
                                ? 'price_lte'
                                : 'price_gte') as OrderCondition,
                            triggerPrice: at,
                        };
                        ({ order } = await once(content, (requestId) =>
                            api.createCondition({ ...content, groupId, requestId }),
                        ));
                        // 답을 받지 못해 다시 누른 것이면 앞에서 건 예약이 온다. 짝은 그것의 묶음에 들어가야 한다.
                        groupId = order.groupId ?? groupId;
                    }
                    const sold = Math.min(filled, order.filledQuantity ?? 0);
                    done.push({ side, order, asked: sold + quantity });
                }
                return done;
            } catch (err) {
                const unknown = isUnknown(err);
                if (done.length === 0) {
                    throw new Error(
                        unknown
                            ? '답을 받지 못했습니다. 걸렸을 수 있으니 대기 목록을 확인하세요.'
                            : errorText(err),
                    );
                }
                // 하나만 걸린 채 끝났으면 그렇게 말하고, 걸린 쪽의 칸은 비운다. 그대로 두면 다시 누를 때 하나 더 걸린다. 창을 닫았으면
                // 건드리지 않는다: 그사이 고른 다른 종목 위에 이 창이 다시 뜬다.
                if (mounted.current) {
                    onDraft({
                        ...typed,
                        ...Object.fromEntries(done.map(({ side }) => [side, null])),
                    });
                }
                const rest = unknown
                    ? '나머지는 답을 받지 못해 걸렸을 수 있으니 대기 목록을 확인하세요.'
                    : `나머지는 실패했습니다: ${errorText(err)}`;
                throw new Error(
                    `${done.map(({ side }) => EXIT_NAME[side]).join(', ')}만 걸렸습니다. ${rest}`,
                );
            }
        },
        onMutate: () => setFailure(null),
        onSuccess: (done, { text }) => {
            // 고치는 사이 체결돼 예약이 끝났으면 바꿨다고 하지 않는다.
            const ended = done.flatMap(({ side, order }) => {
                const how = endedText(order);
                return how ? [`${EXIT_NAME[side]}은 ${how}`] : [];
            });
            const target = done.find(({ side }) => side === 'target');
            const told =
                ended.length > 0
                    ? ended.join(' ')
                    : target
                      ? `익절은 ${reservedText(target.order, target.asked)}`
                      : '';
            onDone({ ok: true, text: `${text} ${told}`.trim() }, mounted.current);
        },
        onError: (err) => {
            const text = errorText(err);
            setFailure(text);
            if (!mounted.current)
                onDone({ ok: false, text: `${symbol} 손절, 익절: ${text}` }, false);
        },
        onSettled: () => {
            // 익절은 정규장이면 바로 주문된다. 그사이 체결됐을 수도 있다.
            for (const key of ['conditions', 'manual-orders', 'accounts']) {
                void queryClient.invalidateQueries({ queryKey: [key] });
            }
        },
    });
    const { armed, press, disarm } = useConfirm(() =>
        submit.mutate({
            plans,
            draft,
            quantity,
            known: exits ?? [],
            text: `${verb === '바꾸기' ? '바꿨습니다' : '걸었습니다'}. ${symbol} ${quantity}주, ${summary}.`,
        }),
    );
    // 확인한 것과 다른 조건이 걸리면 안 된다. 그사이 걸어 둔 것이 바뀌어도(무엇을 옮기는지가 달라진다) 다시 확인받는다.
    // 목록은 화면이 다시 그려질 때마다 새 배열이라 내용으로 견준다. 그러지 않으면 시세가 올 때마다 확인이 풀린다.
    const placed = exits
        ?.map((o) => [o.id, o.triggerPrice, o.triggerPct, o.quantity].join(':'))
        .join();
    useEffect(
        () => disarm(),
        // 장이 열리면 익절이 지금 주문된다.
        [disarm, draft, qtyText, broker, symbol, placed, problem, summary, quote?.marketOpen],
    );

    const half = Math.floor(maxQuantity / 2);

    return (
        <>
            <SheetHead>
                <p className="truncate text-sm font-semibold">
                    <span className="font-normal text-neutral-400">{brokerLabel(broker)}</span>{' '}
                    {symbol} 손절, 익절
                </p>
                <p className="text-2xs truncate text-neutral-500 tabular-nums">
                    {blended ? '봇 포함 ' : ''}평단 {usd(avgPrice)}
                    {price != null && `, 현재가 ${usd(price)}`}
                </p>
            </SheetHead>
            <div className="flex flex-col gap-2">
                {(['stop', 'target'] as const).map((side) => (
                    <ExitArea
                        key={side}
                        side={side}
                        text={shown[side] ?? ''}
                        at={side === 'stop' ? stop : target}
                        // 손대지 않은 쪽은 걸어 둔 수량 그대로 팔린다.
                        shares={
                            draft[side] == null
                                ? (sameSide(side, exits ?? [])[0]?.quantity ?? quantity)
                                : quantity
                        }
                        goes={plans.some((p) => p.side === side)}
                        placeholder={
                            !exits
                                ? '확인 중'
                                : sameSide(side, exits).length > 0
                                  ? '그대로'
                                  : '없음'
                        }
                        broker={broker}
                        avgPrice={avgPrice}
                        price={price}
                        levels={levels}
                        quote={quote}
                        onText={(text) => onDraft({ ...draft, [side]: text })}
                    />
                ))}
                <section className={`${CARD} py-2.5`}>
                    <Row
                        name="수량"
                        hint={`최대 ${maxQuantity}주`}
                        aside={
                            maxQuantity > 1 && (
                                <Chip
                                    // "전부"는 적지 않은 것과 같다. 더 사거나 팔리면 보유를 따라간다.
                                    onClick={() =>
                                        setQtyText(quantity === half ? null : String(half))
                                    }
                                >
                                    {quantity === half ? '전부' : '절반'}
                                </Chip>
                            )
                        }
                    >
                        <Stepper
                            label="손절, 익절 수량"
                            value={qtyText}
                            onChange={setQtyText}
                            onStep={(direction) =>
                                setQtyText(
                                    String(
                                        Math.min(maxQuantity, Math.max(1, quantity + direction)),
                                    ),
                                )
                            }
                        />
                    </Row>
                </section>
            </div>
            {/* 거는 버튼과 그 까닭은 늘 보여야 한다. 주문칸의 버튼과 같은 자리에 붙는다. */}
            <div className="border-line bg-card sticky bottom-(--dock) z-10 -mx-3 mt-2 -mb-3 border-t px-3 pt-2.5 pb-3">
                {problem ? (
                    <p role="alert" className="text-xs text-red-400">
                        {problem}
                    </p>
                ) : (
                    <p className="text-2xs break-keep text-neutral-500">
                        {monthText(quote)}, 손절은 정규장에서만 나갑니다.
                    </p>
                )}
                {!problem &&
                    moved.map(({ name, at, old }) => {
                        const count = (n: number) => (old.quantity === quantity ? '' : ` ${n}주`);
                        return (
                            <p key={name} className="text-xs text-neutral-200">
                                걸어 둔 {name}을 바꿉니다: {usd(Number(old.triggerPrice))}
                                {count(old.quantity)} → {usd(at)}
                                {count(quantity)}
                            </p>
                        );
                    })}
                {ready && untouched.length > 0 && (
                    <p className="text-xs text-neutral-200">
                        걸어 둔 {untouched.join(', ')}는 그대로입니다.
                    </p>
                )}
                {failure && (
                    <p role="alert" className="text-xs break-keep text-red-400">
                        {failure}
                    </p>
                )}
                <button
                    type="button"
                    disabled={!ready || submit.isPending}
                    onClick={press}
                    className={`mt-2.5 min-h-12 w-full rounded-lg text-sm font-semibold disabled:opacity-40 ${
                        armed ? 'bg-red-600 text-white' : 'bg-ink text-page'
                    }`}
                >
                    {submit.isPending
                        ? '거는 중…'
                        : ready
                          ? `${armed ? '한 번 더 누르면 ' : ''}${quantity}주 ${summary} ${verb}`
                          : exits?.length && plans.length === 0
                            ? quantity === maxQuantity
                                ? '바꾼 것이 없습니다'
                                : '걸어 둔 수량은 위에서 수정하세요'
                            : '손절이나 익절을 정하세요'}
                </button>
            </div>
        </>
    );
}

/** 손절이나 익절 하나: 가격, 그 가격에 팔리면 남는 손익, 고르는 배지, 어디에 어떻게 걸리는지. */
function ExitArea({
    side,
    text,
    at,
    shares,
    goes,
    placeholder,
    broker,
    avgPrice,
    price,
    levels,
    quote,
    onText,
}: {
    side: ExitSide;
    text: string;
    /** `text`를 읽은 가격. 비었으면 null, 읽을 수 없으면 NaN. */
    at: number | null;
    /** 그 가격에 팔릴 수량. */
    shares: number;
    /** 누르면 이쪽이 새로 걸리거나 바뀐다. 손대지 않은 쪽이 지금 어디에 걸려 있는지는 위 목록이 말한다. */
    goes: boolean;
    placeholder: string;
    broker: string;
    avgPrice: number;
    price: number | null;
    levels: ChartData['levels'];
    quote: Parameters<typeof routeText>[2];
    onText: (text: string) => void;
}) {
    const [basis, setBasis] = useState(() => readExitBasis(side));
    const label = EXIT_NAME[side];
    const from = basis === 'avg' ? avgPrice : price;
    const basisName = basis === 'avg' ? '평단' : '현재가';
    const isSet = at != null && at > 0;
    const gain = isSet && signed((at / avgPrice - 1) * 100, 1);
    return (
        <section className={`${CARD} flex flex-col gap-1.5 py-2.5`}>
            <Row
                tall
                name={
                    <span className={side === 'stop' ? 'text-red-400' : 'text-green-400'}>
                        {label}
                    </span>
                }
                hint={
                    isSet && (
                        <>
                            <span className={`block text-xs ${tone(at - avgPrice)}`}>
                                {shares >= 1
                                    ? `${signedUsd((at - avgPrice) * shares)} (${gain}%)`
                                    : `${gain}%`}
                            </span>
                            {price != null && `현재가에서 ${signed((at / price - 1) * 100, 1)}%`}
                        </>
                    )
                }
            >
                <Stepper
                    label={`${label} 가격`}
                    decimal
                    value={text}
                    placeholder={placeholder}
                    onChange={onText}
                    onStep={(direction) => {
                        // 비었으면 지금 가격에서 시작한다. 이미 지난 %에서 시작하면 걸 수 없는 가격이다.
                        const now = isSet ? at : price;
                        if (now && from) onText(priceText(stepPercent(now, from, direction)));
                    }}
                />
            </Row>
            <ChipRow
                label={`${label} 가격 고르기`}
                value={text}
                // 배지와 +, - 버튼의 %를 무엇에서 재는가.
                lead={
                    <Choices
                        small
                        label={`${label} 기준`}
                        options={[
                            ['now', '현재가'],
                            ['avg', '평단'],
                        ]}
                        value={basis}
                        onChange={(next) => {
                            rememberExitBasis(side, next);
                            setBasis(next);
                        }}
                    />
                }
            >
                {from != null &&
                    PRESETS[side].map((pct) => {
                        const to = priceText(from * (1 + pct / 100));
                        return (
                            <Chip
                                key={pct}
                                label={`${basisName} ${signed(pct, 0)}%`}
                                active={text === to}
                                // 현재가가 이미 지난 비율은 걸 수 없다(걸면 곧바로 팔린다).
                                disabled={
                                    price != null &&
                                    (side === 'stop' ? Number(to) >= price : Number(to) <= price)
                                }
                                onClick={() => onText(to)}
                            >
                                {signed(pct, 0)}%
                            </Chip>
                        );
                    })}
                <LevelChips
                    levels={levelsFor(side, levels, price)}
                    chosen={at}
                    onPick={(picked) => onText(priceText(picked))}
                />
            </ChipRow>
            {/* 걸 것이 없을 때는 자리만 둔다: 적으면 걸려 있는 줄 알고, 빼면 가격을 적는 순간 창이 커지며 버튼이 밀려 올라간다. */}
            <p
                className={`text-2xs break-keep text-neutral-500 ${isSet && goes ? '' : 'invisible'}`}
            >
                {routeText(
                    broker,
                    { side: 'sell', condition: side === 'stop' ? 'price_lte' : 'price_gte' },
                    quote,
                )}
            </p>
        </section>
    );
}
