import { meritzFetch, meritzList, MeritzApiError, RATE_LIMIT } from './client.js';
import { holdingExchange } from './account.js';
import { parseDecimal } from '../../validation.js';
import {
    delay,
    getTradingRedis,
    mapStatus,
    positiveOrNull,
    validateOrderInputs,
} from '../_util.js';
import type {
    BrokerOrderSummary,
    OrderDetail,
    OrderOutcome,
    OrderSide,
    TossOrderStatus,
} from '../types.js';

const POLL_ATTEMPTS = 3;
const POLL_INTERVAL_MS = 1500;
/** 주문구분코드 — 시장가. 본 시스템은 시장가 정수 수량만 낸다. */
const ORDER_CLS_MARKET = '05';
const EXCHANGE_CACHE_TTL_S = 30 * 86_400;
const DAY_MS = 86_400_000;
const ymd = (ms: number) => new Date(ms).toISOString().slice(0, 10).replaceAll('-', '');

/** 시세용 거래소 코드 → 주문용 벤더 코드. 미국 3개 거래소만 본다. */
const US_EXCHANGES = [
    ['OQ', '0537'], // 나스닥
    ['NY', '0321'], // 뉴욕
    ['AX', '0066'], // 아멕스
] as const;

const exchangeMemo = new Map<string, string>();

/**
 * 종목이 상장된 거래소의 벤더 코드. 주문에 필수인데 종목만으로 알려 주는 조회가 없다.
 *
 * - 매도는 잔고 행에 코드가 있다 — 그걸 먼저 쓴다. 손절이 시세 조회 장애에 막히면 안 된다(원칙 7).
 * - 그 밖에는 현재가 조회를 거래소별로 불러 종목코드가 채워져 오는 곳을 찾는다(스펙: 틀린 거래소는 오류 없이
 *   `iscd`가 빈 값).
 *
 * 결과는 프로세스와 Redis에 둔다 — 상장 거래소는 사실상 바뀌지 않는다.
 */
async function resolveExchange(symbol: string, side: OrderSide): Promise<string> {
    const sym = symbol.toUpperCase();
    const memo = exchangeMemo.get(sym);
    if (memo) return memo;
    const r = getTradingRedis();
    const key = `meritz:exch:${sym}`;
    const remember = async (code: string) => {
        exchangeMemo.set(sym, code);
        if (r) await r.set(key, code, { ex: EXCHANGE_CACHE_TTL_S });
        return code;
    };
    if (r) {
        const cached = await r.get<string>(key);
        if (cached) {
            exchangeMemo.set(sym, String(cached));
            return String(cached);
        }
    }
    if (side === 'SELL') {
        const held = await holdingExchange(sym).catch(() => undefined);
        if (held) return remember(held);
    }
    let lastError: MeritzApiError | undefined;
    for (const [quoteCode, vendorCode] of US_EXCHANGES) {
        try {
            const env = await meritzFetch<{ iscd?: string }>('GET', '/market/v1/overseas/prices', {
                query: {
                    mrkt_div_code: 'OV',
                    mrkt_cls_code: quoteCode,
                    iscd: sym,
                    dely_rltm_cls_code: '0',
                },
            });
            if (env.data?.iscd?.trim().toUpperCase() !== sym) continue;
        } catch (err) {
            // 거래소가 틀렸을 때 빈 값 대신 오류를 주는 경우도 다음 거래소로 넘긴다. 그 외(네트워크 등)는 실패다.
            if (!(err instanceof MeritzApiError)) throw err;
            lastError = err;
            continue;
        }
        return remember(vendorCode);
    }
    throw new Error(
        `Meritz: exchange not found for ${sym}${lastError ? ` (${lastError.code}: ${lastError.message})` : ''}`,
    );
}

/** 당일 주문체결내역(`today`)과 기간 주문체결내역(`history`) 행의 합집합 — 수량·체결 필드 이름이 다르다. */
interface OrderRowRaw {
    oder_date?: string;
    oder_no?: number | string;
    orgl_oder_no?: number | string;
    iscd?: string;
    ovrs_stck_symb_iscd?: string; // today 전용
    seln_byov_clcd?: string; // "1" 매도 · "2" 매수
    odqt?: number | string; // today
    oder_dqty?: string; // history
    cntg_qty?: number | string; // today
    cntg_dqty?: string; // history
    cntg_crnc_prc?: string;
    cntg_camt?: string;
    cncl_cnfr_qty?: number | string; // today 전용 — 취소가 확정된 수량
    ovrs_stck_oder_stat_cls_code?: string; // "0" 정상 · "1" 거부 · "2" 자동거부 · "3" 자동취소(체결후) · "4" 미접수
    oder_rctf_cncl_cls_code?: string; // "0" 원주문 · "1" 정정 · "2" 취소
    oder_exec_ymdh?: string; // "YYYY-MM-DD HH:MM:SS"
    ovrs_stck_rfus_reas?: string;
}

