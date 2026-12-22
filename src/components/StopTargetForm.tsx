import { useEffect, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { Choices } from '@/components/Stepper';
import { decimalInput, errorText, integerInput, usd } from '@/lib/trade';

const STOP_PRESETS = [3, 5, 10];
const TARGET_PRESETS = [5, 10, 20];
const round2 = (n: number) => Math.round(n * 100) / 100;
/** 빈칸은 null(그쪽은 걸지 않는다), 숫자가 아니거나 0 이하면 NaN. */
const parse = (text: string): number | null =>
    text.trim() === '' ? null : Number(text) > 0 ? Number(text) : NaN;

/**
 * 보유 종목에 손절, 익절을 한 번에 건다: 내 평단에서 몇 % 또는 가격을 직접 정한다.
 *
 * 새 주문 종류가 아니라 매도 예약 둘이다(가격이 손절가 이하가 되면, 익절가 이상이 되면). 둘을 같이 걸면 한 짝으로
 * 묶여, 하나가 나가면 서버가 나머지를 취소한다. 30일 동안 유효하고, 시장가로 나가므로 체결가는 정한 가격과 다를 수 있다.
 */
export function StopTargetForm({
    broker,
    symbol,
    avgPrice,
    price,
    maxQuantity,
}: {
    broker: string;
    symbol: string;
    /** 그 계좌의 이 종목 평단(브로커 값). */
    avgPrice: number;
    /** 현재가. 못 읽었으면 걸 수 없다(지금 가격보다 위의 손절은 곧바로 나간다). */
    price: number | null;
    /** 수동으로 팔 수 있는 수량(봇 몫 제외). */
    maxQuantity: number;
}) {
    const queryClient = useQueryClient();
    const [mode, setMode] = useState<'pct' | 'price'>('pct');
    const [stopText, setStopText] = useState('');
    const [targetText, setTargetText] = useState('');
    const [qtyText, setQtyText] = useState(String(maxQuantity));
    const [armed, setArmed] = useState(false);
    const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);

    useEffect(() => {
        setStopText('');
        setTargetText('');
        setQtyText(String(maxQuantity));
        setNotice(null);
    }, [broker, symbol, maxQuantity]);
    // 확인한 것과 다른 조건이 걸리면 안 된다.
    useEffect(() => setArmed(false), [mode, stopText, targetText, qtyText, broker, symbol]);

    const stopInput = parse(stopText);
    const targetInput = parse(targetText);
    const toPrice = (input: number | null, sign: 1 | -1) =>
        input == null || Number.isNaN(input)
            ? input
            : round2(mode === 'pct' ? avgPrice * (1 + (sign * input) / 100) : input);
    const stop = toPrice(stopInput, -1);
    const target = toPrice(targetInput, 1);
    const quantity = Number(qtyText);

    const problem =
        price == null
            ? '시세를 읽지 못해 걸 수 없습니다.'
            : stop == null && target == null
              ? null
              : Number.isNaN(stop) || Number.isNaN(target) || (stop != null && stop <= 0)
                ? '가격을 확인하세요.'
                : !(quantity >= 1)
                  ? '수량을 입력하세요.'
                  : quantity > maxQuantity
                    ? `${maxQuantity}주까지 걸 수 있습니다.`
                    : stop != null && stop >= price
                      ? `손절 가격은 현재가(${usd(price)})보다 낮아야 합니다.`
                      : target != null && target <= price
                        ? `익절 가격은 현재가(${usd(price)})보다 높아야 합니다.`
                        : null;
    const ready = problem == null && (stop != null || target != null);
    const summary = [
        stop != null && !Number.isNaN(stop) && `손절 ${usd(stop)}`,
        target != null && !Number.isNaN(target) && `익절 ${usd(target)}`,
    ]
        .filter(Boolean)
        .join(', ');

    const submit = useMutation({
        mutationFn: async () => {
            // 둘을 같이 걸 때만 묶는다: 하나가 나가면 서버가 나머지를 취소한다.
            const groupId = stop != null && target != null ? crypto.randomUUID() : undefined;
            const base = {
                broker,
                symbol,
                side: 'sell' as const,
                quantity,
                validDays: 30,
                groupId,
            };
            const done: string[] = [];
            try {
                if (stop != null) {
                    await api.createCondition({
                        ...base,
                        condition: 'price_lte',
                        triggerPrice: stop,
                    });
                    done.push('손절');
                }
                if (target != null) {
                    await api.createCondition({
                        ...base,
                        condition: 'price_gte',
                        triggerPrice: target,
                    });
                    done.push('익절');
                }
            } catch (err) {
                const reason = errorText(err);
                // 하나만 걸린 채 끝났으면 그렇게 말한다. 걸린 쪽은 아래 목록에 있다.
                throw new Error(
                    done.length
                        ? `${done.join(', ')}만 걸렸습니다. 나머지는 실패했습니다: ${reason}`
                        : reason,
                );
            }
            return done;
        },
        onSuccess: (done) => {
            setNotice({
                ok: true,
                text: `걸었습니다. ${symbol} ${quantity}주, ${summary}. 30일 동안 유효합니다.`,
            });
            setStopText('');
            setTargetText('');
        },
        onError: (err) => setNotice({ ok: false, text: errorText(err) }),
        onSettled: () => {
            setArmed(false);
            void queryClient.invalidateQueries({ queryKey: ['conditions'] });
        },
    });

    const row = (
        label: string,
        text: string,
        setText: (v: string) => void,
        presets: number[],
        resolved: number | null,
        sign: '-' | '+',
    ) => (
        <div className="mt-3">
            <label className="flex items-center gap-2 text-xs text-neutral-400">
                <span className="w-8 shrink-0">{label}</span>
                <input
                    inputMode="decimal"
                    value={text}
                    onFocus={(e) => e.target.select()}
                    onChange={(e) => setText(decimalInput(e.target.value))}
                    placeholder="없음"
                    aria-label={`${label} ${mode === 'pct' ? '퍼센트' : '가격'}`}
                    className="min-h-11 w-24 rounded border border-[#262626] bg-[#0a0a0a] px-3 font-mono text-neutral-100"
                />
                <span>{mode === 'pct' ? '%' : '$'}</span>
                {mode === 'pct' && resolved != null && !Number.isNaN(resolved) && (
                    <span className="font-mono text-neutral-300">{usd(resolved)}</span>
                )}
            </label>
            {mode === 'pct' && (
                <div className="mt-1 flex gap-1.5 pl-10">
                    {presets.map((p) => (
                        <button
                            key={p}
                            type="button"
                            onClick={() => setText(String(p))}
                            className="min-h-11 min-w-14 rounded bg-[#1f1f1f] px-2 text-xs text-neutral-300"
                        >
                            {sign}
                            {p}%
                        </button>
                    ))}
                </div>
            )}
        </div>
    );

    return (
        <details className="mt-3 border-t border-[#262626]">
            <summary className="flex min-h-11 cursor-pointer items-center text-sm font-medium">
                손절, 익절 걸기
            </summary>
            <p className="text-xs text-neutral-500">
                평단 {usd(avgPrice)}. 가격에 닿으면 시장가로 매도합니다. 둘 다 걸면 한쪽이 주문될 때
                다른 쪽은 취소됩니다.
            </p>
            <Choices
                label="기준"
                options={[
                    ['pct', '평단 대비 %'],
                    ['price', '가격'],
                ]}
                value={mode}
                onChange={(next) => {
                    setMode(next);
                    setStopText('');
                    setTargetText('');
                }}
                className="mt-2"
            />
            {row('손절', stopText, setStopText, STOP_PRESETS, stop, '-')}
            {row('익절', targetText, setTargetText, TARGET_PRESETS, target, '+')}
            <label className="mt-3 flex items-center gap-2 text-xs text-neutral-400">
                <span className="w-8 shrink-0">수량</span>
                <input
                    inputMode="numeric"
                    value={qtyText}
                    onFocus={(e) => e.target.select()}
                    onChange={(e) => setQtyText(integerInput(e.target.value))}
                    aria-label="손절, 익절 수량"
                    className="min-h-11 w-24 rounded border border-[#262626] bg-[#0a0a0a] px-3 font-mono text-neutral-100"
                />
                <span>주 (최대 {maxQuantity}주)</span>
            </label>
            {problem && (stop != null || target != null || price == null) && (
                <p role="alert" className="mt-2 text-xs text-red-400">
                    {problem}
                </p>
            )}
            <button
                type="button"
                disabled={!ready || submit.isPending}
                onClick={() => (armed ? submit.mutate() : setArmed(true))}
                className={`mt-3 min-h-12 w-full rounded text-sm font-medium disabled:opacity-40 ${
                    armed ? 'bg-red-600 text-white' : 'bg-[#262626] text-neutral-100'
                }`}
            >
                {submit.isPending
                    ? '거는 중…'
                    : ready
                      ? `${armed ? '한 번 더 누르면 ' : ''}${summary} 걸기`
                      : '손절이나 익절을 정하세요'}
            </button>
            {notice && (
                <p
                    role={notice.ok ? 'status' : 'alert'}
                    className={`mt-3 text-xs ${notice.ok ? 'text-green-400' : 'text-red-400'}`}
                >
                    {notice.text}
                </p>
            )}
        </details>
    );
}
