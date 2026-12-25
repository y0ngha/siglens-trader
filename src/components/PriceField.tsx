import { Fragment, type ReactNode } from 'react';
import { LevelChips } from '@/components/PriceLadder';
import { SheetHead } from '@/components/Sheet';
import { Chip, ChipRow, Choices, Row, Stepper } from '@/components/Stepper';
import { brokerLabel } from '@/lib/api';
import { useBasis } from '@/lib/useBasis';
import {
    priceText,
    signed,
    signedUsd,
    stepPercent,
    tone,
    usd,
    type BasisOf,
    type ExitBasis,
    type PricePresets,
} from '@/lib/trade';

/** 사고파는 창의 상자. */
export const FIELD_CARD = 'flex flex-col gap-1.5 rounded-lg border border-line bg-card px-3 py-2.5';
/** 현재가에서 이만큼 떨어진 가격은 잘못 친 것일 수 있어 노란색으로 적는다. */
const FAR_PRICE = 0.3;
const PORTIONS = [10, 25, 50, 100];
const BASIS_NAMES: Record<ExitBasis, string> = { now: '현재가', avg: '평단' };
/** 적은 가격이 하는 일. 가격칸의 이름이 된다. */
const ROLE_TONES: Record<string, string> = {
    손절: 'text-red-400',
    익절: 'text-green-400',
    '저가 매수': 'text-green-400',
    '돌파 매수': 'text-green-400',
};
export const isPriceRole = (name: string) => name in ROLE_TONES;
/** 천 달러부터는 센트를 뺀다. 한 줄을 넘으면 연달아 누르던 버튼이 밀려난다. */
const gainText = (gain: number) =>
    Math.abs(gain) < 1000 ? signedUsd(gain) : signedUsd(Math.round(gain)).replace('.00', '');

/** 창의 머리: 무엇을 하는가(`children`)와, 어느 계좌의 무엇이 지금 얼마인가. 뒤의 종목 머리는 자판이 올라오면 가려진다. */
export function TradeHead({
    broker,
    symbol,
    avgPrice,
    blended = false,
    price,
    changePct,
    children,
}: {
    broker: string;
    symbol: string;
    avgPrice: number | null;
    /** 봇의 주식까지 섞인 평단이다. */
    blended?: boolean;
    price: number | null;
    changePct: number | null | undefined;
    children: ReactNode;
}) {
    return (
        <SheetHead>
            <div className="flex items-center gap-3">
                <div className="shrink-0">{children}</div>
                {/* 자리가 모자라면 뒤의 것을 통째로 뺀다. 잘린 숫자는 다른 값으로 읽힌다. */}
                <div className="min-w-0 tabular-nums">
                    <p className="text-2xs h-[1.45em] overflow-hidden text-neutral-500">
                        {brokerLabel(broker)} {symbol}
                        {avgPrice != null && (
                            <span className="inline-block">
                                , {blended ? '봇 포함 ' : ''}평단 {usd(avgPrice)}
                            </span>
                        )}
                    </p>
                    <p className="h-[1.5em] overflow-hidden text-sm font-semibold">
                        {price != null && usd(price)}{' '}
                        {changePct != null && (
                            <span className={`inline-block text-xs font-normal ${tone(changePct)}`}>
                                {signed(changePct)}%
                            </span>
                        )}
                    </p>
                </div>
            </div>
        </SheetHead>
    );
}

/** 가격을 견줄 것. */
interface Reference {
    /** 현재가. 못 읽었으면 null이다. */
    price: number | null;
    /** 내 평단. 보유가 없거나, 봇의 주식과 섞여 셀 수 없으면 null이다. */
    avgPrice: number | null;
    /** 고른 기준을 무엇과 같이 기억하는가. */
    basisOf: BasisOf;
}
function useReference({ price, avgPrice, basisOf }: Reference) {
    const [chosen, setBasis] = useBasis(basisOf);
    const basis: ExitBasis = avgPrice == null ? 'now' : chosen;
    return { basis, setBasis, from: basis === 'avg' ? avgPrice : price };
}

interface ChipsProps {
    label: string;
    /** 지금 적혀 있는 가격. 시장가면 없다. */
    value: string | null;
    presets: PricePresets[];
    onPick: (text: string) => void;
}
/** 가격을 대신 적어 주는 한 줄: 무엇에서 잴지, 몇 %, 분석이 낸 가격. 가격칸 없이도 쓴다(시장가에서 누르면 그 가격의 지정가가 된다). */
export function PriceChips({
    label,
    value,
    presets,
    onPick,
    ...reference
}: ChipsProps & Reference) {
    return <Chips {...{ label, value, presets, onPick, reference }} {...useReference(reference)} />;
}
function Chips({
    label,
    value,
    presets,
    onPick,
    reference: { avgPrice, basisOf },
    basis,
    setBasis,
    from,
}: ChipsProps & { reference: Reference } & ReturnType<typeof useReference>) {
    return (
        <ChipRow
            // 매수와 매도는 다른 배지들이다. 넘겨 둔 자리를 물려받지 않는다.
            key={basisOf}
            label={`${label} 고르기`}
            value={value}
            lead={
                <Choices
                    small
                    label={`${label} 기준`}
                    options={[
                        ['now', BASIS_NAMES.now],
                        ['avg', BASIS_NAMES.avg],
                    ]}
                    value={basis}
                    // 보유가 없어도 자리는 둔다. 빼면 이 창에는 없는 것인 줄 안다.
                    disabled={avgPrice == null ? 'avg' : undefined}
                    onChange={setBasis}
                />
            }
        >
            {presets.map(({ percents, levels, isBlocked }, i) => (
                <Fragment key={i}>
                    {from != null &&
                        percents.map((pct) => {
                            const to = priceText(from * (1 + pct / 100));
                            return (
                                <Chip
                                    key={pct}
                                    label={`${BASIS_NAMES[basis]} ${signed(pct, 0)}%`}
                                    active={value === to}
                                    disabled={isBlocked?.(Number(to))}
                                    onClick={() => onPick(to)}
                                >
                                    {signed(pct, 0)}%
                                </Chip>
                            );
                        })}
                    <LevelChips
                        levels={levels}
                        chosen={value ? Number(value) : null}
                        onPick={(picked) => onPick(priceText(picked))}
                    />
                </Fragment>
            ))}
        </ChipRow>
    );
}

