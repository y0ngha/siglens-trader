import { Fragment, type ReactNode } from 'react';
import { LevelChips } from '@/components/PriceLadder';
import { SheetHead } from '@/components/Sheet';
import { Chip, ChipRow, Choices, Row, Stepper } from '@/components/Stepper';
import { brokerLabel, type TriggerBasis } from '@/lib/api';
import { useBasis } from '@/lib/useBasis';
import {
    priceText,
    roleTone,
    signed,
    signedPct,
    signedUsd,
    stepDaily,
    stepPercent,
    toDailyPct,
    tone,
    usd,
    type BasisOf,
    type DailyPct,
    type ExitBasis,
    type PricePresets,
} from '@/lib/trade';

/** 사고파는 창의 상자. */
export const FIELD_CARD = 'flex flex-col gap-1.5 rounded-lg border border-line bg-card px-3 py-2.5';
/** 현재가에서 이만큼 떨어진 가격은 잘못 친 것일 수 있어 노란색으로 적는다. */
const FAR_PRICE = 0.3;
const PORTIONS = [10, 25, 50, 100];
/** 무엇에서 재는가. 현재가와 평단에서 재면 가격이 정해지고, 종가와 시가에서 재면 날마다 그날 값으로 다시 센다. */
type Basis = ExitBasis | TriggerBasis;
const BASIS_NAMES: Record<Basis, string> = {
    now: '현재가',
    avg: '평단',
    prev_close: '종가',
    open: '시가',
};
const PRICE_BASES = ['now', 'avg'] as const;
const DAILY_BASES = ['prev_close', 'open'] as const;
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
/** 무엇에서 잴지 고르는 칸. 배지 줄의 맨 앞이다. */
function BasisChoices({
    label,
    value,
    hasAvg,
    onPrice,
    onDaily,
}: {
    label: string;
    value: Basis;
    hasAvg: boolean;
    onPrice: (basis: ExitBasis) => void;
    onDaily?: (basis: TriggerBasis) => void;
}) {
    const bases: readonly Basis[] = onDaily ? [...PRICE_BASES, ...DAILY_BASES] : PRICE_BASES;
    return (
        <Choices
            small
            fluid={onDaily != null}
            label={`${label} 기준`}
            options={bases.map((basis) => [basis, BASIS_NAMES[basis]] as const)}
            value={value}
            // 보유가 없어도 자리는 둔다. 빼면 이 창에는 없는 것인 줄 안다.
            disabled={hasAvg ? undefined : ['avg']}
            onChange={(basis) =>
                basis === 'now' || basis === 'avg' ? onPrice(basis) : onDaily!(basis)
            }
        />
    );
}

/** 이 가격에 팔면 평단에서 얼마인가. 수량을 아직 적지 않았으면 %만이다. */
function Gain({ at, avgPrice, shares }: { at: number; avgPrice: number; shares: number }) {
    const pct = (at / avgPrice - 1) * 100;
    return (
        <span className={`block text-xs ${tone(pct)}`}>
            {shares >= 1
                ? `${gainText((at - avgPrice) * shares)} (${signed(pct, 1)}%)`
                : `${signed(pct, 1)}%`}
        </span>
    );
}
/** 이름: 가격이 하는 일이면 색이 있다. 그 옆에 나가는 방식을 작게. */
function RoleName({ name, how }: { name: string; how?: string }) {
    return (
        <>
            <span className={roleTone(name)} data-testid={roleTone(name) && 'price-role'}>
                {name}
            </span>{' '}
            {how && <span className="text-2xs font-normal text-neutral-500">{how}</span>}
        </>
    );
}

/** 종가나 시가에서 잴 때 가격 대신 정하는 것: 몇 %. 그 가격은 날마다 달라진다. */
interface Daily {
    basis: TriggerBasis;
    value: DailyPct;
    /** 지금 아는 기준으로 센 가격. 모르면 null이다. */
    at: number | null;
    /** 정규장이 열려 있는가. */
    isOpen: boolean;
    onChange: (value: DailyPct) => void;
}
interface FieldName {
    /** 보이는 이름. 적은 가격이 하는 일이면 색이 있다(`roleTone`). */
    name: string;
    /** 그 가격에서 나가는 방식(시장가, 지정가). 다른 데서 말하지 않을 때만 적는다. */
    how?: string;
}

