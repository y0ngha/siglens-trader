import { isEtRegularSessionOpen } from '@y0ngha/siglens-core';
import { configuredBrokers, runWithBroker, type BrokerName } from '../../lib/broker-context.js';
import { fetchLivePriceDetail, type LivePriceDetail } from '../../lib/data/live-price.js';
import { regularSession } from '../../lib/market-session.js';
import { getRegularQuote, getStockName } from '../../lib/trading/orders.js';
import { withDeadline } from '../cron/_analysis-io.js';

/** 이만큼만 기다리고 다음 증권사에 묻는다. */
const WAIT_MS = 1500;

/** 증권사의 답을 차례로 준다. 토스가 먼저다: 체결 시각을 초까지 말한다(메리츠는 1분 단위다). 주지 못한 곳은 건너뛴다. */
async function* askBrokers<T>(
    what: string,
    ask: () => Promise<T | null>,
): AsyncGenerator<{ broker: BrokerName; found: T }> {
    const isToss = (name: BrokerName) => Number(name === 'toss');
    for (const broker of configuredBrokers().sort((a, b) => isToss(b) - isToss(a))) {
        try {
            const found = await withDeadline(runWithBroker(broker, ask), WAIT_MS);
            if (found != null) yield { broker, found };
        } catch (err) {
            console.warn('[quote] 조회 실패', broker, what, String(err));
        }
    }
}

/** 앞 장의 것이다: 정규장이 열려 있는데 오늘 체결이 없다. */
const STALE = 1;
/** 더 물을 것이 없는 답: 오늘의 체결이고 시가와 전일 종가까지 있다. */
const COMPLETE = 3;
/**
 * 답이 얼마나 쓸 만한가. 답이 왔다고 끝내면 안 된다: 한 곳의 시세가 어제에 멈춰 있으면, 다른 곳은 오늘 가격을 아는데도 손절이 하루 종일
 * 판단되지 않는다.
 */
function gradeOf(quote: LivePriceDetail | null): number {
    if (quote?.price == null) return 0;
    const now = new Date();
    const isStale =
        isEtRegularSessionOpen(now) && quote.at != null && quote.at < regularSession(now).start;
    if (isStale) return STALE;
    return quote.open == null || quote.previousClose == null ? 2 : COMPLETE;
}

/** 증권사의 답 가운데 가장 쓸 만한 것. */
async function brokerQuote(symbol: string): Promise<LivePriceDetail | null> {
    let best: LivePriceDetail | null = null;
    for await (const { broker, found } of askBrokers(symbol, () => getRegularQuote(symbol))) {
        const quote = { source: broker, ...found };
        if (gradeOf(quote) > gradeOf(best)) best = quote;
        if (gradeOf(best) === COMPLETE) break;
    }
    return best;
}

/**
 * 정규장의 시세. 화면과 예약이 본다. 증권사에 묻고, 모자랄 때만 FMP다: FMP는 분당 호출 한도를 넘으면 분이 바뀔 때까지 모두 거절해, 매 분 도는
 * 손절 감시가 시세 없이 지나간다(2026-12-25 실측).
 */
export async function regularQuote(symbol: string): Promise<LivePriceDetail> {
    const quote = await brokerQuote(symbol);
    if (quote && gradeOf(quote) === COMPLETE) return quote;
    const listed = await fetchLivePriceDetail(symbol, { log: false });
    return quote && gradeOf(quote) >= gradeOf(listed) ? quote : listed;
}

/**
 * 봇이 보는 시세. 규칙을 검증한 일봉과 같은 FMP가 먼저고, 못 읽었을 때 증권사의 것으로 메운다. 어제의 것으로는 메우지 않는다: 봇은 시각을
 * 보지 않아 어제 종가를 오늘 종가로 읽는다.
 */
export async function botQuote(symbol: string): Promise<LivePriceDetail> {
    const quote = await fetchLivePriceDetail(symbol);
    if (quote.price != null) return quote;
    const backup = await brokerQuote(symbol);
    return backup && gradeOf(backup) > STALE ? backup : quote;
}

const names = new Map<string, string>();
/** 종목 이름. 한 번 알면 다시 묻지 않는다. */
export async function stockName(symbol: string): Promise<string | null> {
    const known = names.get(symbol);
    if (known) return known;
    const read = async () => {
        for await (const { found } of askBrokers(`${symbol} 이름`, () => getStockName(symbol))) {
            return found;
        }
        return (await fetchLivePriceDetail(symbol, { log: false })).name;
    };
    const name = await read();
    if (name) names.set(symbol, name);
    return name ?? null;
}
