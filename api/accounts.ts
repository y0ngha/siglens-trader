import { getDb } from './_lib/db.js';
import { isAuthenticated } from './_lib/auth.js';
import { getBotClaimedBuyQuantities, getConfigValue, getOpenPositions } from '../lib/db/queries.js';
import { isUsHolding } from '../lib/db/holdings-sync.js';
import { configuredBrokers, runWithBroker } from '../lib/broker-context.js';
import { getBuyingPower, getHoldings } from '../lib/trading/account.js';

/**
 * 계좌별 현금과 **브로커가 실제로 들고 있는** 미국 주식 — 매매 화면의 계좌 카드.
 *
 * 보유는 봇 몫(`botQuantity`, 그 계좌의 열린 봇 포지션)과 나머지(`manualQuantity`)로 가른다. 수동 매도는
 * 나머지만 팔 수 있다. `dry_run`에서는 봇 포지션이 모의라 계좌에 없으므로 봇 몫은 0이다.
 *
 * 한 계좌의 조회 실패는 그 계좌의 `error`로만 남는다 — 현금·보유를 0이나 빈 목록으로 채우지 않는다.
 */
/** 봇 몫 = 열린 포지션 + 아직 포지션이 되지 않은 봇 매수 — 수동 매도 가드(`orders.ts`)와 같은 기준. */
async function botQuantities(db: ReturnType<typeof getDb>): Promise<Map<string, number>> {
    const [positions, claimed] = await Promise.all([
        getOpenPositions(db),
        getBotClaimedBuyQuantities(db, new Date(Date.now() - 7 * 24 * 60 * 60 * 1000)),
    ]);
    const out = new Map(claimed);
    for (const p of positions) out.set(p.symbol, (out.get(p.symbol) ?? 0) + p.quantity);
    return out;
}

async function handler(req: Request): Promise<Response> {
    if (!(await isAuthenticated(req))) return new Response('Forbidden', { status: 403 });
    if (req.method !== 'GET') return new Response(null, { status: 405 });

    const db = getDb();
    const botIsLive =
        ((await getConfigValue<string>(db, 'trading_mode')) ?? 'dry_run') !== 'dry_run';

    const accounts = await Promise.all(
        configuredBrokers().map((broker) =>
            runWithBroker(broker, async () => {
                const [cash, holdings, positions] = await Promise.allSettled([
                    getBuyingPower('USD'),
                    getHoldings(),
                    botIsLive ? botQuantities(db) : Promise.resolve(new Map<string, number>()),
                ]);
                const failed = [cash, holdings, positions].find((r) => r.status === 'rejected');
                const botQty =
                    positions.status === 'fulfilled' ? positions.value : new Map<string, number>();
                return {
                    broker,
                    cash: cash.status === 'fulfilled' ? cash.value : null,
                    // 봇 몫을 못 읽으면 보유도 내지 않는다 — 봇의 주식이 "수동으로 팔 수 있는 주식"으로 보인다.
                    holdings:
                        holdings.status === 'fulfilled' && positions.status === 'fulfilled'
                            ? holdings.value.filter(isUsHolding).map((h) => {
                                  const bot = Math.min(botQty.get(h.symbol) ?? 0, h.quantity);
                                  return {
                                      symbol: h.symbol,
                                      quantity: h.quantity,
                                      avgPrice: h.avgPrice,
                                      currentPrice: h.currentPrice,
                                      botQuantity: bot,
                                      manualQuantity: Math.floor(h.quantity - bot + 1e-9),
                                  };
                              })
                            : null,
                    error:
                        failed?.status === 'rejected'
                            ? failed.reason instanceof Error
                                ? failed.reason.message
                                : String(failed.reason)
                            : null,
                };
            }),
        ),
    );
    return Response.json(accounts);
}

export const GET = handler;
