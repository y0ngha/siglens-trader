import { isFinitePositive } from '../validation.js';
import { fmpGet } from './fmp-http.js';

export type ListedSplit = { date: string; numerator: number; denominator: number };

/** 읽은 목록은 이만큼 다시 묻지 않는다. */
const KEEP_MS = 10 * 60_000;
const known = new Map<string, { at: number; splits: ListedSplit[] }>();

/**
 * 그 종목의 분할 목록(최근 것부터). 조회 실패는 던진다: "분할이 없다"와 "모른다"는 다르다.
 *
 * 목록은 틀릴 때가 있다(날짜, 중복, 하지 않은 분할). 이것만으로 장부를 고치지 말고 `splitBehind`로 가격과 맞춰 본다.
 */
export async function fetchStockSplits(symbol: string): Promise<ListedSplit[]> {
    const last = known.get(symbol);
    if (last && Math.abs(Date.now() - last.at) < KEEP_MS) return last.splits;
    const rows = await fmpGet<
        Array<{ symbol?: string; date?: string; numerator?: number; denominator?: number }>
    >('splits', { symbol, limit: '10' });
    if (!Array.isArray(rows)) throw new Error('FMP splits response was not an array');
    const splits = rows.flatMap(({ symbol: of, date, numerator, denominator }) =>
        of?.toUpperCase() === symbol.toUpperCase() &&
        typeof date === 'string' &&
        /^\d{4}-\d{2}-\d{2}$/.test(date) &&
        isFinitePositive(numerator) &&
        isFinitePositive(denominator)
            ? [{ date, numerator, denominator }]
            : [],
    );
    known.set(symbol, { at: Date.now(), splits });
    return splits;
}
