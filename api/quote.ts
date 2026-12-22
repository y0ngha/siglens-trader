import { isEtRegularSessionOpen } from '@y0ngha/siglens-core';
import { isAuthenticated } from './_lib/auth.js';
import { sessionOpen } from './_lib/session.js';
import { fetchLivePriceDetail } from '../lib/data/live-price.js';

const SYMBOL = /^[A-Z][A-Z0-9.-]{0,9}$/;

/**
 * 종목 하나의 현재가와 전일 대비, 오늘의 시가 · 고가 · 저가 — 매매 화면이 몇 초마다 부른다.
 *
 * 가격을 못 읽으면 `price: null`(200)이다. 0이나 직전 값으로 채우지 않는다 — 화면이 그 값으로 주문 금액을 계산한다.
 * `open`은 오늘 장의 것이 확실할 때만 준다(예약 주문의 기준이 된다).
 */
async function handler(req: Request): Promise<Response> {
    if (!(await isAuthenticated(req))) return new Response('Forbidden', { status: 403 });
    if (req.method !== 'GET') return new Response(null, { status: 405 });

    const symbol = (new URL(req.url).searchParams.get('symbol') ?? '').trim().toUpperCase();
    if (!SYMBOL.test(symbol)) return Response.json({ error: 'Invalid symbol' }, { status: 400 });

    const quote = await fetchLivePriceDetail(symbol, { log: false });
    const now = new Date();
    const price = quote.price;
    const previousClose = quote.previousClose ?? null;
    const change = price != null && previousClose != null ? price - previousClose : null;
    return Response.json({
        symbol,
        price,
        previousClose,
        change,
        changePct: change != null && previousClose ? (change / previousClose) * 100 : null,
        open: sessionOpen(quote, now),
        dayHigh: quote.dayHigh ?? null,
        dayLow: quote.dayLow ?? null,
        /** 정규장이 열려 있는가. 시장가는 이때만 낼 수 있다. */
        marketOpen: isEtRegularSessionOpen(now),
    });
}

export const GET = handler;
