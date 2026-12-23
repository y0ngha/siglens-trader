import { getDb } from './_lib/db.js';
import { isAuthenticated } from './_lib/auth.js';
import { nextExitPrice, readExitRules } from './_lib/exit-rules.js';
import {
    closeAfterTradingDays,
    decisionTimeOf,
    nextSession,
    tradingDaysSince,
} from './_lib/session.js';
import { getOpenPositions } from '../lib/db/queries.js';
import { fetchLivePrice } from '../lib/data/live-price.js';
import { fetchDailyBars } from '../lib/analysis/daily-bars.js';

/**
 * 현재가(FMP quote)와 MA5 회복 목표가를 붙인다. DB에는 현재가 칼럼이 없다 — 붙이지 않으면
 * 대시보드가 매수가로 대체해 평가액·수익률이 영원히 0%로 보인다. 조회 실패는 null(UI가 대체 표시).
 */
async function withMarket<T extends { symbol: string }>(p: T, now: Date) {
    const price = await fetchLivePrice(p.symbol);
    const bars = price == null ? null : await fetchDailyBars(p.symbol, null, now);
    const target = bars ? nextExitPrice(bars, now) : null;
    return {
        ...p,
        currentPrice: price == null ? undefined : String(price),
        targetPrice: target == null ? null : target.toFixed(2),
    };
}

async function handler(req: Request): Promise<Response> {
    if (!(await isAuthenticated(req))) return new Response('Forbidden', { status: 403 });
    if (req.method !== 'GET') return new Response(null, { status: 405 });

    const db = getDb();
    const openPositions = await getOpenPositions(db);
    // 규칙을 못 읽었으면 붙이지 않는다. 포지션과 손익은 그대로 보여준다.
    const ruleOf = await readExitRules(db).catch(() => null);
    const now = new Date();
    // 봇이 다음에 판단할 장: 장중이면 오늘, 마감 뒤나 휴장일이면 다음 거래일. 끝난 장의 기준을 보여주면 오늘 밤 팔 주식을
    // 내일 판다고 읽는다(미국 장 마감은 한국 아침이다).
    const decision = nextSession(now, 'close');

    return Response.json(
        await Promise.all(
            openPositions.map(async (p) => {
                const rule = ruleOf?.(p.symbol);
                const lastClose =
                    rule && p.openedAt ? closeAfterTradingDays(p.openedAt, rule.maxHoldDays) : null;
                return {
                    ...(await withMarket(p, now)),
                    ...rule,
                    // 산 날을 빼고 그 장이 며칠째 거래일인가. 봇이 보유 기간을 세는 것과 같다.
                    holdDays: p.openedAt ? tradingDaysSince(p.openedAt, decision) : null,
                    decidesAt: decisionTimeOf(decision).toISOString(),
                    // 기한이 지났으면 다음 판단에서 판다.
                    ...(lastClose && {
                        sellBy: decisionTimeOf(
                            lastClose > decision ? lastClose : decision,
                        ).toISOString(),
                    }),
                };
            }),
        ),
    );
}

// Vercel Node runtime: expose Web `Request`/`Response` handlers via named HTTP-method
// exports. A bare `export default` would be treated as the legacy `(req, res)` handler.
export const GET = handler;
