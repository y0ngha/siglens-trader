import { isEtRegularSessionOpen } from '@y0ngha/siglens-core';
import { isAuthenticated } from './_lib/auth.js';
import { extendedPrice } from './_lib/extended-price.js';
import { nextSession, priceExpiry, sessionOpen } from './_lib/session.js';
import { configuredBrokers } from '../lib/broker-context.js';
import { fetchLivePriceDetail } from '../lib/data/live-price.js';
import { regularSession, sessionAt } from '../lib/market-session.js';

const SYMBOL = /^[A-Z][A-Z0-9.-]{0,9}$/;

/**
 * 종목 하나의 시세 — 매매 화면이 몇 초마다 부른다.
 *
 * `price`와 전일 대비, 시가 · 고가 · 저가 · 거래량은 **정규장**의 것이다(FMP). 정규장이 닫혀 있으면 마지막 종가다. 예약과 봇이 보는
 * 가격이고 분석의 기준이다. 정규장 밖에서 지금 거래되는 가격은 `extended`에 따로 싣는다 — 섞지 않는다.
 *
 * 가격을 못 읽으면 `price: null`(200)이다. 0이나 직전 값으로 채우지 않는다 — 화면이 그 값으로 주문 금액을 계산한다.
 * `open`은 오늘 장의 것이 확실할 때만 준다(예약 주문의 기준이 된다).
 *
 * 장이 열린 직후에는 FMP가 아직 어제 종가를 준다. 그때는 증권사에 오늘 장의 체결을 묻고, 그것도 없으면 `waiting: true`로
 * 어제 종가라고 알린다.
 */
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

    const now = new Date();
    const session = sessionAt(now);
    const [provided, outside] = await Promise.all([
        fetchLivePriceDetail(symbol, { log: false }),
        'start' in session
            ? extendedPrice(symbol, broker, session).then(
                  (found) => ({ found, failed: false }),
                  (err) => {
                      console.warn('[quote] 시간외 시세 조회 실패', symbol, String(err));
                      return { found: null, failed: true };
                  },
              )
            : { found: null, failed: false },
    ]);
    const today = session.kind === 'regular' ? regularSession(now) : null;
    const yesterdays = today != null && provided.at != null && provided.at < today.start;
    const live = yesterdays ? await extendedPrice(symbol, broker, today).catch(() => null) : null;
    // 어제의 시가, 고가, 저가, 거래량을 오늘 것이라고 주지 않는다. 오늘이 견줄 종가는 그 시세의 가격이다.
    const quote = yesterdays
        ? {
              price: live?.price ?? provided.price,
              previousClose: provided.price,
              name: provided.name,
              source: provided.source,
          }
        : provided;
    const price = quote.price;
    const previousClose = quote.previousClose ?? null;
    const waiting = yesterdays && live == null;
    const against = (now: number, basis: number | null) =>
        basis == null
            ? { change: null, changePct: null }
            : { change: now - basis, changePct: ((now - basis) / basis) * 100 };
    return Response.json({
        symbol,
        name: quote.name ?? null,
        price,
        previousClose,
        ...against(price ?? 0, price == null || waiting ? null : previousClose),
        open: sessionOpen(quote, now),
        dayHigh: quote.dayHigh ?? null,
        dayLow: quote.dayLow ?? null,
        volume: quote.volume ?? null,
        /** 장이 열렸는데 오늘의 체결을 아직 받지 못했다. `price`는 어제 종가다. */
        waiting,
        /** 정규장이 열려 있는가. 시장가는 이때만 낼 수 있다. */
        marketOpen: isEtRegularSessionOpen(now),
        /** 지금 열려 있는 장: `day`(데이장) · `pre` · `regular` · `after` · `closed`. */
        session: session.kind,
        /** 다음 정규장의 개장과 마감. 장중의 마감은 오늘 마감이다. 화면이 "당일"이 언제까지인지 시각으로 적는다. */
        opensAt: nextSession(now, 'open').toISOString(),
        closesAt: nextSession(now, 'close').toISOString(),
        /** 지금 30일로 거는 예약이 끝나는 때. 걸기 전과 건 뒤에 같은 시각이 보여야 한다. */
        monthUntil: priceExpiry(30, now).toISOString(),
        /** 정규장 밖에서 지금 거래되는 가격. 등락은 정규장 종가 대비다. 아직 체결이 없으면 null. */
        extended: outside.found && {
            price: outside.found.price,
            ...against(outside.found.price, price),
            volume: outside.found.volume,
            /** 체결 시각(epoch ms). 주는 곳이 말하지 않으면 null. */
            at: outside.found.at,
            source: outside.found.source,
        },
        /** 정규장 밖인데 시세를 아무 데서도 받지 못했다(체결이 없는 것과 다르다). */
        extendedFailed: outside.failed,
    });
}

export const GET = handler;
