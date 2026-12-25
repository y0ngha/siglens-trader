import { configuredBrokers, runWithBroker } from '../../lib/broker-context.js';
import { fetchAftermarketTrade } from '../../lib/data/live-price.js';
import {
    lastRegularSession,
    openSession,
    type ExtendedPrice,
    type SessionWindow,
} from '../../lib/market-session.js';
import { getExtendedPrice } from '../../lib/trading/orders.js';
import { withDeadline } from '../cron/_analysis-io.js';

/** 이만큼만 기다린다. 느린 곳 하나가 정규장 가격까지 늦추면 안 된다. */
const WAIT_MS = 1500;
/** 화면은 몇 초마다 묻고 탭이 여럿일 수 있다. 이만큼은 같은 답을 돌려쓴다. */
const CACHE_MS = 3000;

export interface ExtendedQuote extends ExtendedPrice {
    /** 가격을 준 곳: 증권사 이름이나 `fmp`. */
    source: string;
}
const cache = new Map<string, { at: number; quote: Promise<ExtendedQuote | null> }>();

/**
 * 시세는 계좌의 것이 아니라 시장의 것이다. 모든 증권사에 함께 묻고 가장 최근에 체결된 것을 쓴다. 거래량은 주는 곳의 것을 붙인다. 그 장의 체결이
 * 아직 없으면 null이다. 답한 증권사가 하나도 없을 때만 FMP에 묻고(데이장은 FMP에 없다), 그것도 안 되면 던진다: "거래 없음"과 "조회 실패"는
 * 다르다.
 */
async function read(symbol: string, session: SessionWindow): Promise<ExtendedQuote | null> {
    const brokers = configuredBrokers();
    const answers = await Promise.allSettled(
        brokers.map((name) =>
            withDeadline(
                runWithBroker(name, () => getExtendedPrice(symbol, session)),
                WAIT_MS,
            ),
        ),
    );
    const quotes = answers.flatMap((a, i) =>
        a.status === 'fulfilled' && a.value ? [{ ...a.value, source: brokers[i] as string }] : [],
    );
    if (quotes.length > 0) {
        const latest = quotes.reduce((a, b) => (b.at > a.at ? b : a));
        return { ...latest, volume: quotes.find((q) => q.volume != null)?.volume ?? null };
    }
    // undefined는 그 장의 시세를 아예 주지 않는 곳(가상 계좌)이다. "체결이 없다"는 답으로 치지 않는다.
    if (answers.some((a) => a.status === 'fulfilled' && a.value === null)) return null;
    if (session.kind === 'pre' || session.kind === 'after') {
        const trade = await withDeadline(fetchAftermarketTrade(symbol, session), WAIT_MS);
        return trade && { ...trade, source: 'fmp' };
    }
    const failure = answers.find((a) => a.status === 'rejected');
    if (failure) throw failure.reason;
    return null;
}

/** 정규장 밖의 그 장에서 지금 거래되는 가격. 3초 동안 돌려쓴다(실패는 돌려쓰지 않는다). */
export function extendedPrice(
    symbol: string,
    session: SessionWindow,
): Promise<ExtendedQuote | null> {
    const key = `${symbol}:${session.start}`;
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.quote;
    const quote = read(symbol, session);
    cache.set(key, { at: Date.now(), quote });
    void quote.catch(() => cache.delete(key));
    return quote;
}

/** 정규장 밖에서 지금 보는 가격이 나온 장: 열려 있는 장, 모두 닫혀 있으면 마지막 애프터장. 정규장이 열려 있으면 null. */
export function outsideSession(now: Date): SessionWindow | null {
    // 정규장이 끝나는 순간 애프터장이 열린다.
    const session = openSession(now) ?? openSession(new Date(lastRegularSession(now).end))!;
    return session.kind === 'regular' ? null : session;
}

/** 정규장 밖에서 지금 거래되는 가격(`outsideSession`). 정규장이거나 그 장에 체결이 없으면 null. */
export async function outsidePrice(symbol: string, now: Date): Promise<ExtendedQuote | null> {
    const session = outsideSession(now);
    return session && extendedPrice(symbol, session);
}

/** 지금 거래되는 가격: 정규장 밖에서 마지막으로 체결된 것이 있으면 그 가격, 아니면 정규장 가격(`regular`) 그대로다. */
export async function tradedPrice(symbol: string, regular: number, now: Date): Promise<number> {
    const outside = await outsidePrice(symbol, now).catch(() => null);
    return outside?.price ?? regular;
}
