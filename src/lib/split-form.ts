import {
    canSplitFrom,
    FIRST_SPLITS,
    priceText,
    readPicked,
    readPrice,
    readSplits,
    splitEnd,
    splitRows,
    splitStart,
    type PriceReading,
    type Side,
    type SplitRow,
} from '@/lib/trade';

/** 나눠 거는 동안 정한 것. 정하지 않은 것은 null로 두고 보여줄 때 채운다(`readSplitForm`). */
export interface SplitForm {
    count: number;
    /** 고친 첫 가격. */
    firstText: string | null;
    /** 손대지 않은 첫 가격: 나누기 시작할 때 보이던 가격이고, 그대로 쓸 수 없는 것이었으면(null) 하려던 일(`aim`)의 첫 배지다. */
    from: string | null;
    aim: PriceReading | null;
    /** 첫 가격을 정한 그때의 현재가. 첫 배지와 마지막 가격을 이것으로 센다: 시세를 따라 다시 세면 고르지 않은 가격이 저절로 움직인다. */
    base: number | null;
    /** 첫 가격이나 마지막 가격을 정한 그때의(모르면 그 앞의) 현재가. 손절인지 익절인지는 이것으로 읽는다. */
    setAt: number | null;
    /** 고친 마지막 가격. 없으면 첫 가격과 횟수를 따라간다. */
    endText: string | null;
    /** 나누는 중에 적은 수량. 없으면 밖에 적은 것을 횟수만큼은 되게 올려서 보여준다. */
    quantityText: string | null;
    /** 직접 고친 회차와, 그 가격을 정한 그때의 현재가. 첫 가격, 마지막 가격, 횟수, 수량을 바꾸면 지우고 다시 고르게 나눈다. */
    edited: { rows: SplitRow[]; setAt: number | null } | null;
}

/** 나누기 시작한다. 바로 걸 수 있게, 보이던 가격(`from`)이나 하려던 일의 첫 배지에서 시작한다. 가진 것(`owned`)보다 많이 나눌 수는 없다. */
export function startSplit({
    side,
    from,
    aim,
    price,
    owned,
    count = FIRST_SPLITS,
    quantityText = null,
}: {
    side: Side;
    from: string | null;
    aim: PriceReading | null;
    price: number | null;
    /** 팔 수 있는 수량. 사는 것이거나 모르면 null이다. */
    owned: number | null;
    count?: number;
    quantityText?: string | null;
}): SplitForm {
    return {
        count: owned == null ? count : Math.max(2, Math.min(count, owned)),
        firstText: null,
        from: canSplitFrom(side, Number(from), aim, price) ? from : null,
        aim,
        base: price,
        setAt: price,
        endText: null,
        quantityText,
        edited: null,
    };
}

export const withFirst = (form: SplitForm, text: string, price: number | null): SplitForm => ({
    ...form,
    firstText: text,
    base: price,
    setAt: price,
    edited: null,
});
export const withEnd = (form: SplitForm, text: string, price: number | null): SplitForm => ({
    ...form,
    endText: text,
    setAt: price ?? form.setAt,
    edited: null,
});
export const withQuantity = (form: SplitForm, text: string): SplitForm => ({
    ...form,
    quantityText: text,
    edited: null,
});
/** 회차 하나를 고친다. 가격만 고친 것은 수량을 적은 것이 아니다: 한 번에 내기로 돌아오면 처음 수량이어야 한다. */
export function withRow(
    form: SplitForm,
    rows: SplitRow[],
    index: number,
    change: Partial<SplitRow>,
    price: number | null,
): SplitForm {
    const next = rows.map((row, i) => (i === index ? { ...row, ...change } : row));
    const { setAt } = form.edited ?? form;
    return {
        ...form,
        edited: { rows: next, setAt: change.price != null ? (price ?? setAt) : setAt },
        ...(change.quantity != null && { quantityText: String(sharesOf(next)) }),
    };
}
/**
 * 일부만 걸렸다. 남은 회차가 새 출발점이다: 앞의 기준으로 다시 나누면 이미 건 회차가 또 걸린다. 무엇을 거는지는 보낸 그때(`price`) 그대로다: 답을
 * 기다리는 사이 시세가 지나쳤다고 남은 손절이 익절이 되면 안 된다.
 */
export const withLeft = (form: SplitForm, left: SplitRow[], price: number | null): SplitForm => ({
    ...form,
    count: Math.max(2, left.length),
    firstText: left[0]!.price,
    base: price,
    setAt: price,
    endText: left.length > 1 ? left.at(-1)!.price : null,
    quantityText: String(sharesOf(left)),
    edited: { rows: left, setAt: price },
});
/**
 * 시세를 모르는 채로 정한 것은 처음 받은 시세로 세고 읽는다. 시작한 가격에서 나눌 수 없으면(현재가 옆이거나, 시세가 없는 동안 손절을 지나쳤다)
 * 하려던 일의 첫 배지에서 다시 시작한다: 그대로 두면 손절이 익절로 나뉜다.
 */
export function withQuote(side: Side, form: SplitForm, price: number): SplitForm {
    const { firstText, from, edited } = form;
    if (form.base != null) return form;
    const aim = form.aim ?? (from == null ? null : readPrice(side, Number(from), price));
    if (firstText == null && from != null && !canSplitFrom(side, Number(from), aim, price)) {
        return startSplit({ ...form, side, from: null, aim, price, owned: null });
    }
    return {
        ...form,
        aim,
        base: price,
        setAt: price,
        edited: edited && { ...edited, setAt: price },
    };
}

export const sharesOf = (rows: SplitRow[]) =>
    rows.reduce((sum, row) => sum + (Number(row.quantity) || 0), 0);

/**
 * 첫 가격으로 하려던 일. 고쳤으면 고친 그때의 시세로 읽고(모르면 null: 시세가 오면 읽는다), 손대지 않았거나 지웠으면 나누기 시작할 때 하려던
 * 일이다.
 */
export const firstReading = (side: Side, { firstText, base, aim }: SplitForm) =>
    Number(firstText) > 0 ? readPicked(side, Number(firstText), base) : aim;

/** 적은 수량. 나누는 중이면 그 안에서 적은 것이 먼저다. */
export const typedQuantity = (form: { split: SplitForm | null; quantityText: string }): string =>
    form.split?.quantityText ?? form.quantityText;

/** 화면에 보이는 것과 걸 것. `typed`는 나누기 전에 적은 수량이다. */
export function readSplitForm(
    side: Side,
    form: SplitForm,
    typed: string,
    price: number | null,
): {
    firstText: string;
    first: number;
    endText: string;
    quantityText: string;
    rows: SplitRow[];
} & ReturnType<typeof readSplits> {
    const { base, count } = form;
    const firstText =
        form.firstText ??
        form.from ??
        (base == null ? '' : priceText(splitStart(side, form.aim, base)));
    const first = Number(firstText) || 0;
    const endText = form.endText ?? splitEnd(side, first, base, count);
    const quantityText = form.edited
        ? String(sharesOf(form.edited.rows))
        : (form.quantityText ?? (Number(typed) < count ? String(count) : typed));
    const { rows, setAt } = form.edited ?? {
        rows: splitRows(Number(quantityText) || 0, first, Number(endText), count),
        setAt: form.setAt,
    };
    return {
        firstText,
        first,
        endText,
        quantityText,
        rows,
        ...readSplits(rows, price, setAt),
    };
}