/**
 * 가격 하나를 정하는 칸: 이름과 손익, −값+, 배지 한 줄. 사고파는 가격, 손절, 익절, 정정이 모두 이것을 쓴다. 같은 것을 정할 때는 어디서나 같은
 * 자리에 같은 것이 있고, +와 −는 고른 기준에서 1%씩 움직인다.
 */
export function PriceField({
    label,
    name = label,
    how,
    value,
    placeholder,
    start,
    shares,
    presets,
    onType,
    onStep = onType,
    onPick = onType,
    ...reference
}: Reference & {
    /** 입력칸의 이름. */
    label: string;
    /** 보이는 이름. 적은 가격이 하는 일이면 색이 있다(`isPriceRole`). */
    name?: string;
    /** 그 가격에서 나가는 방식(시장가, 지정가). 다른 데서 말하지 않을 때만 적는다. */
    how?: string;
    value: string;
    placeholder?: string;
    /** 비었을 때 +, −가 움직이기 시작하는 가격. 없으면 현재가다. */
    start?: number;
    /** 이 가격에 팔릴 수량. 사는 가격이거나 이 가격 하나로 손익을 셀 수 없으면 없다. */
    shares?: number;
    presets?: PricePresets[];
    onType: (text: string) => void;
    onStep?: (text: string) => void;
    onPick?: (text: string) => void;
}) {
    const base = useReference(reference);
    const { price, avgPrice } = reference;
    const at = Number(value) || 0;
    const away = at > 0 && price ? at / price - 1 : null;
    const hasGain = avgPrice != null && shares != null;
    const gain = hasGain && at > 0 && (at / avgPrice - 1) * 100;
    return (
        <>
            <Row
                tall={hasGain}
                name={
                    <>
                        <span
                            className={ROLE_TONES[name]}
                            data-testid={isPriceRole(name) ? 'price-role' : undefined}
                        >
                            {name}
                        </span>{' '}
                        {how && (
                            <span className="text-2xs font-normal text-neutral-500">{how}</span>
                        )}
                    </>
                }
                hint={
                    <>
                        {gain !== false && (
                            <span className={`block text-xs ${tone(gain)}`}>
                                {shares! >= 1
                                    ? `${gainText((at - avgPrice!) * shares!)} (${signed(gain, 1)}%)`
                                    : `${signed(gain, 1)}%`}
                            </span>
                        )}
                        {away != null && (
                            <span className={Math.abs(away) >= FAR_PRICE ? 'text-yellow-500' : ''}>
                                {at === price ? '현재가' : `현재가에서 ${signed(away * 100, 1)}%`}
                            </span>
                        )}
                    </>
                }
            >
                <Stepper
                    label={label}
                    decimal
                    value={value}
                    placeholder={placeholder}
                    onChange={onType}
                    onStep={(direction) => {
                        const now = at || start || price;
                        // 시세를 못 읽어도 적은 가격에서는 움직인다.
                        if (now) onStep(priceText(stepPercent(now, base.from ?? now, direction)));
                    }}
                />
            </Row>
            {presets && <Chips {...{ label, value, presets, onPick, reference }} {...base} />}
        </>
    );
}

/** 수량 하나를 정하는 칸: 이름과 사정, −값+, 가진 것(쓸 수 있는 현금)의 몇 %. */
export function QuantityField({
    label = '수량',
    value,
    max,
    isCapped = false,
    hint,
    onChange,
    onMax,
}: {
    label?: string;
    value: string;
    /** 최대 수량. 모르면 null이다. */
    max: number | null;
    /** +로 최대를 넘지 않는다. 사는 수량은 넘을 수 있다: 걸어 두는 매수의 현금은 나갈 때의 것이다. */
    isCapped?: boolean;
    hint?: ReactNode;
    onChange: (text: string) => void;
    /** "최대"를 눌렀다. 없으면 그 수량을 적는다. */
    onMax?: () => void;
}) {
    const quantity = Number(value) || 0;
    const set = (next: number) => onChange(String(Math.max(1, Math.floor(next) || 1)));
    return (
        <>
            <Row name="수량" hint={hint}>
                <Stepper
                    label={label}
                    value={value}
                    onChange={onChange}
                    onStep={(direction) => {
                        const next = quantity + direction;
                        set(isCapped && max ? Math.min(max, next) : next);
                    }}
                />
            </Row>
            <div className="-my-1.5 flex flex-wrap gap-x-1.5">
                {PORTIONS.map((portion) => (
                    <Chip
                        key={portion}
                        disabled={!max}
                        active={portion === 100 ? !!max && quantity === max : undefined}
                        onClick={() =>
                            portion === 100 && onMax ? onMax() : set(((max ?? 0) * portion) / 100)
                        }
                        className={portion === 100 ? 'flex-[2] basis-24' : 'flex-1'}
                    >
                        {portion === 100 ? `최대${max == null ? '' : ` ${max}주`}` : `${portion}%`}
                    </Chip>
                ))}
            </div>
        </>
    );
}