interface OrderRow {
    date: string;
    no: number;
    symbol: string;
    side: OrderSide;
    quantity: number;
    filled: number;
    avgPrice: number | null;
    status: TossOrderStatus;
    orderedAt: Date;
    rejectReason?: string;
}

const orderId = (date: string, no: number) => `${date}-${no}`;

/** 원주문 행만 정규화한다. 정정·취소 행은 원주문의 취소 여부를 정하는 데만 쓴다. */
function toOrderRows(raws: OrderRowRaw[]): OrderRow[] {
    // history에는 취소확인수량이 없다 — 접수된 취소 행이 가리키는 주문을 취소된 것으로 본다.
    const cancelTargets = new Set(
        raws
            .filter(
                (r) => r.oder_rctf_cncl_cls_code === '2' && r.ovrs_stck_oder_stat_cls_code === '0',
            )
            .map((r) => orderId(String(r.oder_date), Number(r.orgl_oder_no))),
    );
    const out: OrderRow[] = [];
    for (const r of raws) {
        const no = Number(r.oder_no);
        if (r.oder_rctf_cncl_cls_code !== '0' || !r.oder_date || !Number.isInteger(no)) continue;
        const quantity = parseDecimal(r.odqt ?? r.oder_dqty, NaN);
        const filled = parseDecimal(r.cntg_qty ?? r.cntg_dqty, NaN);
        // 수량을 못 읽는 행은 버린다 — 0으로 읽으면 부분 체결 뒤 취소가 "체결 없는 취소"가 돼 체결분이 장부에서
        // 빠진다. 버리면 조회가 "not found"로 실패하고 reconcile이 다음 실행에서 다시 본다.
        if (!(quantity > 0) || !(filled >= 0)) continue;
        const amount = parseDecimal(r.cntg_camt, 0);
        const stat = r.ovrs_stck_oder_stat_cls_code;
        const canceled =
            stat === '3' ||
            (r.cncl_cnfr_qty != null
                ? parseDecimal(r.cncl_cnfr_qty, 0) > 0
                : cancelTargets.has(orderId(r.oder_date, no)));
        let status: TossOrderStatus;
        if (stat === '1' || stat === '2') status = 'REJECTED';
        else if (filled >= quantity - 1e-9) status = 'FILLED';
        else if (canceled) status = 'CANCELED';
        else if (filled > 0) status = 'PARTIAL_FILLED';
        else status = 'PENDING';
        out.push({
            date: r.oder_date,
            no,
            // history의 iscd는 거래소 접미어가 붙는다("PLTR.OQ")
            symbol: (r.ovrs_stck_symb_iscd ?? (r.iscd ?? '').replace(/\.[^.]*$/, '')).toUpperCase(),
            side: r.seln_byov_clcd === '1' ? 'SELL' : 'BUY',
            quantity,
            filled,
            // 여러 번에 나눠 체결되면 체결가격 칸이 평균인지 스펙이 말하지 않는다 — 체결금액 ÷ 체결수량이 평균이다.
            // 값이 없으면 0이 아니라 null이다(0은 "체결가 0원"으로 읽혀 매도 전량이 손실로 잡힌다).
            avgPrice:
                amount > 0 && filled > 0
                    ? Number((amount / filled).toFixed(6))
                    : positiveOrNull(r.cntg_crnc_prc),
            status,
            // 스펙은 시간대를 말하지 않는다. 한국 증권사 주문 시각이라 KST로 읽는다.
            orderedAt: new Date(`${(r.oder_exec_ymdh ?? '').replace(' ', 'T')}+09:00`),
            rejectReason: r.ovrs_stck_rfus_reas || undefined,
        });
    }
    return out;
}

async function todayOrders(): Promise<OrderRow[]> {
    // meritzList를 거친다 — 다음 페이지가 있다는데 이어 받을 수 없으면 잘린 목록으로 답하지 않고 throw한다.
    return toOrderRows(
        await meritzList<OrderRowRaw>('/trading/v1/overseas/orders/today', {
            cntg_cls_code: '0',
            seln_byov_clcd: '0',
        }),
    );
}

async function historyOrders(fromYmd: string, toYmd: string): Promise<OrderRow[]> {
    return toOrderRows(
        await meritzList<OrderRowRaw>('/trading/v1/overseas/orders/history', {
            oder_sta_date: fromYmd,
            oder_fin_date: toYmd,
            seln_byov_clcd: '0',
            cntg_cls_code: '0',
        }),
    );
}

