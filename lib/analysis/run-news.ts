import {
    runMarketNewsDigest,
    runNewsAnalysis as coreRunNewsAnalysis,
    type EarningsCalendarItem,
} from '@y0ngha/siglens-core';
import { FmpNewsClient, MARKET_SYMBOL } from '../data/fmp-news.js';
import { FmpFundamentalClient } from '../data/fmp-fundamental.js';
import { enrichNewsCards } from './enrich-news-cards.js';
import { tellingFirst } from './telling-news.js';
import {
    ANALYSIS_TIER,
    DEFAULT_ANALYSIS_REASONING,
    symbolSignal,
    toErrStr,
    type AnalysisRunResult,
    type RunAnalysisOptions,
} from './types.js';

const newsClient = new FmpNewsClient();
const fundamentalClient = new FmpFundamentalClient();

/** 시장 요약이 읽는 기사 수. 한 종목보다 이야기가 많아 넓게 본다. */
const MARKET_ENRICH_LIMIT = 20;

async function upcomingEarnings(symbol: string): Promise<EarningsCalendarItem[]> {
    const reports = await fundamentalClient.getEarningsReports(symbol);
    return reports.map((r) => ({
        symbol: r.symbol,
        earningsDate: r.earningsDate,
        epsActual: r.epsActual,
        epsEstimated: r.epsEstimated,
        revenueActual: r.revenueActual,
        revenueEstimated: r.revenueEstimated,
        lastUpdated: r.lastUpdated ?? new Date().toISOString(),
    }));
}

/** 종목의 최근 뉴스를 읽고 지금 주가를 움직이는 것을 정리한다. 종목 자리에 `MARKET_SYMBOL`이 오면 시장 전체의 오늘을 읽는다. */
export async function runNewsAnalysis(options: RunAnalysisOptions): Promise<AnalysisRunResult> {
    if (!options.cardStore) {
        return { status: 'error', error: 'cardStore not provided to runNewsAnalysis' };
    }
    const deadlineMs = options.deadlineMs ?? Number.POSITIVE_INFINITY;
    const market = options.symbol === MARKET_SYMBOL;
    try {
        const news = market
            ? tellingFirst(MARKET_SYMBOL, await newsClient.fetchNews(MARKET_SYMBOL, '24h'))
            : await newsClient.fetchNews(options.symbol, '7d');
        if (news.length === 0) return { status: 'skipped' };

        const enriched = await enrichNewsCards(options.cardStore, options.symbol, news, {
            deadlineMs,
            ...(market && { limit: MARKET_ENRICH_LIMIT }),
        });
        // 뉴스는 있는데 하나도 읽지 못했으면 "뉴스 없음"이 아니라 실패다(카드 모델의 장애, 키 없음).
        if (enriched.length === 0) {
            return { status: 'error', error: '뉴스를 읽지 못했습니다. 잠시 뒤에 다시 시도하세요.' };
        }
        // 새 LLM 작업을 시작할 시간이 없으면 aggregate 단계를 건너뛴다.
        // 한 심볼이 전체 cron의 audit 마감을 막지 못하도록.
        if (Date.now() >= deadlineMs) return { status: 'skipped' };

        const shared = {
            modelId: options.modelId,
            news: enriched,
            userApiKey: options.userApiKey,
            tier: ANALYSIS_TIER,
            force: options.force,
            // 상세 분석 항상 ON(스위치 없음). 지정 시 그 값을 따른다.
            reasoning: options.reasoning ?? DEFAULT_ANALYSIS_REASONING,
        };
        // 심볼 단위 상한은 없다 — 실행 마감까지가 이 호출의 예산이다(`symbolSignal`은 남은 시간으로 만들므로 호출 직전에 부른다).
        const outcome = market
            ? await runMarketNewsDigest({
                  ...shared,
                  // siglens의 같은 뉴스 묶음과 같은 이름을 쓴다.
                  category: 'general',
                  categoryLabel: '미국 일반 시장',
                  signal: symbolSignal(options.deadlineMs),
              })
            : await coreRunNewsAnalysis({
                  ...shared,
                  symbol: options.symbol,
                  upcomingCalendar: await upcomingEarnings(options.symbol),
                  signal: symbolSignal(options.deadlineMs),
              });

        if (outcome.status === 'cached') return { status: 'cached', result: outcome.result };
        if (outcome.status === 'done') return { status: 'done', result: outcome.result };
        if (outcome.status === 'miss_no_trigger' || outcome.status === 'no_news') {
            return { status: 'skipped' };
        }
        // 'error' (no_news, usage_limit) and 'key_error' (BYOK required) both carry an error field.
        if ('error' in outcome) {
            return { status: 'error', error: toErrStr(outcome.error) };
        }
        // S6: 도달 불가 분기. core union이 확장될 경우 tsc가 여기서 컴파일 에러를 낸다.
        const unexpected: never = outcome;
        console.warn('[run-news] unhandled core status', unexpected);
        return { status: 'skipped' };
    } catch (err) {
        return { status: 'error', error: String(err) };
    }
}
