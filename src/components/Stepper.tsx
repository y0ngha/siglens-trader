import { useEffect, useRef, type ReactNode } from 'react';
import { decimalInput, integerInput } from '@/lib/trade';

const STEP = 'min-h-11 w-11 shrink-0 text-lg text-neutral-400 active:bg-fill disabled:opacity-40';

/** 줄이기, 입력칸, 늘리기를 한 상자로. 입력칸을 누르면 글자가 모두 선택돼 바로 새 값을 칠 수 있다. */
export function Stepper({
    label,
    value,
    onChange,
    onStep,
    decimal = false,
    placeholder,
    inputLabel = label,
}: {
    label: string;
    value: string;
    onChange: (text: string) => void;
    onStep: (direction: 1 | -1) => void;
    decimal?: boolean;
    placeholder?: string;
    /** 입력칸의 이름이 버튼과 다를 때. */
    inputLabel?: string;
}) {
    return (
        <div className="border-line-strong bg-card focus-within:border-ink flex min-w-0 items-stretch overflow-hidden rounded-lg border">
            <button
                type="button"
                aria-label={`${label} 줄이기`}
                onClick={() => onStep(-1)}
                className={STEP}
            >
                −
            </button>
            <input
                aria-label={inputLabel}
                inputMode={decimal ? 'decimal' : 'numeric'}
                value={value}
                placeholder={placeholder}
                onFocus={(e) => e.target.select()}
                onChange={(e) => onChange((decimal ? decimalInput : integerInput)(e.target.value))}
                className="text-ink min-h-11 w-full min-w-0 bg-transparent text-center font-mono font-medium outline-none"
            />
            <button
                type="button"
                aria-label={`${label} 늘리기`}
                onClick={() => onStep(1)}
                className={STEP}
            >
                +
            </button>
        </div>
    );
}

/** 하나만 고르는 것: 회색 띠 하나에서 고른 칸만 떠 보인다. 누르면 무엇이 일어나는 버튼과 모양이 다르다. */
export function Choices<T extends string | number>({
    label,
    options,
    value,
    onChange,
    small = false,
    className = '',
}: {
    label: string;
    /** 색을 주면 골랐을 때 그 색이다(매수, 매도). */
    options: ReadonlyArray<readonly [value: T, text: string, tone?: string]>;
    value: T;
    onChange: (value: T) => void;
    /** 배지와 한 줄에 놓는 높이. 누르는 자리는 그대로 44px이다. */
    small?: boolean;
    className?: string;
}) {
    return (
        <div
            className={`flex ${
                small
                    ? 'before:bg-fill relative shrink-0 before:absolute before:inset-x-0 before:inset-y-1.5 before:rounded-full'
                    : 'bg-fill rounded-lg'
            } ${className}`}
            role="radiogroup"
            aria-label={label}
        >
            {options.map(([option, text, tone]) => (
                <button
                    key={option}
                    type="button"
                    role="radio"
                    aria-checked={value === option}
                    onClick={() => onChange(option)}
                    className={`relative min-h-11 min-w-0 flex-1 ${small ? 'text-2xs px-0.5' : 'p-1 text-xs'}`}
                >
                    <span
                        className={`flex items-center justify-center whitespace-nowrap ${
                            small ? 'h-7 rounded-full px-2.5' : 'h-9 rounded-md px-1.5'
                        } ${
                            value === option
                                ? (tone ?? 'bg-thumb text-ink font-medium shadow-sm')
                                : 'text-neutral-400'
                        }`}
                    >
                        {text}
                    </span>
                </button>
            ))}
        </div>
    );
}

/** 대신 적어 주는 값(분석이 낸 가격, 몇 %). 테두리만 있어 고르는 띠나 주문 버튼과 섞이지 않는다. 지금 적힌 값이면 진하다. */
export function Chip({
    children,
    label,
    active,
    disabled = false,
    onClick,
    className = '',
}: {
    children: ReactNode;
    /** 눈에 보이는 글자만으로 무엇인지 모를 때의 이름. */
    label?: string;
    /** 지금 적혀 있는 값인가. 눌러도 상태가 남지 않는 것(절반, 10%)이면 주지 않는다. */
    active?: boolean;
    disabled?: boolean;
    onClick: () => void;
    className?: string;
}) {
    return (
        <button
            type="button"
            aria-label={label}
            aria-pressed={active}
            disabled={disabled}
            onClick={onClick}
            className={`min-h-11 shrink-0 text-xs text-neutral-200 disabled:opacity-30 ${className}`}
        >
            <span
                className={`flex h-8 items-center justify-center gap-1 rounded-full border px-3 whitespace-nowrap ${
                    active ? 'border-ink bg-fill font-medium' : 'border-line-strong'
                }`}
            >
                {children}
            </span>
        </button>
    );
}

/** `px-3`. */
const ROW_PAD_PX = 12;
/** 옆으로 넘기는 추천들. 상자의 끝까지 닿아, 잘린 것이 아니라 더 있는 것으로 보인다. */
export function ChipRow({ label, children }: { label: string; children: ReactNode }) {
    const ref = useRef<HTMLDivElement>(null);
    const chosen = useRef<string | null>(null);
    // 고른 것이 가려져 있으면 보이는 데까지 넘긴다. 고른 것이 바뀔 때만 한다: 시세가 올 때마다 하면 넘겨 보던 것이 되돌아간다.
    useEffect(() => {
        const row = ref.current!;
        const chip = row.querySelector<HTMLElement>('[aria-pressed="true"]');
        const name = chip?.textContent ?? null;
        if (name === chosen.current) return;
        chosen.current = name;
        if (!chip) return;
        const most = chip.offsetLeft - ROW_PAD_PX;
        const least = chip.offsetLeft + chip.offsetWidth + ROW_PAD_PX - row.clientWidth;
        row.scrollLeft = Math.max(least, Math.min(most, row.scrollLeft));
    });
    return (
        <div
            ref={ref}
            role="group"
            aria-label={label}
            className="scrollbar-hide relative -mx-3 -my-1.5 flex items-center gap-1.5 overflow-x-auto px-3"
        >
            {children}
        </div>
    );
}

/**
 * 한 줄: 왼쪽에 이름과 그 아래 짧은 사정, 오른쪽에 조작하는 것. 줄마다 같은 자리라 훑기 쉽다. 좁은 칸(호가창 옆)에서는 이름과 사정이
 * 윗줄, 조작하는 것이 아랫줄이다.
 */
export function Row({
    name,
    hint,
    aside,
    children,
}: {
    name: ReactNode;
    hint?: ReactNode;
    /** 이름과 조작하는 것 사이의 버튼. 세로 가운데에 맞춘다. */
    aside?: ReactNode;
    children: ReactNode;
}) {
    return (
        <div className="@container">
            <div className="flex flex-col gap-1 @2xs:flex-row @2xs:items-center @2xs:gap-3">
                <div className="flex min-w-0 flex-1 items-baseline justify-between gap-2 @2xs:block">
                    <div className="text-ink text-sm font-medium">{name}</div>
                    {hint && <div className="text-2xs text-neutral-500 tabular-nums">{hint}</div>}
                </div>
                {aside}
                <div className="@2xs:w-48 @2xs:shrink-0">{children}</div>
            </div>
        </div>
    );
}