/** 메리츠 주문번호는 날마다 다시 매겨져서 주문일자와 한 쌍이어야 한 건을 가리킨다 — id는 `YYYYMMDD-번호`다. */
function parseOrderId(id: string): { date: string; no: number } {
    const m = /^(\d{8})-(\d+)$/.exec(id);
    if (!m) throw new Error(`Meritz: invalid order id "${id}"`);
    return { date: m[1]!, no: Number(m[2]) };
}

/** 당일 목록(취소확인수량이 있다)에서 먼저 찾고, 없으면 그 날짜의 기간 내역에서 찾는다. */
async function findOrder(id: string): Promise<OrderRow> {
    const { date, no } = parseOrderId(id);
    const match = (o: OrderRow) => o.date === date && o.no === no;
    const row = (await todayOrders()).find(match) ?? (await historyOrders(date, date)).find(match);
    if (!row) throw new Error(`Meritz: order ${id} not found`);
    return row;
}

export async function getOrder(id: string): Promise<OrderDetail> {
    const row = await findOrder(id);
    return {
        orderId: id,
        status: row.status,
        filledQuantity: row.filled,
        avgFilledPrice: row.avgPrice,
        canceledAt: null,
    };
}

interface OrderAck {
    oder_no?: number | string;
    warn_cls_code?: string;
    warn_msg?: string;
}

export async function cancelOrder(id: string): Promise<void> {
    const row = await findOrder(id);
    const remaining = row.quantity - row.filled;
    if (!(remaining > 0)) throw new Error(`Meritz: order ${id} has nothing to cancel`);
    const env = await meritzFetch<OrderAck>('POST', '/trading/v1/overseas/orders/cancel', {
        body: {
            oder_date: row.date,
            orgl_oder_no: row.no,
            oder_cls_code: ORDER_CLS_MARKET,
            odqt: remaining,
        },
    });
    if (env.data?.warn_cls_code !== '0') {
        throw new Error(
            `Meritz: cancel not accepted (${env.data?.warn_msg || env.rsp_msg || '?'})`,
        );
    }
}

