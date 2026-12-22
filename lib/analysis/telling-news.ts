import type { NewsItem } from '@y0ngha/siglens-core';
import { MARKET_SYMBOL } from '../data/fmp-news.js';

/** 움직임이나 평가를 말하는 제목. */
const ABOUT_MOVE =
    /\b(why|jump(s|ed)?|soar(s|ed)?|surge[sd]?|rall(y|ies|ied)|climb(s|ed)?|gain(s|ed)?|rises?|rose|drop(s|ped)?|falls?|fell|plunge[sd]?|tumble[sd]?|slides?|slid|sinks?|sell-?off|upgrade[sd]?|downgrade[sd]?|cuts?|raises?|earnings|guidance|forecast)\b/i;
/** 시장 전체를 말하는 제목. */
const ABOUT_MARKET =
    /\b(stocks|S&P|Nasdaq|Dow|Wall Street|equities|yields|Treasur(y|ies)|Fed|FOMC|CPI|PCE|inflation|payrolls|jobs report|tariffs?)\b/i;

/**
 * 먼저 볼 기사를 앞에 놓는다(그 안에서는 받은 순서, 곧 최신순). 하루 기사가 수십, 수백 건이라 최신순만으로는 움직임과
 * 무관한 것이 앞에 온다. 종목은 움직임이나 평가를, 시장은 시장 전체를 말하는 제목이 먼저다.
 *
 * shortcut: 제목의 낱말로 고른다, AI 카드의 `priceImpact`가 모든 기사에 생기면 그것으로 바꾼다.
 */
export function tellingFirst(symbol: string, items: NewsItem[]): NewsItem[] {
    const telling = symbol === MARKET_SYMBOL ? ABOUT_MARKET : ABOUT_MOVE;
    return [...items].sort(
        (a, b) => Number(telling.test(b.titleEn)) - Number(telling.test(a.titleEn)),
    );
}
