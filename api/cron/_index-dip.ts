import type { Db } from '../../lib/db/index.js';
import { getIndexDipRows, type CronDecisionInput } from '../../lib/db/queries.js';
import { fetchLivePriceDetail } from '../../lib/data/live-price.js';
import { etDateOf, fetchDailyBars } from '../../lib/analysis/daily-bars.js';
import { INDEX_DIP_SYMBOLS, decideIndexDip, foldIndexDip } from '../../lib/strategy/index-dip.js';

/**
 * 두 번째 트랙(지수 저가 마감 매수)의 **가상 장부** — 주문을 내지 않는다. 가상 매수·매도를 결정 행으로
 * 돌려줄 뿐이고, 장부도 그 행들에서 복원한다. `_orders.ts`를 import하지 않는 것이 그 보장이다.
 * 실제 주문은 `execute.ts`가 같은 규칙(`decideIndexDip`)으로 따로 낸다 — 이 장부는 주문 스위치와 무관하게 돈다.
 *
 * execute가 모든 주문을 끝낸 뒤에 부른다 — FMP 호출이 실주문을 늦추지 않게.
 * 판단이 같은 날 재시도돼도 앞 런의 행이 장부에 있어 이중으로 사고팔지 않는다.
 */
export async function runIndexDipTrack(db: Db, now: Date): Promise<CronDecisionInput[]> {
    const book = foldIndexDip(await getIndexDipRows(db, INDEX_DIP_SYMBOLS));
    const today = etDateOf(now);
    const rows: CronDecisionInput[] = [];
    for (const symbol of INDEX_DIP_SYMBOLS) {
        const { price } = await fetchLivePriceDetail(symbol);
        const bars = price ? await fetchDailyBars(symbol, price, now) : null;
        if (!bars) {
            const reason = price ? 'bars_unavailable' : 'no_live_price';
            rows.push({ symbol, action: 'idx_data_error', detail: { reason } });
            continue;
        }
        const { action, ...rest } = decideIndexDip({
            bars,
            today,
            open: book.open.get(symbol) ?? null,
            lastExitDate: book.lastExitDate.get(symbol) ?? null,
        });
        if ('reason' in rest) {
            rows.push({ symbol, action, detail: rest });
            continue;
        }
        const { reading, ...extra } = rest;
        rows.push({ symbol, action, detail: { idx: { date: today, ...reading, ...extra } } });
    }
    return rows;
}
