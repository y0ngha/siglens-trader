import type { Bar, MarketDataProvider, Timeframe } from '@y0ngha/siglens-core';
import { extendedPrice, outsideSession } from './extended-price.js';
import { etDateOf, etDayStart } from '../../lib/analysis/daily-bars.js';
import { FmpMarketProvider } from '../../lib/data/fmp-market-data-provider.js';
import type { SessionWindow } from '../../lib/market-session.js';

/**
 * 분석이 "시간외 포함"일 때 읽는 봉. 분봉은 프리장과 애프터장의 봉까지 받고, 정규장 밖에서 지금 거래되는 가격(모두 닫혀 있으면 마지막
 * 애프터장의 것)을 마지막 봉에 넣는다. 화면의 머리에 보이는 가격과 같다.
 * 봇과 예약은 쓰지 않는다: 둘은 정규장 가격으로 정한 규칙이다.
 */

const MINUTE_MS = 60_000;
const INTRADAY_MINUTES: Partial<Record<Timeframe, number>> = {
    '5Min': 5,
    '15Min': 15,
    '30Min': 30,
    '1Hour': 60,
    '4Hour': 240,
};

/** `at`의 가격이 들어갈 봉의 시각(초). 일봉은 그 장이 속한 거래일이다(데이장과 프리장은 다음에 열릴 정규장의 날). */
function barTime(timeframe: Timeframe, session: SessionWindow, at: Date): number {
    const minutes = INTRADAY_MINUTES[timeframe];
    if (minutes === undefined) {
        return Date.parse(`${etDateOf(new Date(session.end - 1))}T00:00:00Z`) / 1000;
    }
    const midnight = etDayStart(at).getTime();
    const step = minutes * MINUTE_MS;
    return (midnight + Math.floor((at.getTime() - midnight) / step) * step) / 1000;
}

/** 마지막 봉을 지금 가격으로 고친다. 그 시각의 봉이 아직 없으면 거래량 없는 봉을 잇는다(모르는 거래량을 지어내지 않는다). */
export function withLatestPrice(bars: Bar[], time: number, price: number): Bar[] {
    const last = bars.at(-1);
    if (!last || last.time > time) return bars;
    if (last.time < time) {
        return [...bars, { time, open: price, high: price, low: price, close: price, volume: 0 }];
    }
    const updated = {
        ...last,
        high: Math.max(last.high, price),
        low: Math.min(last.low, price),
        close: price,
    };
    return [...bars.slice(0, -1), updated];
}

const provider = new FmpMarketProvider(true);

/** 시간외 시세를 아무 데서도 읽지 못하면 던진다. 정규장만 본 결과를 시간외까지 봤다고 내지 않는다. */
export const extendedBarsProvider: MarketDataProvider = {
    async getBars(options) {
        const now = new Date();
        const session = outsideSession(now);
        const [bars, latest] = await Promise.all([
            provider.getBars(options),
            session && options.before === undefined
                ? extendedPrice(options.symbol, session).catch((err) => {
                      throw new Error('시간외 시세를 읽지 못했습니다.', { cause: err });
                  })
                : null,
        ]);
        if (!latest || !session) return bars;
        // 끝난 장의 가격이면 그 체결이 난 봉이다. 지금의 봉은 없다.
        const at = now.getTime() < session.end ? now : new Date(latest.at);
        return withLatestPrice(bars, barTime(options.timeframe, session, at), latest.price);
    },
    getQuote: (symbol) => provider.getQuote(symbol),
};
