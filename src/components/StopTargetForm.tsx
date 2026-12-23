import { useEffect, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api, type ChartData, type ConditionalOrder } from '@/lib/api';
import { LevelChips } from '@/components/PriceLadder';
import { Choices } from '@/components/Stepper';
import { useConfirm } from '@/lib/useConfirm';
import {
    decimalInput,
    EMPTY_EXIT,
    errorText,
    exitPrices,
    integerInput,
    isNoAnswer,
    levelsFor,
    partnerGroup,
    planExit,
    priceText,
    sameSide,
    shortDate,
    signed,
    signedUsd,
    tone,
    unpaired,
    usd,
    withExitPrice,
    withPlaced,
    type ExitDraft,
} from '@/lib/trade';

const EXIT_NAME = { stop: '손절', target: '익절' } as const;
const VALID_DAYS = 30;
const DAY_MS = 86_400_000;
export const STOP_PRESETS = [3, 5, 10] as const;
const TARGET_PRESETS = [5, 10, 20] as const;

/**
 * 보유 종목에 손절, 익절을 한 번에 건다: 내 평단에서 몇 %, 분석이 낸 가격, 또는 가격을 직접 정한다.
 *
 * 새 주문 종류가 아니라 매도 예약 둘이다(가격이 손절가 이하가 되면, 익절가 이상이 되면). 같은 수량의 둘은 따로 걸어도 한 짝으로
 * 묶여, 하나가 나가면 서버가 나머지를 취소한다. 이미 보유 수량만큼 걸려 있으면 그 가격을 칸에 채워 두고, 바꾸면 하나 더 걸지 않고
 * 그것을 고친다(`withPlaced`, `planExit`). 비운 칸과 손대지 않은 칸은 그쪽을 건드리지 않는다: 절반만 익절하려고 수량을 줄였는데
 * 걸어 둔 손절까지 절반이 되면 남은 주식에 손절이 없다. 걸어 둔 것의 수량과 취소는 위 목록에서 한다.
 * 30일 동안 유효하고, 시장가로 나가므로 체결가는 정한 가격과 다를 수 있다.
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
    /** 적은 것은 부모가 들고 있다: 분석 탭에서 누른 가격도 이 칸에 들어온다. */
    draft: ExitDraft;
    onDraft: (draft: ExitDraft) => void;
    /** 걸었거나 바꿨다. 무엇을 했는지 한 문장으로 넘긴다. */
    onDone: (text: string) => void;
}) {
    const queryClient = useQueryClient();
    const { mode } = draft;
    const [qtyText, setQtyText] = useState(String(maxQuantity));
    const [failure, setFailure] = useState<string | null>(null);

    useEffect(() => setQtyText(String(maxQuantity)), [maxQuantity]);

    const shown = withPlaced(draft, exits ?? [], maxQuantity);
    const { stop, target } = exitPrices(shown, avgPrice);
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

    const submit = useMutation({
        mutationFn: async () => {
            const known = exits ?? [];
            // 손절과 익절을 같이 적었으면 그 둘이 짝이다. 하나만 적었으면 걸어 둔 반대쪽과 짝이 될 수 있다.
            const free = unpaired(
                moved.map(({ old }) => old),
                known,
            );
            const groupId =
                (plans.length === 1
                    ? partnerGroup(plans[0]!.side, known, quantity)
                    : free.find((o) => o.groupId != null)?.groupId) ?? crypto.randomUUID();
            const done: Array<'stop' | 'target'> = [];
            try {
                for (const { side, at, plan } of plans) {
                    if (plan.kind === 'replace') {
                        const joins =
                            plans.length > 1 &&
                            free.includes(plan.old) &&
                            plan.old.groupId !== groupId;
                        await api.amendCondition(plan.old.id, {
                            triggerPrice: at,
                            quantity,
                            // 오늘까지였던 예약도 여기서 고치면 새로 건 것과 같은 기간이다.
                            validDays: VALID_DAYS,
                            ...(joins && { groupId }),
                        });
                    } else {
                        await api.createCondition({
                            broker,
                            symbol,
                            side: 'sell',
                            quantity,
                            validDays: VALID_DAYS,
                            groupId,
                            condition: side === 'stop' ? 'price_lte' : 'price_gte',
                            triggerPrice: at,
                        });
                    }
                    done.push(side);
                }
            } catch (err) {
                const reason = isNoAnswer(err)
                    ? '답을 받지 못했습니다. 걸렸을 수 있으니 대기 목록을 확인하세요.'
                    : errorText(err);
                if (done.length === 0) throw new Error(reason);
                // 하나만 걸린 채 끝났으면 그렇게 말하고, 걸린 쪽의 칸은 비운다. 그대로 두면 다시 누를 때 하나 더 걸린다.
                onDraft({ ...draft, ...Object.fromEntries(done.map((side) => [side, null])) });
                throw new Error(
                    `${done.map((side) => EXIT_NAME[side]).join(', ')}만 걸렸습니다. 나머지는 실패했습니다: ${reason}`,
                );
            }
        },
        onMutate: () => setFailure(null),
        onSuccess: () =>
            onDone(
                `${verb === '바꾸기' ? '바꿨습니다' : '걸었습니다'}. ${symbol} ${quantity}주, ${summary}.`,
            ),
        onError: (err) => setFailure(errorText(err)),
        onSettled: () => void queryClient.invalidateQueries({ queryKey: ['conditions'] }),
    });
    const { armed, press, disarm } = useConfirm(() => submit.mutate());
    // 확인한 것과 다른 조건이 걸리면 안 된다. 그사이 걸어 둔 것이 바뀌어도(무엇을 옮기는지가 달라진다) 다시 확인받는다.
    // 목록은 화면이 다시 그려질 때마다 새 배열이라 내용으로 견준다. 그러지 않으면 시세가 올 때마다 확인이 풀린다.
    const placed = exits
        ?.map((o) => [o.id, o.triggerPrice, o.triggerPct, o.quantity].join(':'))
        .join();
    useEffect(
        () => disarm(),
        // `summary`: %로 적었으면 평단이 바뀔 때 거는 가격도 바뀐다.
        [disarm, draft, qtyText, broker, symbol, placed, problem, summary],
    );

    /** 그 가격에 팔리면 남는 손익과, 지금 가격에서 얼마나 떨어져 있는지. %로 적었으면 가격도 같이 적는다. */
    const SoldAt = ({ price: at, shares }: { price: number; shares: number }) => {
        const pct = signed((at / avgPrice - 1) * 100, 1);
        return (
            <span className="min-w-0 text-neutral-200 tabular-nums">
                {mode === 'pct' && <span>{usd(at)} </span>}
                <span className={tone(at - avgPrice)}>
                    {shares >= 1 ? `${signedUsd((at - avgPrice) * shares)} (${pct}%)` : `${pct}%`}
                </span>
                {price != null && (
                    <span className="block text-neutral-400">
                        현재가에서 {signed((at / price - 1) * 100, 1)}%
                    </span>
                )}
            </span>
        );
    };
    const row = (
        side: 'stop' | 'target',
        label: string,
        presets: readonly number[],
        at: number | null,
        sign: 1 | -1,
    ) => (
        <div className="mt-3">
            <label className="flex items-center gap-2 text-xs text-neutral-400">
                <span className="w-8 shrink-0">{label}</span>
                <input
                    inputMode="decimal"
                    value={shown[side] ?? ''}
                    onFocus={(e) => e.target.select()}
                    onChange={(e) => onDraft({ ...draft, [side]: decimalInput(e.target.value) })}
                    placeholder={
                        !exits ? '확인 중' : sameSide(side, exits).length > 0 ? '그대로' : '없음'
                    }
                    aria-label={`${label} ${mode === 'pct' ? '퍼센트' : '가격'}`}
                    className="border-line-strong bg-page min-h-11 w-24 rounded border px-3 font-mono text-neutral-100"
                />
                <span>{mode === 'pct' ? '%' : '$'}</span>
                {at != null && at > 0 && (
                    <SoldAt
                        price={at}
                        // 손대지 않은 쪽은 걸어 둔 수량 그대로 팔린다.
                        shares={
                            draft[side] == null
                                ? (sameSide(side, exits ?? [])[0]?.quantity ?? quantity)
                                : quantity
                        }
                    />
                )}
            </label>
            <div className="scrollbar-hide mt-1.5 flex gap-1.5 overflow-x-auto">
                {presets.map((p) => {
                    // %로 적을 때는 평단에서, 가격으로 적을 때는 현재가에서 잰다.
                    const basis = mode === 'pct' ? avgPrice : price;
                    if (basis == null) return null;
                    const to = basis * (1 + (sign * p) / 100);
                    return (
                        <button
                            key={p}
                            type="button"
                            // 현재가가 이미 지난 비율은 걸 수 없다(걸면 곧바로 팔린다).
                            disabled={price != null && (sign < 0 ? to >= price : to <= price)}
                            onClick={() =>
                                onDraft({
                                    ...draft,
                                    [side]: mode === 'pct' ? String(p) : priceText(to),
                                })
                            }
                            className="bg-fill-strong min-h-11 min-w-14 shrink-0 rounded px-2 text-xs text-neutral-200 disabled:opacity-30"
                        >
                            {mode === 'price' && '현재가 '}
                            {sign < 0 ? '-' : '+'}
                            {p}%
                        </button>
                    );
                })}
                <LevelChips
                    levels={levelsFor(side, levels, price)}
                    onPick={(picked) => onDraft(withExitPrice(draft, side, picked, avgPrice))}
                />
            </div>
        </div>
    );

    return (
        <>
            <Choices
                label="기준"
                options={[
                    ['pct', `${blended ? '봇 포함 ' : ''}평단 대비 %`],
                    ['price', '가격'],
                ]}
                value={mode}
                onChange={(next) => onDraft({ ...EMPTY_EXIT, mode: next })}
                className="mt-2"
            />
            {row('stop', '손절', STOP_PRESETS, stop, -1)}
            {row('target', '익절', TARGET_PRESETS, target, 1)}
            <label className="mt-3 flex items-center gap-2 text-xs text-neutral-400">
                <span className="w-8 shrink-0">수량</span>
                <input
                    inputMode="numeric"
                    value={qtyText}
                    onFocus={(e) => e.target.select()}
                    onChange={(e) => setQtyText(integerInput(e.target.value))}
                    aria-label="손절, 익절 수량"
                    className="border-line-strong bg-page min-h-11 w-24 rounded border px-3 font-mono text-neutral-100"
                />
                <span>주 (최대 {maxQuantity}주)</span>
                {maxQuantity > 1 && (
                    <button
                        type="button"
                        onClick={() => setQtyText(String(Math.floor(maxQuantity / 2)))}
                        className="bg-fill-strong ml-auto min-h-11 rounded px-3 text-neutral-200"
                    >
                        절반
                    </button>
                )}
            </label>
            {problem && (
                <p role="alert" className="mt-2 text-xs text-red-400">
                    {problem}
                </p>
            )}
            {!problem &&
                moved.map(({ name, at, old }) => {
                    const count = (n: number) => (old.quantity === quantity ? '' : ` ${n}주`);
                    return (
                        <p key={name} className="mt-2 text-xs text-neutral-200">
                            걸어 둔 {name}을 바꿉니다: {usd(Number(old.triggerPrice))}
                            {count(old.quantity)} → {usd(at)}
                            {count(quantity)}
                        </p>
                    );
                })}
            {ready && untouched.length > 0 && (
                <p className="mt-2 text-xs text-neutral-200">
                    걸어 둔 {untouched.join(', ')}는 그대로입니다.
                </p>
            )}
            <p className="mt-3 text-right text-xs text-neutral-400">
                {shortDate(Date.now() + VALID_DAYS * DAY_MS)}까지, 정규장에서만 나갑니다.
            </p>
            {failure && (
                <p role="alert" className="mt-3 text-xs text-red-400">
                    {failure}
                </p>
            )}
            <button
                type="button"
                disabled={!ready || submit.isPending}
                onClick={press}
                className={`mt-1 min-h-12 w-full rounded text-sm font-medium disabled:opacity-40 ${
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
        </>
    );
}
