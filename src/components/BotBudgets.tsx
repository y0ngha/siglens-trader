import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api, ApiError, brokerLabel } from '@/lib/api';
import { refreshMine } from '@/lib/refresh';
import { decimalInput, signedUsd, usd } from '@/lib/trade';

/** 이보다 적은 돈은 지수 ETF 한 묶음에만 쓴다. 서버의 `CASH_BRACKET_LEV_USD`, `CASH_BRACKET_ETF_USD`와 같다. */
const LEV_ONLY_USD = 1_500;
const ETF_ONLY_USD = 3_000;
/** 서버가 받는 가장 큰 금액. */
const MAX_USD = 1_000_000;

export interface BudgetAccount {
    broker: string;
    /** 저장된 금액. null이면 제한이 없다. */
    saved: number | null;
    /** 저장한 뒤의 손익을 더한 지금 예산. 아직 모르면 null. */
    limit: number | null;
    /** 저장한 뒤의 손익. */
    realized: number;
    /** 봇이 든 주식의 원가. 예산에서 이만큼은 이미 썼다. */
    invested: number;
    /** 계좌의 달러. 못 읽었으면 null. */
    cash: number | null;
}

const textOf = (amount: number | null) =>
    amount === null ? '' : String(Math.round(amount * 100) / 100);
/** 빈칸(제한 없음)과 0은 다르다. */
const isSame = (a: string, b: string) =>
    a === b || (a !== '' && b !== '' && Number(a) === Number(b));
const problemOf = (text: string) =>
    !Number.isFinite(Number(text))
        ? '숫자를 입력하세요'
        : Number(text) > MAX_USD
          ? '$1,000,000까지 적을 수 있습니다'
          : null;

/**
 * 계좌마다 봇이 쓸 수 있는 돈. 비우면 그 계좌의 달러 전부이고 0이면 새로 사지 않는다. 칸에는 처음 저장한 금액이 아니라 손익을 더한 지금 금액이
 * 있다 — 적는 금액이 곧 지금부터의 예산이다.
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
    const forget = (brokers: readonly string[]) =>
        setTyped((prev) =>
            Object.fromEntries(Object.entries(prev).filter(([b]) => !brokers.includes(b))),
        );

    const rows = accounts.map((account) => {
        const now = account.limit ?? account.saved;
        const written = typed[account.broker];
        const text = written ?? textOf(now);
        // 손익으로 0이 된 예산에 적은 0은 지금 금액과 뜻이 다르다: 저장해야 봇이 다시 벌어도 사지 않는다.
        const isOff = written !== undefined && isSame(text, '0');
        const isChanged = isOff ? account.saved !== 0 : !isSame(text, textOf(now));
        return {
            ...account,
            text,
            isChanged,
            problem: problemOf(text),
            amount: !isChanged ? now : text === '' ? null : Number(text),
        };
    });
    const changed = rows.filter((row) => row.isChanged);

    const save = useMutation({
        mutationFn: async () => {
            const done: string[] = [];
            const failed: string[] = [];
            // 손대지 않은 계좌는 보내지 않는다: 저장하면 손익을 처음부터 다시 센다.
            for (const { broker, amount } of changed) {
                try {
                    await api.updateConfig({
                        type: 'config',
                        key: `bot_budget_${broker}`,
                        value: amount,
                    });
                    done.push(broker);
                } catch (err) {
                    const why = err instanceof ApiError ? err.displayMessage : String(err);
                    failed.push(`${brokerLabel(broker)}: ${why}`);
                }
            }
            void refreshMine(queryClient, ['status']);
            // 새 값을 읽은 뒤에 비운다. 먼저 비우면 앞의 금액이 잠깐 보인다.
            await queryClient.invalidateQueries({ queryKey: ['config'] });
            forget(done);
            onMessage(failed.length > 0 ? `오류: ${failed.join(', ')}` : '설정이 저장되었습니다');
        },
        onMutate: () => onMessage(null),
    });

    /** 봇이 무엇을 사는가. 서버처럼 예산 전체가 아니라 남은 돈으로 본다(`budgetCash`, `cashBracket`). */
    const buys = ({ amount, invested, cash }: { amount: number | null } & BudgetAccount) => {
        if (amount === 0) {
            return '새로 사지 않습니다. 봇이 든 주식의 손절과 청산은 계속합니다.';
        }
        const left =
            amount === null ? cash : Math.min(cash ?? Infinity, Math.max(0, amount - invested));
        if (left === null) return null;
        if (left <= 0) {
            return amount !== null && amount <= invested
                ? `이미 ${usd(invested)}어치를 사서 새로 사지 않습니다.`
                : '달러가 없어 새로 사지 않습니다.';
        }
        if (left < LEV_ONLY_USD) {
            return only.lev && `지금 남은 ${usd(left)}로는 3배 ETF만 삽니다. 손절이 없습니다.`;
        }
        return left < ETF_ONLY_USD && only.etf && `지금 남은 ${usd(left)}로는 1배 ETF만 삽니다.`;
    };

    return (
        <section className="border-line bg-card rounded-lg border p-4">
            <h2 className="text-sm font-semibold">봇 예산 ($)</h2>
            <p className="text-2xs mt-1 break-keep text-neutral-600">
                봇이 번 만큼 늘고 잃은 만큼 줄어듭니다.
            </p>
            <ul className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
                {rows.map((row) => {
                    const { broker, saved, limit, realized, cash, text, isChanged, problem } = row;
                    const id = `bot-budget-${broker}`;
                    const isAdjusted =
                        !isChanged && saved !== null && limit !== null && limit !== saved;
                    const note =
                        problem ??
                        [isAdjusted && `${usd(saved)}에서 손익 ${signedUsd(realized)}.`, buys(row)]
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
                                disabled={save.isPending}
                                aria-invalid={problem !== null}
                                aria-describedby={note ? `${id}-note` : undefined}
                                className={`bg-page mt-1 w-full rounded-lg border px-3 py-2 text-sm outline-none focus:border-neutral-500 disabled:opacity-50 ${
                                    problem ? 'border-red-500/50' : 'border-line'
                                }`}
                                value={text}
                                onChange={(e) => {
                                    const next = decimalInput(e.target.value);
                                    setTyped((prev) => ({ ...prev, [broker]: next }));
                                }}
                                // 되돌려 놓은 칸은 다시 지금 금액을 따라간다. 적는 중에 놓으면 "4000."의 점이 사라진다.
                                onBlur={() => !isChanged && forget([broker])}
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
                        disabled={save.isPending || changed.some((row) => row.problem)}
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
