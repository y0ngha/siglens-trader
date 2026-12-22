import { isAuthenticated } from './_lib/auth.js';
import { fetchLivePriceDetail } from '../lib/data/live-price.js';

const SYMBOL = /^[A-Z][A-Z0-9.-]{0,9}$/;

/**
 * 종목 하나의 현재가와 전일 대비 — 매매 화면이 몇 초마다 부른다.
 *
 * 가격을 못 읽으면 `price: null`(200)이다. 0이나 직전 값으로 채우지 않는다 — 화면이 그 값으로 주문 금액을 계산한다.
 */
async function handler(req: Request): Promise<Response> {
    if (!(await isAuthenticated(req))) return new Response('Forbidden', { status: 403 });
    if (req.method !== 'GET') return new Response(null, { status: 405 });

    const symbol = (new URL(req.url).searchParams.get('symbol') ?? '').trim().toUpperCase();
    if (!SYMBOL.test(symbol)) return Response.json({ error: 'Invalid symbol' }, { status: 400 });

    const quote = await fetchLivePriceDetail(symbol, { log: false });
    const price = quote.price;
    const previousClose = quote.previousClose ?? null;
    const change = price != null && previousClose != null ? price - previousClose : null;
    return Response.json({
        symbol,
        price,
        previousClose,
        change,
        changePct: change != null && previousClose ? (change / previousClose) * 100 : null,
    });
}

export const GET = handler;