/**
 * 가격 하나를 정하는 칸: 이름과 손익, −값+, 배지 한 줄(무엇에서 잴지, 몇 %, 분석이 낸 가격). 사고파는 가격, 손절, 익절, 정정이 모두 이것을
 * 쓴다. 같은 것을 정할 때는 어디서나 같은 자리에 같은 것이 있고, +와 −는 고른 기준에서 1%씩 움직인다.
 *
 * 시장가면 가격 없이 배지만 놓고(누르면 그 가격의 지정가가 된다), 종가나 시가를 고르면 가격 자리에서 %를 정한다. 셋이 한 칸이어야 기준을 누른
 * 버튼이 그대로 남는다: 다른 칸으로 갈아 끼우면 자판과 화면 읽기의 초점이 사라진다.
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
    daily,
    onDaily,
    ...reference
}: Reference &
    Partial<FieldName> & {
        /** 입력칸의 이름. */
        label: string;
        /** 적힌 가격. 시장가면 null이다. */
        value: string | null;
        placeholder?: string;
        /** 비었을 때 +, −가 움직이기 시작하는 가격. 없으면 현재가다. */
        start?: number;
        /** 이 가격에 팔릴 수량. 사는 가격이거나 이 가격 하나로 손익을 셀 수 없으면 없다. */
        shares?: number;
        presets?: PricePresets[];
        onType: (text: string) => void;
        onStep?: (text: string) => void;
        onPick?: (text: string) => void;
        /** 종가나 시가에서 재는 중이면 가격 대신 이것이다. */
        daily?: Daily | null;
        /** 종가나 시가를 골랐다(null이면 다시 현재가나 평단에서 재는 가격이다). 없으면 그 둘은 고를 수 없는 칸이다. */
        onDaily?: (basis: TriggerBasis | null) => void;
    }) {
    const { price, avgPrice, basisOf } = reference;
    const [chosen, setBasis] = useBasis(basisOf);
    const basis: ExitBasis = avgPrice == null ? 'now' : chosen;
    const from = basis === 'avg' ? avgPrice : price;
    const at = Number(value) || 0;
    const away = at > 0 && price ? at / price - 1 : null;
    const hasGain = avgPrice != null && shares != null;
    return (
        <>
            {daily ? (
                <PercentRow {...{ name, how, daily, shares, avgPrice }} />
            ) : (
                value != null && (
                    <Row
                        tall={hasGain}
                        name={<RoleName {...{ name, how }} />}
                        hint={
                            <>
                                {hasGain && at > 0 && <Gain {...{ at, avgPrice, shares }} />}
                                {away != null && (
                                    <span
                                        className={
                                            Math.abs(away) >= FAR_PRICE ? 'text-yellow-500' : ''
                                        }
                                    >
                                        {at === price
                                            ? '현재가'
                                            : `현재가에서 ${signed(away * 100, 1)}%`}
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
                                if (now) {
                                    onStep(priceText(stepPercent(now, from ?? now, direction)));
                                }
                            }}
                        />
                    </Row>
                )
            )}
            {presets && (
                <ChipRow
                    // 매수와 매도는 다른 배지들이다. 넘겨 둔 자리를 물려받지 않는다.
                    key={basisOf}
                    label={`${daily ? '퍼센트' : label} 고르기`}
                    value={daily ? String(signedPct(daily.value)) : value}
                    wide={onDaily != null}
                    lead={
                        <BasisChoices
                            label={label}
                            value={daily ? daily.basis : basis}
                            hasAvg={avgPrice != null}
                            onPrice={(next) => {
                                setBasis(next);
                                if (daily) onDaily!(null);
                            }}
                            onDaily={onDaily}
                        />
                    }
                >
                    {daily ? (
                        <PercentChips
                            daily={daily}
                            percents={presets.flatMap(({ percents }) => percents)}
                        />
                    ) : (
                        presets.map(({ percents, levels, isBlocked }, i) => (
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
                        ))
                    )}
                </ChipRow>
            )}
        </>
    );
}

/** 종가나 시가에서 몇 %. 가격칸과 같은 모양이고, 오르면(+)인지 내리면(-)인지는 +, −와 배지로 바꾼다. */
function PercentRow({
    name,
    how,
    daily: { basis, value, at, isOpen, onChange },
    shares,
    avgPrice,
    isPlaced = false,
}: FieldName & {
    daily: Daily;
    shares?: number;
    avgPrice: number | null;
    /** 이미 걸어 둔 예약이다. 방향은 바꿀 수 없다: 손절을 고치다가 익절이 되면 안 된다. */
    isPlaced?: boolean;
}) {
    const hasGain = avgPrice != null && shares != null;
    return (
        <Row
            tall={hasGain}
            name={<RoleName {...{ name, how }} />}
            hint={
                <>
                    {hasGain && at != null && <Gain {...{ at, avgPrice, shares }} />}
                    {at != null
                        ? `지금 기준 ${usd(at)}`
                        : basis === 'open' && !isOpen
                          ? '시가는 개장 때 정해짐'
                          : `${BASIS_NAMES[basis]} 확인 중`}
                </>
            }
        >
            <Stepper
                label="퍼센트"
                decimal
                sign={value.isUp ? '+' : '-'}
                unit="%"
                value={value.text}
                onChange={(text) => onChange({ ...value, text })}
                onStep={(direction) => {
                    const next = toDailyPct(stepDaily(signedPct(value), direction));
                    if (!isPlaced || next.isUp === value.isUp) onChange(next);
                }}
            />
        </Row>
    );
}
const PercentChips = ({
    daily: { basis, value, onChange },
    percents,
}: {
    daily: Daily;
    percents: readonly number[];
}) =>
    percents.map((pct) => (
        <Chip
            key={pct}
            label={`${BASIS_NAMES[basis]} ${signed(pct, 0)}%`}
            active={pct === signedPct(value)}
            onClick={() => onChange(toDailyPct(pct))}
        >
            {signed(pct, 0)}%
        </Chip>
    ));
/** 걸어 둔 % 예약을 고치는 칸. 새로 걸 때와 같은 모양이고, 기준과 방향은 그대로다. */
export function PercentField({
    percents,
    ...field
}: FieldName & {
    daily: Daily;
    shares?: number;
    avgPrice: number | null;
    percents: readonly number[];
}) {
    return (
        <>
            <PercentRow {...field} isPlaced />
            <ChipRow label="퍼센트 고르기" value={String(signedPct(field.daily.value))}>
                <PercentChips daily={field.daily} percents={percents} />
            </ChipRow>
        </>
    );
}

/** 수량 하나를 정하는 칸: 이름과 사정, −값+, 가진 것(쓸 수 있는 현금)의 몇 %. */
export function QuantityField({
    label = '수량',
    value,
    max,
    isCapped = false,
    beside,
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
    /** 이름 옆에 놓는 것(한 번에, 나눠서). */
    beside?: ReactNode;
    hint?: ReactNode;
    onChange: (text: string) => void;
    /** "최대"를 눌렀다. 없으면 그 수량을 적는다. */
    onMax?: () => void;
}) {
    const quantity = Number(value) || 0;
    const set = (next: number) => onChange(String(Math.max(1, Math.floor(next) || 1)));
    return (
        <>
            <Row
                name={
                    beside ? (
                        // 나란히 들어가지 않는 폭이면 이름 아래로 내려간다. 사정은 어느 폭에서나 그 아랫줄이다.
                        <div className="flex flex-wrap items-center gap-x-2">
                            수량
                            <div className="-my-1.5">{beside}</div>
                            {hint && (
                                <p className="text-2xs w-full font-normal text-neutral-500 tabular-nums">
                                    {hint}
                                </p>
                            )}
                        </div>
                    ) : (
                        '수량'
                    )
                }
                hint={!beside && hint}
            >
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
