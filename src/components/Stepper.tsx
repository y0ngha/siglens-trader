import { decimalInput, integerInput } from '@/lib/trade';

const BUTTON =
    'min-h-11 min-w-11 shrink-0 rounded bg-[#1f1f1f] text-lg text-neutral-200 active:bg-[#2a2a2a]';

/** 줄이기, 입력칸, 늘리기 한 줄. 입력칸을 누르면 글자가 모두 선택돼 바로 새 값을 칠 수 있다. */
export function Stepper({
    label,
    value,
    onChange,
    onStep,
    decimal = false,
    placeholder,
}: {
    label: string;
    value: string;
    onChange: (text: string) => void;
    onStep: (direction: 1 | -1) => void;
    decimal?: boolean;
    placeholder?: string;
}) {
    return (
        <div className="flex items-center gap-1">
            <button
                type="button"
                aria-label={`${label} 줄이기`}
                onClick={() => onStep(-1)}
                className={BUTTON}
            >
                −
            </button>
            <input
                aria-label={label}
                inputMode={decimal ? 'decimal' : 'numeric'}
                value={value}
                placeholder={placeholder}
                onFocus={(e) => e.target.select()}
                onChange={(e) => onChange((decimal ? decimalInput : integerInput)(e.target.value))}
                className="min-h-11 w-full min-w-0 rounded border border-[#262626] bg-[#0a0a0a] px-1 text-center font-mono"
            />
            <button
                type="button"
                aria-label={`${label} 늘리기`}
                onClick={() => onStep(1)}
                className={BUTTON}
            >
                +
            </button>
        </div>
    );
}

/** 하나만 고르는 버튼 묶음. */
export function Choices<T extends string | number>({
    label,
    options,
    value,
    onChange,
    className = '',
}: {
    label: string;
    options: ReadonlyArray<readonly [T, string]>;
    value: T;
    onChange: (value: T) => void;
    className?: string;
}) {
    return (
        <div className={`flex gap-1 ${className}`} role="radiogroup" aria-label={label}>
            {options.map(([option, text]) => (
                <button
                    key={option}
                    type="button"
                    role="radio"
                    aria-checked={value === option}
                    onClick={() => onChange(option)}
                    className={`min-h-11 flex-1 rounded px-1 text-xs ${
                        value === option
                            ? 'bg-[#2a2a2a] text-neutral-100'
                            : 'bg-[#1a1a1a] text-neutral-500'
                    }`}
                >
                    {text}
                </button>
            ))}
        </div>
    );
}
