import { useEffect, useRef, type ReactNode } from 'react';
import { decimalInput, integerInput } from '@/lib/trade';

const STEP = 'min-h-11 w-11 shrink-0 text-lg text-neutral-400 active:bg-fill disabled:opacity-40';

/**
 * 줄이기, 입력칸, 늘리기를 한 상자로. 입력칸을 누르면 글자가 모두 선택돼 바로 새 값을 칠 수 있다. 부호와 단위가 있으면(-5%) 숫자만 고치고, 그
 * 옆을 눌러도 입력칸이 잡힌다.
 */
export function Stepper({
    label,
    value,
    onChange,
    onStep,
    decimal = false,
    placeholder,
    sign,
    unit,
}: {
    label: string;
    value: string;
    onChange: (text: string) => void;
    onStep: (direction: 1 | -1) => void;
    decimal?: boolean;
    placeholder?: string;
    sign?: string;
    unit?: string;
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
            <label className="text-ink flex min-w-0 flex-1 cursor-text items-center justify-center font-mono font-medium">
                {sign}
                <input
                    aria-label={label}
                    // 부호와 단위는 입력칸 밖에 있어, 화면을 읽을 때 숫자만 들린다.
                    aria-description={unit && `${sign ?? ''}${value}${unit}`}
                    inputMode={decimal ? 'decimal' : 'numeric'}
                    value={value}
                    placeholder={placeholder}
                    onFocus={(e) => e.target.select()}
                    onChange={(e) =>
                        onChange((decimal ? decimalInput : integerInput)(e.target.value))
                    }
                    style={unit ? { width: `${Math.max(1, value.length)}ch` } : undefined}
                    className={`min-h-11 min-w-0 bg-transparent text-center outline-none ${unit ? '' : 'w-full'}`}
                />
                {unit}
            </label>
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

/** 하나만 고르는 것: 회색 띠 하나에서 고른 칸만 떠 보인다. 누르면 무엇이 일어나는 버튼과 모양이 다르다. 이미 고른 칸을 또 눌러도 아무 일도 없다. */
export function Choices<T extends string | number>({
    label,
    options,
    value,
    onChange,
    small = false,
    fluid = false,
    disabled,
    className = '',
}: {
    label: string;
    /** 색을 주면 골랐을 때 그 색이다(매수, 매도). */
    options: ReadonlyArray<readonly [value: T, text: string, tone?: string]>;
    /** 아직 정하지 않았으면 null이고, 떠 있는 칸이 없다. */
    value: T | null;
    onChange: (value: T) => void;
    /** 배지와 한 줄에 놓는 높이. 누르는 자리는 그대로 44px이다. */
    small?: boolean;
    /** 좁은 칸(호가창 옆)에서는 줄 하나를 다 쓰고 글자 옆의 여백을 줄인다. 넷이 나란하면 마지막 것이 상자 밖으로 나간다. */
    fluid?: boolean;
    /** 지금은 고를 수 없는 것들. 흐리게 둔다. */
    disabled?: readonly T[];
    className?: string;
}) {
    return (
        <div
            className={`flex ${
                small
                    ? 'before:bg-fill relative shrink-0 before:absolute before:inset-x-0 before:inset-y-1.5 before:rounded-full'
                    : 'bg-fill rounded-lg'
            } ${fluid ? 'w-full @[15rem]:w-auto' : ''} ${className}`}
            role="radiogroup"
            aria-label={label}
        >
            {options.map(([option, text, tone]) => (
                <button
                    key={option}
                    type="button"
                    role="radio"
                    aria-checked={value === option}
                    disabled={disabled?.includes(option)}
                    onClick={() => value !== option && onChange(option)}
                    className={`relative min-h-11 min-w-0 disabled:opacity-40 ${fluid ? 'flex-auto' : 'flex-1'} ${small ? 'text-2xs px-0.5' : 'p-1 text-xs'}`}
                >
                    <span
                        className={`flex items-center justify-center whitespace-nowrap ${
                            small
                                ? `h-7 rounded-full ${fluid ? 'px-0 @[15rem]:px-2.5' : 'px-2.5'}`
                                : 'h-9 rounded-md px-1.5'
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

/** 오른쪽 끝에서 배지가 흐려지는 폭(`pr-5`). */
const FADE_PX = 20;
/**
 * 옆으로 넘기는 추천들. 더 있는 것은 오른쪽 끝에서 흐려진다. **배지의 처음에서만 멈춘다**: 왼쪽이 잘린 가격($185.71의 "35.71")은 다른 가격으로
 * 읽힌다. 저절로 넘기지 않는다: 적힌 가격은 바로 위 칸에 있고, 넘기면 앞의 %가 가려진다. 배지를 정하는 것(`lead`)은 넘겨도 왼쪽에 남고, 좁은
 * 칸(호가창 옆)에서는 윗줄로 올라간다. `lead`가 넓으면(`wide`) 더 일찍 올라간다: 옆에 배지가 둘은 보여야 한다.
 */
export function ChipRow({
    label,
    lead,
    wide = false,
    children,
}: {
    label: string;
    /** 배지를 정하는 것(무엇에서 재는가). */
    lead?: ReactNode;
    wide?: boolean;
    children: ReactNode;
}) {
    const ref = useRef<HTMLDivElement>(null);
    /** 이 배지가 흐려지지 않고 다 보이면서, 맨 앞이 어느 배지의 처음인 자리. 칸보다 넓은 배지면 그 배지의 처음이다. */
    const stopFor = (chip: HTMLElement) => {
        const row = ref.current!;
        const least = chip.offsetLeft + chip.offsetWidth + FADE_PX - row.clientWidth;
        const starts = ([...row.children] as HTMLElement[]).map(
            (each) => each.offsetLeft - (row.firstElementChild as HTMLElement).offsetLeft,
        );
        const own = starts[[...row.children].indexOf(chip)]!;
        return { least, stop: Math.min(own, starts.find((at) => at >= least) ?? own) };
    };
    // 끝까지 밀어도 배지의 처음에서 멈추게, 모자란 만큼 뒤에 빈칸을 둔다.
    useEffect(() => {
        const last = ref.current!.lastElementChild;
        if (!last) return;
        const { least, stop } = stopFor(last as HTMLElement);
        ref.current!.style.setProperty('--tail', `${least > 0 ? Math.max(0, stop - least) : 0}px`);
    });
    return (
        <div role="group" aria-label={label} className="@container -mx-3 -my-1.5">
            <div className={`flex flex-col ${wide ? '@xs:flex-row' : '@3xs:flex-row'}`}>
                {lead && (
                    <div className={`flex shrink-0 px-3 ${wide ? '@xs:pr-0' : '@3xs:pr-0'}`}>
                        {lead}
                    </div>
                )}
                <div
                    ref={ref}
                    // 끝에서 흐려진 배지를 눌렀으면 다 보이게 넘긴다.
                    onClick={(e) => {
                        const chip = (e.target as Element).closest('button');
                        if (!chip) return;
                        const { least, stop } = stopFor(chip);
                        if (e.currentTarget.scrollLeft < least) e.currentTarget.scrollLeft = stop;
                    }}
                    className={`scrollbar-hide relative flex min-w-0 flex-1 snap-x snap-mandatory scroll-pr-5 scroll-pl-3 gap-1.5 overflow-x-auto [mask-image:linear-gradient(to_right,transparent,black_0.375rem,black_calc(100%-1.25rem),transparent)] pr-5 pl-3 *:snap-start after:-ml-1.5 after:w-(--tail) after:shrink-0 after:content-[''] motion-safe:scroll-smooth ${
                        lead
                            ? wide
                                ? '@xs:scroll-pl-1.5 @xs:pl-1.5'
                                : '@3xs:scroll-pl-1.5 @3xs:pl-1.5'
                            : ''
                    }`}
                >
                    {children}
                </div>
            </div>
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
    tall = false,
    children,
}: {
    name: ReactNode;
    hint?: ReactNode;
    /** 값을 적으면 사정이 두 줄로 생긴다. 그 자리를 미리 비워 두어, 연달아 누르는 버튼이 손가락 밑에서 움직이지 않게 한다. */
    tall?: boolean;
    children: ReactNode;
}) {
    return (
        <div className="@container">
            <div
                className={`flex flex-col gap-1 @2xs:flex-row @2xs:items-center @2xs:gap-2 ${tall ? '@2xs:min-h-15' : ''}`}
            >
                <div
                    className={`flex min-w-0 flex-1 items-baseline justify-between gap-2 @2xs:block ${tall ? 'min-h-10 @2xs:min-h-0' : ''}`}
                >
                    <div className="text-ink text-sm font-medium break-keep">{name}</div>
                    {hint && (
                        <div className="text-2xs text-right text-neutral-500 tabular-nums @2xs:text-left">
                            {hint}
                        </div>
                    )}
                </div>
                <div className="@2xs:w-44 @2xs:shrink-0">{children}</div>
            </div>
        </div>
    );
}
