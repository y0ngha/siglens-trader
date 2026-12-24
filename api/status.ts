import { getDb } from './_lib/db.js';
import { isAuthenticated } from './_lib/auth.js';
import { readBotBudget } from './_lib/bot-budget.js';
import { getAvailableCashUsd } from './_lib/cash.js';
import {
    getOpenPositions,
    getConfigValue,
    getTodayTradeCount,
    getLatestSizing,
    getIndexDipRows,
} from '../lib/db/queries.js';
import { configuredBrokers, runWithBroker } from '../lib/broker-context.js';
import { budgetCash } from '../lib/strategy/allocation.js';
import { INDEX_DIP_SYMBOLS, foldIndexDip, indexDipStats } from '../lib/strategy/index-dip.js';

async function handler(req: Request): Promise<Response> {
    if (!(await isAuthenticated(req))) return new Response('Forbidden', { status: 403 });
    if (req.method !== 'GET') return new Response(null, { status: 405 });

    const db = getDb();
    const [openPositions, tradingMode, todayTrades, tradingEnabled, maxTradesPerDay] =
        await Promise.all([
            getOpenPositions(db),
            getConfigValue<string>(db, 'trading_mode'),
            getTodayTradeCount(db),
            getConfigValue<boolean>(db, 'trading_enabled'),
            getConfigValue<number>(db, 'max_trades_per_day'),
        ]);

    const mode = tradingMode ?? 'dry_run';
    // 대시보드의 `보유 현금`. **execute cron과 같은 함수를 쓴다** — 계산을 두 벌 두면
    // 화면의 현금과 실제 사이징이 쓰는 현금이 조용히 갈라진다.
    //
    // 조회 실패는 `null`이고 UI는 그걸 `—`로 그린다. 0으로 떨어뜨리지 않는 이유:
    // "브로커를 못 읽었다"와 "현금이 없다"는 다른 상태이고, 후자로 표시하면 운영자가
    // 있지도 않은 잔고 소진을 믿게 된다.
    //
    // 칸 수·한도는 설정이 아니라 execute가 총자산에서 도출한 값이다 — 마지막 런이 쓴 값을 그대로 보여 준다.
    // 대시보드가 따로 계산하면 감시 종목 시세가 없어 칸 수가 실제와 갈라진다.
    //
    // 둘 다 **계좌마다 따로 도는 값**이라 계좌별로 낸다(`accounts`).
    const accounts = await Promise.all(
        configuredBrokers().map((broker) =>
            runWithBroker(broker, async () => {
                const sizing = await getLatestSizing(db).catch(() => null);
                const held = await getOpenPositions(db);
                const budget = await readBotBudget(db, mode);
                return {
                    broker,
                    cashBalance: await getAvailableCashUsd(db, mode).catch(() => null),
                    activePositions: held.length,
                    todayTrades: await getTodayTradeCount(db),
                    sizing: sizing ? { ...sizing.sizing, at: sizing.at.toISOString() } : null,
                    /** 봇이 든 주식의 원가. */
                    invested: held.reduce((sum, p) => sum + Number(p.avgPrice) * p.quantity, 0),
                    // 봇은 위의 현금이 아니라 이 `limit`까지만 쓴다(`invested`를 뺀 만큼이 남은 돈이다). `since`는 이 예산을 저장한 때다:
                    // 화면이 방금 고친 금액에 앞의 손익을 붙이지 않게 한다.
                    botBudget: budget && {
                        limit: budgetCash(Infinity, budget, 0),
                        realized: budget.realized,
                        since: budget.since.toISOString(),
                    },
                };
            }),
        ),
    );
    // 합계는 현금만 낸다. 한 계좌라도 못 읽으면 합계는 모른다 — 읽지 못한 값은 0이 아니다.
    const cashBalance = accounts.every((a) => a.cashBalance != null)
        ? accounts.reduce((sum, a) => sum + (a.cashBalance as number), 0)
        : null;

    // 지수 저가 마감 트랙의 가상 장부. 조회 실패는 null — "기록 없음"과 구분한다.
    const indexDip = await getIndexDipRows(db, INDEX_DIP_SYMBOLS)
        .then((rows) => {
            const book = foldIndexDip(rows);
            return {
                open: [...book.open.values()],
                '1x': indexDipStats(book, '1x'),
                '3x': indexDipStats(book, '3x'),
            };
        })
        .catch(() => null);

    return Response.json({
        running: true,
        tradingMode: mode,
        activePositions: openPositions.length,
        todayTrades,
        tradingEnabled: tradingEnabled ?? true,
        maxTradesPerDay: maxTradesPerDay ?? 20,
        cashBalance,
        sizing: accounts[0].sizing,
        accounts,
        indexDip,
    });
}

export const GET = handler;
