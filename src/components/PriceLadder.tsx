import type { ChartData } from '@/lib/api';
import { Chip } from '@/components/Stepper';
import { usePalette } from '@/lib/theme';
import {
    priceText,
    signed,
    splitLevels,
    usd,
    type LevelAction,
    type PriceLevel,
    type Side,
} from '@/lib/trade';

/** 이 종목에 걸어 둔 주문의 가격. */
export interface OrderLine {
    price: number;
    side: Side;
    text: string;
    quantity: number;
}

/** 버튼의 글자. 평단보다 비싸게 파는 것만 익절, 싸게 파는 것만 손절이다. 어긋나거나 본전이면 매도라고 한다. */
const actionLabel = (action: LevelAction, price: number, avgPrice: number | null) => {
    if (action === 'buy') return '매수';
    const gain = price - (avgPrice ?? price);
    if (action === 'target') return gain > 0 ? '익절' : '매도';
    return gain < 0 ? '손절' : '매도';
};

/**
 * 그 가격에서 할 수 있는 것. 위에서는 익절과, 저항을 뚫으면 사는 예약이다. 아래에서는 매수와 손절만이다(이미 지난 가격으로는 걸 수
 * 없다).
 */
function actionsFor(kind: PriceLevel['kind'], isAbove: boolean, canSell: boolean): LevelAction[] {
    if (isAbove) {
        const sell: LevelAction[] = canSell ? ['target'] : [];
        return kind === 'resistance' ? ['buy', ...sell] : kind === 'target' ? sell : [];
    }
    if (kind === 'entry') return ['buy'];
    if (kind === 'stop') return canSell ? ['stop'] : [];
    if (kind === 'support') return canSell ? ['buy', 'stop'] : ['buy'];
    return [];
}

/**
 * 지지와 저항, 내 평단, 걸어 둔 주문을 가격순으로 한 줄씩 놓는다. 가운데가 현재가다.
 * 분석이 낸 가격은 누르면 그 가격으로 손절, 익절, 매수를 바로 연다.
 */
export function PriceLadder({
    price,
    levels,
    orders,
    avgPrice,
    quantity,
    canSell,
    onPick,
}: {
    price: number;
    levels: ChartData['levels'];
    orders: OrderLine[];
    avgPrice: number | null;
    /** 보유 수량(평단 줄에 적는다). */
    quantity: number;
    /** 수동으로 팔 수 있는 주식이 있다. */
    canSell: boolean;
    onPick: (action: LevelAction, price: number) => void;
}) {
    const colors = usePalette();
    const { above, below } = splitLevels(levels, price);
    const rows: Array<{
        price: number;
        name: string;
        /** 그 가격이 나온 근거. */
        note?: string;
        quantity?: number;
        color?: string;
        actions: LevelAction[];
    }> = [
        ...above.map((l) => ({
            ...l,
            color: colors.level[l.kind],
            actions: actionsFor(l.kind, true, canSell),
        })),
        ...below.map((l) => ({
            ...l,
            color: colors.level[l.kind],
            actions: actionsFor(l.kind, false, canSell),
        })),
        ...(avgPrice == null
            ? []
            : [
                  {
                      price: avgPrice,
                      name: '내 평단',
                      quantity,
                      color: colors.mine,
                      actions: [],
                  },
              ]),
        ...orders.map((o) => ({
            price: o.price,
            name: o.text,
            quantity: o.quantity,
            color: colors.mine,
            actions: [],
        })),
        { price, name: '현재가', actions: [] },
    ].sort((a, b) => b.price - a.price);

    return (
        <ul className="mt-1" aria-label="지지와 저항">
            {rows.map((row, i) => {
                const isNow = row.name === '현재가';
                const cells = (
                    <span className="min-w-0 flex-1">
                        <span className="flex items-center gap-1.5">
                            <span className="w-14 shrink-0 text-xs" style={{ color: row.color }}>
                                {row.name}
                            </span>
                            <span className="w-17 shrink-0 text-sm tabular-nums">
                                {usd(row.price)}
                            </span>
                            <span className="w-12 shrink-0 text-right text-xs text-neutral-400 tabular-nums">
                                {isNow ? '' : `${signed((row.price / price - 1) * 100, 1)}%`}
                            </span>
                            {row.quantity != null && (
                                <span className="flex-1 text-right text-xs text-neutral-400">
                                    {row.quantity}주
                                </span>
                            )}
                        </span>
                        {/* 살지 팔지를 정하는 까닭이다. 옆에 끼워 넣으면 버튼에 밀려 몇 글자만 남는다. */}
                        {row.note && (
                            <span className="text-2xs block break-keep text-neutral-400">
                                {row.note}
                            </span>
                        )}
                    </span>
                );
                const line = 'flex w-full items-center gap-1.5 text-left';
                const chip = (action: LevelAction) => (
                    <span className="bg-fill-strong block w-11 shrink-0 rounded py-1.5 text-center text-xs text-neutral-100">
                        {actionLabel(action, row.price, avgPrice)}
                    </span>
                );
                const [only, second] = row.actions;
                return (
                    <li key={`${row.name}:${row.price}:${i}`}>
                        {second ? (
                            <div className={`${line} min-h-11`}>
                                {cells}
                                {row.actions.map((action) => (
                                    <button
                                        key={action}
                                        type="button"
                                        aria-label={`${row.name} ${usd(row.price)} ${actionLabel(action, row.price, avgPrice)}`}
                                        onClick={() => onPick(action, row.price)}
                                        className="flex min-h-11 shrink-0 items-center"
                                    >
                                        {chip(action)}
                                    </button>
                                ))}
                            </div>
                        ) : only ? (
                            // 할 수 있는 것이 하나면 줄 전체가 버튼이다.
                            <button
                                type="button"
                                onClick={() => onPick(only, row.price)}
                                className={`${line} min-h-11`}
                            >
                                {cells}
                                {chip(only)}
                            </button>
                        ) : (
                            <div
                                className={`${line} min-h-9 ${
                                    isNow
                                        ? 'border-y border-neutral-600 font-semibold text-neutral-50'
                                        : ''
                                }`}
                            >
                                {cells}
                            </div>
                        )}
                    </li>
                );
            })}
        </ul>
    );
}

/** 분석이 낸 가격을 버튼으로. 누르면 그 가격이 입력칸에 들어간다. */
export function LevelChips({
    levels,
    onPick,
    chosen,
}: {
    levels: PriceLevel[];
    onPick: (price: number) => void;
    /** 지금 적혀 있는 가격. 같은 것이 진하게 보인다. */
    chosen?: number | null;
}) {
    const colors = usePalette();
    return levels.map((l, i) => (
        <Chip
            key={`${l.kind}:${l.price}:${i}`}
            active={chosen != null && priceText(chosen) === priceText(l.price)}
            onClick={() => onPick(l.price)}
        >
            <span style={{ color: colors.level[l.kind] }}>{l.name}</span>{' '}
            <span className="tabular-nums">{usd(l.price)}</span>
        </Chip>
    ));
}
