import { configuredBrokers, runWithBroker, type BrokerName } from '../../lib/broker-context.js';
import { fetchLivePriceDetail, type LivePriceDetail } from '../../lib/data/live-price.js';
import { getRegularQuote, getStockName } from '../../lib/trading/orders.js';
import { withDeadline } from '../cron/_analysis-io.js';

/** 이만큼만 기다리고 다음 증권사에 묻는다. */
const WAIT_MS = 1500;

/** 증권사에 차례로 묻는다. 토스가 먼저다: 체결 시각을 초까지 말한다(메리츠는 1분 단위다). 아무도 주지 않으면 null. */
async function askBrokers<T>(
    what: string,
    ask: () => Promise<T | null>,
): Promise<{ broker: BrokerName; found: T } | null> {
    const isToss = (name: BrokerName) => Number(name === 'toss');
    for (const broker of configuredBrokers().sort((a, b) => isToss(b) - isToss(a))) {
        try {
            const found = await withDeadline(runWithBroker(broker, ask), WAIT_MS);
            if (found != null) return { broker, found };
        } catch (err) {
            console.warn('[quote] 조회 실패', broker, what, String(err));
        }
    }
    return null;
}

async function brokerQuote(symbol: string): Promise<LivePriceDetail | null> {
    const answer = await askBrokers(symbol, () => getRegularQuote(symbol));
    return answer && { source: answer.broker, ...answer.found };
}

/**
 * 정규장의 시세. 화면과 예약이 본다. 증권사에 묻고, 답한 곳이 없을 때만 FMP다: FMP는 분당 호출 한도를 넘으면 분이 바뀔 때까지 모두 거절해,
 * 매 분 도는 손절 감시가 시세 없이 지나간다(2026-12-25 실측).
 */
export const regularQuote = async (symbol: string): Promise<LivePriceDetail> =>
    (await brokerQuote(symbol)) ?? fetchLivePriceDetail(symbol, { log: false });

/** 봇이 보는 시세. 규칙을 검증한 일봉과 같은 FMP가 먼저고, 못 읽었을 때 증권사의 것으로 메운다. */
export async function botQuote(symbol: string): Promise<LivePriceDetail> {
    const quote = await fetchLivePriceDetail(symbol);
    return quote.price == null ? ((await brokerQuote(symbol)) ?? quote) : quote;
}

const names = new Map<string, string>();
/** 종목 이름. 한 번 알면 다시 묻지 않는다. */
export async function stockName(symbol: string): Promise<string | null> {
    const known = names.get(symbol);
    if (known) return known;
    const answer = await askBrokers(`${symbol} 이름`, () => getStockName(symbol));
    const name = answer?.found ?? (await fetchLivePriceDetail(symbol, { log: false })).name;
    if (name) names.set(symbol, name);
    return name ?? null;
}