async function executeOrder(
    side: OrderSide,
    symbol: string,
    quantity: number,
    clientOrderId?: string,
): Promise<OrderOutcome> {
    validateOrderInputs(symbol, quantity);
    // 메리츠 주문에는 멱등 키가 없다. clientOrderId는 브로커로 가지 않고 장부(order_tracking)용으로만 돌려준다.
    const coid = clientOrderId ?? crypto.randomUUID();
    const rejected = (rejectReason: string): OrderOutcome => ({
        orderId: '',
        clientOrderId: coid,
        status: 'rejected',
        rejectReason,
    });

    // 거래소를 못 찾으면 주문은 나가지 않았다 — 'rejected'가 사실이고, 청산이면 다음 틱이 다시 낸다.
    let exchange: string;
    try {
        exchange = await resolveExchange(symbol, side);
    } catch (err) {
        return rejected(err instanceof Error ? err.message : String(err));
    }

    let ack: OrderAck | undefined;
    try {
        ({ data: ack } = await meritzFetch<OrderAck>(
            'POST',
            `/trading/v1/overseas/orders/${side === 'BUY' ? 'buy' : 'sell'}`,
            {
                body: {
                    ovrs_stck_symb_iscd: symbol.toUpperCase(),
                    ovrs_exch_vndr_idno: exchange,
                    oder_cls_code: ORDER_CLS_MARKET,
                    oder_cond_cls_code: '0',
                    odqt: quantity,
                    ovrs_stck_oder_prc: '0', // 시장가 계열은 0
                },
            },
        ));
    } catch (err) {
        // 업무 코드(rsp_cd가 숫자 계열)는 서버가 주문을 읽고 거절한 것이다(잔고 부족·장 종료 등) → 'rejected'.
        // 호출 한도(EGW00200)도 처리되지 않은 요청이라 같다. 그 밖은 접수 여부를 모른다 → rethrow, reconcile이
        // 주문 목록에서 찾는다: rsp_cd 없는 실패(5xx·타임아웃)와, 주문을 넘긴 뒤에 났을 수 있는 게이트웨이 코드(EGW·IGW).
        if (
            err instanceof MeritzApiError &&
            (err.code === RATE_LIMIT || !/^(http-|[EI]GW)/.test(err.code))
        ) {
            return rejected(`${err.code}: ${err.message}`);
        }
        throw err;
    }
    // warn_cls_code가 "0"이 아닌 값이면 접수되지 않은 것이다(경고·보류·PTP 과세 확인). **못 읽은 것은 거절이 아니다** —
    // 200 응답은 접수됐을 수 있고, 거절로 닫으면 체결분이 장부에서 빠진 채 다음 틱이 같은 주문을 또 낸다.
    if (typeof ack?.warn_cls_code === 'string' && ack.warn_cls_code !== '0') {
        return rejected(ack.warn_msg || 'order not accepted');
    }
    const no = Number(ack?.oder_no);
    // 접수는 됐는데 주문번호를 못 읽었다 — id 없는 미확정으로 두면 reconcile이 종목·수량·시각으로 찾는다.
    if (!Number.isInteger(no) || no <= 0)
        return { orderId: '', clientOrderId: coid, status: 'pending' };

    // 응답에는 주문번호만 있고 주문일자가 없다. 당일 목록에서 그 번호의 원주문을 찾아 일자와 상태를 함께 얻는다.
    const mine = (o: OrderRow) =>
        o.no === no &&
        o.side === side &&
        o.symbol === symbol.toUpperCase() &&
        Math.abs(o.quantity - quantity) < 1e-6;
    let last: OrderRow | undefined;
    for (let i = 0; i < POLL_ATTEMPTS; i++) {
        try {
            last = (await todayOrders()).find(mine) ?? last; // 한 번 찾은 주문은 놓지 않는다
        } catch {
            break; // 폴링 실패는 best-effort — 아래 pending 반환으로 떨어져 reconcile이 확정
        }
        const mapped = last ? mapStatus(last.status, last.filled) : null;
        if (last && mapped) {
            return {
                orderId: orderId(last.date, no),
                clientOrderId: coid,
                status: mapped,
                filledQuantity: last.filled,
                avgFilledPrice: last.avgPrice ?? undefined,
                rejectReason: mapped === 'rejected' ? last.rejectReason : undefined,
            };
        }
        if (i < POLL_ATTEMPTS - 1) await delay(POLL_INTERVAL_MS);
    }

    // 당일 목록에서 못 찾았다. 받은 주문번호를 버리기 전에 앞뒤 하루의 기간 내역에서 한 번 더 찾는다 —
    // 번호·종목·방향·수량이 맞는 주문이 **딱 한 건**일 때만 믿는다(번호는 날마다 다시 매겨진다).
    if (!last) {
        const kstNow = Date.now() + 9 * 3_600_000;
        const near = await historyOrders(ymd(kstNow - DAY_MS), ymd(kstNow + DAY_MS)).then(
            (rows) => rows.filter(mine),
            () => [],
        );
        if (near.length === 1) last = near[0];
    }

    // 미확정. 일자를 못 얻었으면 id를 비운다 — 추측한 날짜로 id를 만들면 다른 날의 같은 번호 주문을 가리킬 수 있다.
    return {
        orderId: last ? orderId(last.date, no) : '',
        clientOrderId: coid,
        status: 'pending',
        filledQuantity: last?.filled,
        avgFilledPrice: last?.avgPrice ?? undefined,
    };
}

export function executeBuyOrder(symbol: string, quantity: number, clientOrderId?: string) {
    return executeOrder('BUY', symbol, quantity, clientOrderId);
}

export function executeSellOrder(symbol: string, quantity: number, clientOrderId?: string) {
    return executeOrder('SELL', symbol, quantity, clientOrderId);
}

/**
 * 한 종목의 브로커 주문을 KST 날짜 구간으로 조회한다(reconcile이 id 없는 주문을 맞춰 볼 때 쓴다).
 * 주문일자가 KST 기준인지 스펙이 말하지 않아 시작을 하루 앞당긴다 — 호출부가 시각으로 다시 거른다.
 */
export async function listBrokerOrders(
    symbol: string,
    fromKst: string,
    toKst: string,
): Promise<BrokerOrderSummary[]> {
    const rows = (
        await historyOrders(ymd(Date.parse(fromKst) - DAY_MS), ymd(Date.parse(toKst)))
    ).filter((o) => o.symbol === symbol.toUpperCase());
    // 시각을 못 읽는 행을 빼고 답하면 호출부가 "맞는 주문 없음"으로 종료 처리한다 — 조회 실패로 돌린다.
    if (rows.some((o) => Number.isNaN(o.orderedAt.getTime()))) {
        throw new Error('Meritz order history: unreadable oder_exec_ymdh');
    }
    return rows.map((o) => ({
        orderId: orderId(o.date, o.no),
        symbol: o.symbol,
        side: o.side,
        quantity: o.quantity,
        status: o.status,
        orderedAt: o.orderedAt,
    }));
}
