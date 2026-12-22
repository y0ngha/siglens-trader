import { isAuthenticated } from './_lib/auth.js';
import { configuredBrokers, runWithBroker } from '../lib/broker-context.js';
import { sleep } from '../lib/sleep.js';
import { getOrderbook, type Orderbook } from '../lib/trading/orders.js';

const SYMBOL = /^[A-Z][A-Z0-9.-]{0,9}$/;
/** 화면은 몇 초마다 묻고 탭이 여럿일 수 있다. 이만큼은 같은 답을 돌려쓴다. */
const CACHE_MS = 1000;
/** 한쪽에 돌려주는 단계 수. */
const DEPTH = 10;
/** 두 쪽을 합쳐 이만큼 있으면 다른 계좌에 묻지 않는다(화면은 위아래 5단계씩 보여준다). */
const ENOUGH = 10;
/** 얕은 호가라도 받았으면 더 깊은 호가는 이만큼만 기다린다. */
const DEEPER_WAIT_MS = 1000;

interface Book {
    symbol: string;
    /** 호가를 준 계좌. null이면 호가를 줄 수 있는 계좌가 없다. */
    source: string | null;
    asks: Orderbook['asks'];
    bids: Orderbook['bids'];
}
const cache = new Map<string, { at: number; book: Promise<Book> }>();

const levelsOf = (book: Orderbook) => book.asks.length + book.bids.length;

/**
 * 호가는 계좌의 것이 아니라 시장의 것이다 — 고른 계좌가 줄 수 없거나(가상 계좌, 시세 권한 없음, 장애) 얕게 주면(토스는
 * 미국 주식에 1단계만 준다) 다른 계좌에도 물어 가장 깊은 것을 쓴다. 아무도 답하지 못했는데 실패한 계좌가 있으면 그
 * 오류를 던진다: "호가 없음"과 "조회 실패"는 다르다.
 */
async function read(symbol: string, broker: string): Promise<Book> {
    let best: Book = { symbol, source: null, asks: [], bids: [] };
    let failure: unknown;
    for (const name of new Set([broker, ...configuredBrokers()])) {
        try {
            const asked = runWithBroker(name, () => getOrderbook(symbol));
            const book = await (best.source
                ? Promise.race([asked, sleep(DEEPER_WAIT_MS).then(() => null)])
                : asked);
            if (book && levelsOf(book) > levelsOf(best)) {
                best = {
                    symbol,
                    source: name,
                    asks: book.asks.slice(0, DEPTH),
                    bids: book.bids.slice(0, DEPTH),
                };
            }
        } catch (err) {
            failure ??= err;
        }
        if (levelsOf(best) >= ENOUGH) break;
    }
    if (!best.source && failure !== undefined) throw failure;
    return best;
}

/** 종목 하나의 호가 10단계 — 매매 화면이 몇 초마다 부른다. */
async function handler(req: Request): Promise<Response> {
    if (!(await isAuthenticated(req))) return new Response('Forbidden', { status: 403 });
    if (req.method !== 'GET') return new Response(null, { status: 405 });
    const params = new URL(req.url).searchParams;
    const symbol = (params.get('symbol') ?? '').trim().toUpperCase();
    if (!SYMBOL.test(symbol)) return Response.json({ error: 'Invalid symbol' }, { status: 400 });
    const broker = params.get('broker') ?? configuredBrokers()[0]!;
    if (!(configuredBrokers() as string[]).includes(broker)) {
        return Response.json({ error: '설정되지 않은 계좌입니다.' }, { status: 400 });
    }

    const key = `${broker}:${symbol}`;
    const hit = cache.get(key);
    const fresh = hit && Date.now() - hit.at < CACHE_MS ? hit.book : read(symbol, broker);
    if (fresh !== hit?.book) {
        cache.set(key, { at: Date.now(), book: fresh });
        // 실패는 돌려쓰지 않는다.
        void fresh.catch(() => cache.delete(key));
    }
    try {
        return Response.json(await fresh);
    } catch (err) {
        return Response.json(
            { error: `호가 조회 실패: ${err instanceof Error ? err.message : String(err)}` },
            { status: 502 },
        );
    }
}

export const GET = handler;
