import { isEtRegularSessionOpen } from '@y0ngha/siglens-core';
import { configuredBrokers, runWithBroker, type BrokerName } from '../../lib/broker-context.js';
import { fetchLivePriceDetail, type LivePriceDetail } from '../../lib/data/live-price.js';
import { regularSession } from '../../lib/market-session.js';
import { getRegularQuote, getStockName } from '../../lib/trading/orders.js';
import { withDeadline } from '../cron/_analysis-io.js';

/** 이만큼만 기다리고 다음 증권사에 묻는다. */
const WAIT_MS = 1500;
/** 마지막 체결이 이보다 묵었으면 그곳의 시세가 멈춘 것일 수 있다. 한산한 종목도 그렇게 보이므로 다른 곳에 물어 가린다. */
const QUIET_MS = 3 * 60_000;
/** 두 곳이 말하는 체결 시각의 차이가 이 안이면 같은 때를 보고 있는 것이다. 메리츠는 1분 단위로 안다. */
const SAME_MS = 2 * 60_000;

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
async function* brokerQuotes(symbol: string): AsyncGenerator<LivePriceDetail> {
    for await (const { broker, found } of askBrokers(symbol, () => getRegularQuote(symbol))) {
        yield { source: broker, ...found };
    }
}

/** 가격만이 아니라 시가와 전일 종가까지 있다. */
const isWhole = (q: LivePriceDetail) =>
    q.price != null && q.open != null && q.previousClose != null;
/** 더 물을 것이 없는 답: 빠진 것이 없고 방금 체결됐다. 정규장이 닫혀 있으면 마지막 장의 것이라 묵지 않는다. */
const isLive = (q: LivePriceDetail) =>
    isWhole(q) &&
    (!isEtRegularSessionOpen(new Date()) || (q.at != null && Date.now() - q.at <= QUIET_MS));

/** `q`에 빠진 시가와 전일 종가를 `other`에서 채운다. 둘은 그 장이 끝날 때까지 그대로다. */
const patched = (q: LivePriceDetail, other: LivePriceDetail): LivePriceDetail => ({
    ...q,
    previousClose: q.previousClose ?? other.previousClose,
    ...(q.open == null &&
        other.open != null && {
            open: other.open,
            // 고가와 저가는 지금 가격까지 넓힌다.
            dayHigh: other.dayHigh && Math.max(other.dayHigh, q.price!),
            dayLow: other.dayLow && Math.min(other.dayLow, q.price!),
            volume: other.volume,
        }),
});

/**
 * 답이 왔다고 끝내지 않는다. 한 곳의 시세가 멈춰 있으면(어제든 오늘 아침이든 정상 응답으로 온다) 다른 곳은 지금 가격을 아는데도 손절이 나가지
 * 않는다. 방금의 온전한 답을 받거나 두 곳이 오늘의 같은 체결을 말할 때까지 차례로 묻고, 정규장 중에는 가장 최근에 체결된 것을 쓴다.
 */
async function pick(answers: AsyncIterable<LivePriceDetail>): Promise<LivePriceDetail | null> {
    const now = new Date();
    const openedAt = isEtRegularSessionOpen(now) ? regularSession(now).start : null;
    const isTodays = (q: LivePriceDetail) => openedAt == null || (q.at ?? 0) >= openedAt;
    let best: LivePriceDetail | null = null;
    for await (const quote of answers) {
        if (best?.price == null) {
            best = quote;
        } else if (quote.price != null) {
            const gap: number = openedAt == null ? 0 : (quote.at ?? 0) - (best.at ?? 0);
            // 어제의 답에서는 채우지 않는다. 그 전일 종가는 그저께의 것이다.
            if (gap > SAME_MS) best = isTodays(best) ? patched(quote, best) : quote;
            else if (isTodays(quote)) best = patched(best, quote);
            // 두 곳이 같은 체결을 말하면 멈춘 것이 아니라 한산한 것이다.
            if (Math.abs(gap) <= SAME_MS && isWhole(best) && isTodays(best)) return best;
        }
        if (isLive(best)) return best;
    }
    return best;
}

/**
 * 정규장의 시세. 화면과 예약이 본다. 증권사에 먼저 묻는다: FMP는 분당 호출 한도를 넘으면 분이 바뀔 때까지 모두 거절해, 매 분 도는 손절 감시가
 * 시세 없이 지나간다(2026-12-25 실측).
 */
export async function regularQuote(symbol: string): Promise<LivePriceDetail> {
    async function* everywhere() {
        yield* brokerQuotes(symbol);
        yield await fetchLivePriceDetail(symbol, { log: false });
    }
    return (await pick(everywhere()))!;
}

/**
 * 봇이 보는 시세. 규칙을 검증한 일봉과 같은 FMP가 먼저고, 못 읽었을 때 증권사의 것으로 메운다. 묵었거나 빠진 것이 있는 답으로는 메우지 않는다:
 * 봇은 시각을 보지 않아 어제 종가를 오늘 종가로 읽고, 전일 종가가 없으면 오늘의 손실을 산 값에서부터 센다.
 */
export async function botQuote(symbol: string): Promise<LivePriceDetail> {
    const quote = await fetchLivePriceDetail(symbol);
    if (quote.price != null) return quote;
    const backup = await pick(brokerQuotes(symbol));
    return backup && isLive(backup) ? backup : quote;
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
