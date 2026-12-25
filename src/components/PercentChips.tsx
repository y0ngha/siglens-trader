import { Chip, Choices } from '@/components/Stepper';
import { priceText, signed, type ExitBasis } from '@/lib/trade';

const NAMES: Record<ExitBasis, string> = { now: '현재가', avg: '평단' };

/** 현재가와 평단 가운데 하나. 평단이 없으면 고를 것이 없어 이름만 적는다. */
export function BasisChoice({
    label,
    value,
    hasAvg = true,
    onChange,
}: {
    label: string;
    value: ExitBasis;
    hasAvg?: boolean;
    onChange: (basis: ExitBasis) => void;
}) {
    return hasAvg ? (
        <Choices
            small
            label={label}
            options={[
                ['now', NAMES.now],
                ['avg', NAMES.avg],
            ]}
            value={value}
            onChange={onChange}
        />
    ) : (
        <span className="text-2xs text-neutral-400">{NAMES.now}</span>
    );
}

/** 기준에서 몇 %인 가격을 대신 적어 주는 배지들. */
export function PercentChips({
    basis,
    from,
    percents,
    text,
    isBlocked,
    onPick,
}: {
    basis: ExitBasis;
    /** 기준의 가격. */
    from: number;
    percents: readonly number[];
    /** 지금 적혀 있는 가격. */
    text: string | null;
    /** 고를 수 없는 가격인가. */
    isBlocked?: (price: number) => boolean;
    onPick: (text: string) => void;
}) {
    return percents.map((pct) => {
        const to = priceText(from * (1 + pct / 100));
        return (
            <Chip
                key={pct}
                label={`${NAMES[basis]} ${signed(pct, 0)}%`}
                active={text === to}
                disabled={isBlocked?.(Number(to))}
                onClick={() => onPick(to)}
            >
                {signed(pct, 0)}%
            </Chip>
        );
    });
}
