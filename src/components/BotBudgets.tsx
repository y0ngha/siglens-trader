import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api, ApiError, brokerLabel } from '@/lib/api';
import { decimalInput, usd } from '@/lib/trade';

/** 이보다 적은 돈은 지수 ETF 한 묶음에만 쓴다. 서버의 `CASH_BRACKET_LEV_USD`, `CASH_BRACKET_ETF_USD`와 같다. */
const LEV_ONLY_USD = 1_500;
const ETF_ONLY_USD = 3_000;
/** 서버가 받는 가장 큰 금액. */
const MAX_USD = 1_000_000;

export interface BudgetAccount {
    broker: string;
    /** 저장된 금액. null이면 제한이 없다. */
    saved: number | null;
    /** 저장한 뒤의 손익까지 더한 지금 예산. 모르면 null. */
    limit: number | null;
    /** 계좌의 달러. 못 읽었으면 null. */
    cash: number | null;
}

/**
 * 계좌마다 봇이 쓸 수 있는 돈. 비우면 그 계좌의 달러 전부이고 0이면 새로 사지 않는다.
 *
 * 빈칸과 0의 뜻이 정반대라 `type="number"`를 쓰지 않는다: 그 칸은 "3,000"처럼 읽지 못하는 글자를 빈칸으로 돌려준다.
 */
export function BotBudgets({
    accounts,
    only,
    onMessage,
}: {
    accounts: readonly BudgetAccount[];
    /** 작은 돈을 그 묶음에만 쓰는 규칙이 켜져 있는가(1배 ETF, 3배 ETF). */
    only: { etf: boolean; lev: boolean };
    onMessage: (text: string | null) => void;
}) {
    const queryClient = useQueryClient();
    const [typed, setTyped] = useState<Record<string, string>>({});
    const changed = Object.keys(typed);

    const save = useMutation({
        mutationFn: async () => {
            for (const broker of changed) {
                const text = typed[broker]!;
                const value = text === '' ? null : Number(text);
                await api.updateConfig({ type: 'config', key: `bot_budget_${broker}`, value });
            }
        },
        onMutate: () => onMessage(null),
        onSuccess: async () => {
            // 새 값을 읽은 뒤에 비운다. 먼저 비우면 앞의 금액이 잠깐 보인다.
            await queryClient.invalidateQueries({ queryKey: ['config'] });
            setTyped({});
            onMessage('설정이 저장되었습니다');
        },
        onError: (err) =>
            onMessage(`오류: ${err instanceof ApiError ? err.displayMessage : err.message}`),
        onSettled: () => queryClient.invalidateQueries({ queryKey: ['status'] }),
    });

    const problemOf = (text: string) =>
        !Number.isFinite(Number(text))
            ? '숫자를 입력하세요'
            : Number(text) > MAX_USD
              ? '$1,000,000까지 적을 수 있습니다'
              : null;
    /** 이 금액으로 봇이 무엇을 사는가. */
    const buys = (amount: number) =>
        amount <= 0
            ? '새로 사지 않습니다. 봇이 든 주식의 손절과 청산은 계속합니다.'
            : amount < LEV_ONLY_USD
              ? only.lev && '3배 ETF만 삽니다. 손절이 없습니다.'
              : amount < ETF_ONLY_USD && only.etf && '1배 ETF만 삽니다.';

    return (
        <section className="border-line bg-card rounded-lg border p-4">
            <h2 className="text-sm font-semibold">봇 예산 ($)</h2>
            <p className="text-2xs mt-1 break-keep text-neutral-600">
                봇이 번 만큼 늘고 잃은 만큼 줄어듭니다. 다시 저장하면 그때부터 셉니다.
            </p>
            <ul className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
                {accounts.map(({ broker, saved, limit, cash }) => {
                    const id = `bot-budget-${broker}`;
                    const text = typed[broker];
                    const problem = text ? problemOf(text) : null;
                    const now =
                        text === undefined ? (limit ?? saved) : text === '' ? null : Number(text);
                    const isAdjusted = text === undefined && limit !== null && limit !== saved;
                    const note =
                        problem ??
                        [
                            isAdjusted && `손익을 반영해 지금 ${usd(limit)}입니다.`,
                            now !== null && buys(now),
                        ]
                            .filter(Boolean)
                            .join(' ');
                    return (
                        <li key={broker}>
                            <div className="flex items-baseline justify-between gap-2 text-xs">
                                <label htmlFor={id} className="text-neutral-400">
                                    {brokerLabel(broker)}
                                </label>
                                {cash !== null && (
                                    <span className="text-2xs text-neutral-500 tabular-nums">
                                        현금 {usd(cash)}
                                    </span>
                                )}
                            </div>
                            <input
                                id={id}
                                inputMode="decimal"
                                autoComplete="off"
                                placeholder="제한 없음"
                                aria-invalid={problem !== null}
                                aria-describedby={note ? `${id}-note` : undefined}
                                className={`bg-page mt-1 w-full rounded-lg border px-3 py-2 text-sm outline-none focus:border-neutral-500 ${
                                    problem ? 'border-red-500/50' : 'border-line'
                                }`}
                                value={text ?? (saved === null ? '' : String(saved))}
                                onChange={(e) => {
                                    const next = decimalInput(e.target.value);
                                    setTyped((prev) => ({ ...prev, [broker]: next }));
                                }}
                            />
                            {note && (
                                <p
                                    id={`${id}-note`}
                                    className={`text-2xs mt-1 break-keep ${problem ? 'text-red-400' : 'text-neutral-500'}`}
                                >
                                    {note}
                                </p>
                            )}
                        </li>
                    );
                })}
            </ul>
            {changed.length > 0 && (
                <div className="mt-3 flex items-center gap-2">
                    <button
                        type="button"
                        disabled={save.isPending || changed.some((b) => problemOf(typed[b]!))}
                        onClick={() => save.mutate()}
                        className="min-h-[44px] rounded-lg bg-blue-600 px-4 text-sm font-medium text-white hover:bg-blue-500 disabled:opacity-50"
                    >
                        저장
                    </button>
                    <button
                        type="button"
                        disabled={save.isPending}
                        onClick={() => setTyped({})}
                        className="border-line min-h-[44px] rounded-lg border px-4 text-sm text-neutral-400 hover:text-neutral-200 disabled:opacity-50"
                    >
                        취소
                    </button>
                </div>
            )}
        </section>
    );
}
