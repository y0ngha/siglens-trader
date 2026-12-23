import { configuredBrokers, runWithBroker } from '../../lib/broker-context.js';
import { fetchAftermarketTrade } from '../../lib/data/live-price.js';
import { sessionAt, type ExtendedPrice, type SessionWindow } from '../../lib/market-session.js';
import { getExtendedPrice } from '../../lib/trading/orders.js';

/** 이만큼만 기다린다. 느린 곳 하나가 정규장 가격까지 늦추면 안 된다. */
const WAIT_MS = 1500;
/** 화면은 몇 초마다 묻고 탭이 여럿일 수 있다. 이만큼은 같은 답을 돌려쓴다. */
const CACHE_MS = 3000;

export interface ExtendedQuote extends ExtendedPrice {
    /** 가격을 준 곳: 증권사 이름이나 `fmp`. */
    source: string;
}
const cache = new Map<string, { at: number; quote: Promise<ExtendedQuote | null> }>();

function within<T>(work: Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout>;
    return Promise.race([
        work,
        new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('시간 초과')), WAIT_MS);
        }),
    ]).finally(() => clearTimeout(timer));
}

/**
 * 시세는 계좌의 것이 아니라 시장의 것이다. 고른 계좌의 증권사, 다른 계좌, FMP(프리장과 애프터장)에 함께 묻는다. 증권사가 체결
 * 시각까지 말하면(토스) 시각을 아는 것 가운데 가장 최근 것, 아니면 증권사의 것(메리츠), 그것도 없으면 FMP다. 거래량은 주는 곳의 것을
 * 붙인다. 그 장의 체결이 아직 없으면 null이고, 아무도 답하지 못했으면 던진다: "거래 없음"과 "조회 실패"는 다르다.
 */
async function read(
    symbol: string,
    broker: string,
    session: SessionWindow,
): Promise<ExtendedQuote | null> {
    const asks: Array<readonly [string, () => Promise<ExtendedPrice | null | undefined>]> = [
        ...new Set([broker, ...configuredBrokers()]),
    ].map((name) => [name, () => runWithBroker(name, () => getExtendedPrice(symbol, session))]);
    if (session.kind !== 'day') asks.push(['fmp', () => fetchAftermarketTrade(symbol, session)]);
    const answers = await Promise.allSettled(asks.map(([, ask]) => within(ask())));
    const quotes = answers.flatMap((a, i) =>
        a.status === 'fulfilled' && a.value ? [{ ...a.value, source: asks[i][0] }] : [],
    );
    if (quotes.length === 0) {
        // undefined는 그 장의 시세를 아예 주지 않는 곳이다. "체결이 없다"는 답으로 치지 않는다.
        const noTrade = answers.some((a) => a.status === 'fulfilled' && a.value === null);
        const failure = answers.find((a) => a.status === 'rejected');
        if (failure && !noTrade) throw failure.reason;
        return null;
    }
    const timed = quotes.filter((q) => q.at != null);
    // FMP는 이 장에 체결이 없다는데 시각을 모르는 가격뿐이면 어제 애프터장의 것일 수 있다.
    const fmpAnswered = session.kind !== 'day' && answers.at(-1)?.status === 'fulfilled';
    if (timed.length === 0 && fmpAnswered) return null;
    const best = timed.some((q) => q.source !== 'fmp')
        ? timed.reduce((a, b) => (b.at! > a.at! ? b : a))
        : quotes[0];
    return { ...best, volume: quotes.find((q) => q.volume != null)?.volume ?? null };
}

/** 정규장 밖의 그 장에서 지금 거래되는 가격. 3초 동안 돌려쓴다(실패는 돌려쓰지 않는다). */
export function extendedPrice(
    symbol: string,
    broker: string,
    session: SessionWindow,
): Promise<ExtendedQuote | null> {
    const key = `${symbol}:${broker}:${session.start}`;
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.quote;
    const quote = read(symbol, broker, session);
    cache.set(key, { at: Date.now(), quote });
    void quote.catch(() => cache.delete(key));
    return quote;
}

/** 지금 거래되는 가격: 정규장 밖이고 그 장에서 체결이 있었으면 그 가격, 아니면 정규장 가격(`regular`) 그대로다. */
export async function tradedPrice(
    symbol: string,
    broker: string,
    regular: number,
    now: Date,
): Promise<number> {
    const session = sessionAt(now);
    if (!('start' in session)) return regular;
    const outside = await extendedPrice(symbol, broker, session).catch(() => null);
    return outside?.price ?? regular;
}
