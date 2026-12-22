import type { NewsItem } from '@y0ngha/siglens-core';
import { getNewsCards } from '../../lib/db/queries.js';
import { plain } from './analysis-summary.js';
import { getDb } from './db.js';

/** 화면이 링크로 거는 머리기사(본문은 보내지 않는다). http(s)가 아닌 주소는 버린다. */
export const toHeadlines = (items: NewsItem[], max: number) =>
    items
        .filter((n) => /^https?:\/\//i.test(n.url))
        .slice(0, max)
        .map((n) => ({
            id: n.id,
            title: n.titleEn,
            source: n.source,
            url: n.url,
            publishedAt: n.publishedAt,
        }));
type Headline = ReturnType<typeof toHeadlines>[number];

/**
 * 영문 원제목의 줄표를 걷어낸다: 띄어 쓴 것은 쉼표로, 붙여 쓴 것은 붙임표로("737–800", "AA–"). `plain`의 규칙을 쓰면
 * "falls 2% – 5 stocks to watch"가 "2 ~ 5"라는 범위가 된다.
 */
const plainTitle = (title: string) => title.replace(/\s+[—–]\s+|—/g, ', ').replace(/–/g, '-');

/** AI가 읽은 기사에는 한국어 제목이 남아 있다. 그것으로 바꾸는 함수를 준다. 없거나 못 읽으면 원문 제목 그대로다. */
export async function koreanTitles(headlines: Headline[]): Promise<(n: Headline) => Headline> {
    const cards = await getNewsCards(
        getDb(),
        headlines.map((n) => n.id),
    ).catch((err) => {
        console.warn('[headlines] 한국어 제목 조회 실패', String(err));
        return null;
    });
    return (n) => {
        const korean = cards?.get(n.id)?.titleKo;
        return { ...n, title: korean ? plain(korean) : plainTitle(n.title) };
    };
}
