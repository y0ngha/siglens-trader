import { isEtRegularSessionOpen } from '@y0ngha/siglens-core';
import { meritzFetch, meritzList, MeritzApiError, RATE_LIMIT } from './client.js';
import { holdingExchange, US_MARKET } from './account.js';
import {
    isWithin,
    regularSession,
    sessionAt,
    tradingDayEnd,
    type ExtendedPrice,
    type SessionWindow,
} from '../../market-session.js';
import { parseDecimal } from '../../validation.js';
import {
    delay,
    getTradingRedis,
    limitPriceText,
    mapStatus,
    dateOrNull,
    positiveOrNull,
    validateOrderInputs,
} from '../_util.js';
import { regularQuoteOf, type DailyBar } from '../regular-quote.js';
import { OrderNotFoundError, UnknownOutcomeError } from '../types.js';
import type {
    BrokerOrderSummary,
    OpenOrder,
    OpenOrderType,
    Orderbook,
    OrderbookLevel,
    OrderDetail,
    OrderOutcome,
    OrderSide,
    RegularQuote,
    ReservedOrder,
    TossOrderStatus,
} from '../types.js';

const POLL_ATTEMPTS = 3;
const POLL_INTERVAL_MS = 1500;
/** 주문구분코드. 봇은 시장가만 내고, 지정가는 매매 화면의 수동 주문만 쓴다. */
const ORDER_CLS_MARKET = '05';
const ORDER_CLS_LIMIT = '01';
/**
 * 주문조건코드. "8"은 명세에 없지만 메리츠 앱에서 데이장에 낸 주문은 모두 이 코드였고, 다른 장의 주문은 모두 "0"이었다(실계좌의 석 달 치,
 * 2026-12-24).
 */
const COND_NONE = '0';
const COND_DAY_MARKET = '8';
/**
 * 호가유형코드(주문 목록의 행) → 주문 방식, 취소할 때 그대로 돌려줘야 하는 주문구분코드, 가격을 정한 주문인가. 가격 칸의 값만 보면 안
 * 된다: 시장가 행에 0이 온다고 스펙이 말하지 않는다. 지정가로 읽으면 번호를 잃은 시장가를 목록에서 찾지 못해 한 번 더 낸다.
 */
const ORDER_TYPES: Record<string, { type: OpenOrderType; cls: string; priced?: true }> = {
    '1': { type: 'market', cls: ORDER_CLS_MARKET },
    '2': { type: 'limit', cls: ORDER_CLS_LIMIT, priced: true },
    '4': { type: 'LOO', cls: '31', priced: true },
    '5': { type: 'LOC', cls: '32', priced: true },
    '6': { type: 'MOO', cls: '33' },
    '7': { type: 'MOC', cls: '34' },
    '8': { type: 'VWAP', cls: '35', priced: true },
    '9': { type: 'TWAP', cls: '36', priced: true },
    A: { type: 'VWAP', cls: '37' },
    B: { type: 'TWAP', cls: '38' },
};
const UNKNOWN_TYPE: (typeof ORDER_TYPES)[string] = { type: 'other', cls: ORDER_CLS_MARKET };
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
/** 세 거래소 어디에도 그런 종목이 없다. */
class UnknownSymbolError extends Error {}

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
    // 게이트웨이의 오류는 종목이 없다는 답이 아니다. 잠시 뒤에는 될 수 있다.
    if (lastError && /^(http-|[EI]GW)/.test(lastError.code)) throw lastError;
    throw new UnknownSymbolError(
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
    cncl_cnfr_qty?: number | string; // today 전용 — 취소가 확정된 수량. 취소 행에만 적힌다(원주문의 행은 0으로 남는다)
    ncnt_qty?: number | string; // today 전용 — 아직 걸려 있는 수량
    ovrs_stck_oder_prc?: string; // 주문 단가. 시장가는 0
    aspr_type_code?: string; // "1" 시장가 · "2" 지정가 · … (`ORDER_TYPES`)
    oder_cond_cls_code?: string; // "0" 조건 없음. 메리츠 앱에서 데이장에 낸 주문은 "8"이다(실계좌에서 확인)
    ovrs_stck_oder_stat_cls_code?: string; // "0" 정상 · "1" 거부 · "2" 자동거부 · "3" 자동취소(체결후) · "4" 미접수
    oder_rctf_cncl_cls_code?: string; // "0" 원주문 · "1" 정정 · "2" 취소
    oder_exec_ymdh?: string; // "YYYY-MM-DD HH:MM:SS"
    cntg_ymdh?: string; // 체결 시각, 같은 모양. 기간 내역에만 있고 체결이 없으면 빈 글자다
    ovrs_stck_rfus_reas?: string;
    ovrs_stck_mrkt_tr_cls_code?: string; // "01" 미국 · "02" 홍콩 · …
}

interface OrderRow {
    date: string;
    no: number;
    symbol: string;
    side: OrderSide;
    /** 일부만 취소했으면 그만큼 준 수량이다: 체결된 것 + 아직 걸려 있는 것. */
    quantity: number;
    filled: number;
    avgPrice: number | null;
    status: TossOrderStatus;
    orderedAt: Date;
    filledAt: Date | null;
    canceledAt: Date | null;
    /** 취소 주문으로 취소됐다. 자동취소("3")면 거래소나 증권사가 거둔 것이다. */
    wasCanceled: boolean;
    rejectReason?: string;
    /** 정정으로 생긴 주문이면 그 앞의 주문 번호. */
    amendOf: string | null;
    type: OpenOrderType;
    /** 취소와 정정에 원주문 그대로 넣는 것: 주문구분코드와 주문조건코드. */
    cls: string;
    cond: string;
    /** 가격을 정하지 않은 주문이면 null. */
    limitPrice: number | null;
    /** 아직 걸려 있다고 증권사가 말하는 수량. 말하지 않으면 남은 수량이다. */
    resting: number;
    isUs: boolean;
}

const orderId = (date: string, no: number) => `${date}-${no}`;
/** `YYYYMMDD`의 `days`일 뒤. */
const shiftDate = (date: string, days: number) =>
    ymd(Date.parse(`${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6)}`) + days * DAY_MS);
/** 목록의 시각은 한국 시간이다(실계좌에서 확인, 2026-12-24). */
const kstTime = (text: string | undefined) => dateOrNull(text && `${text.replace(' ', 'T')}+09:00`);
/** history의 iscd는 거래소 접미어가 붙는다("PLTR.OQ"). */
const symbolOf = (r: OrderRowRaw) =>
    (r.ovrs_stck_symb_iscd ?? (r.iscd ?? '').replace(/\.[^.]*$/, '')).toUpperCase();

/**
 * 원주문과 정정 주문 행을 정규화한다. 정정하면 새 번호의 행이 생기고 그 행이 실제로 체결되는 주문이다. 취소 행은
 * 주문이 아니라, 가리키는 주문의 취소 여부를 정하는 데만 쓴다.
 */
function toOrderRows(raws: OrderRowRaw[]): OrderRow[] {
    // 주문 번호 → 종목 · 방향. 번호는 날마다 다시 매겨져 종목까지 봐야 같은 주문인지 안다.
    const what = (r: OrderRowRaw) => `${symbolOf(r)}:${r.seln_byov_clcd}`;
    const orders = new Map(
        raws
            .filter((r) => r.oder_rctf_cncl_cls_code !== '2')
            .map((r) => [orderId(String(r.oder_date), Number(r.oder_no)), what(r)]),
    );
    // 취소 · 정정 행이 가리키는 주문. `orgl_oder_no`는 최초 주문이 아니라 바로 앞 주문이다(스펙).
    const targetOf = (r: OrderRowRaw) => {
        const no = Number(r.orgl_oder_no);
        const sameDay = orderId(r.oder_date!, no);
        // 행에 원주문의 날짜는 없다. 주문일자는 미국 거래일이라 한국 자정을 넘겨도 같지만(실계좌에서 확인), 같은 날짜에 그
        // 종목의 그 번호가 없으면 전날의 주문으로 본다.
        return orders.get(sameDay) === what(r) ? sameDay : orderId(shiftDate(r.oder_date!, -1), no);
    };
    const accepted = (kind: '1' | '2') =>
        raws.filter(
            (r) =>
                r.oder_rctf_cncl_cls_code === kind &&
                r.ovrs_stck_oder_stat_cls_code === '0' &&
                r.oder_date,
        );
    /**
     * 주문마다 취소한 수량과 마지막 취소의 시각. 당일 목록의 취소 행에는 확정된 수량이 따로 있다: 0이면 아직 접수만 된 것이라 세지
     * 않는다(그사이 체결될 수 있다). 기간 내역에는 그 칸이 없다. 수량을 못 읽은 취소는 전부 취소한 것으로 본다.
     */
    const cancels = new Map<string, { quantity: number; at: Date | null }>();
    for (const r of accepted('2')) {
        const quantity =
            r.cncl_cnfr_qty != null
                ? parseDecimal(r.cncl_cnfr_qty, 0)
                : (positiveOrNull(r.oder_dqty ?? r.odqt) ?? Infinity);
        const before = cancels.get(targetOf(r))?.quantity ?? 0;
        cancels.set(targetOf(r), { quantity: before + quantity, at: kstTime(r.oder_exec_ymdh) });
    }
    const amendTargets = new Set(accepted('1').map(targetOf));
    const out: OrderRow[] = [];
    for (const r of raws) {
        const no = Number(r.oder_no);
        const kind = r.oder_rctf_cncl_cls_code;
        if ((kind !== '0' && kind !== '1') || !r.oder_date || !Number.isInteger(no)) continue;
        const id = orderId(r.oder_date, no);
        const ordered = parseDecimal(r.odqt ?? r.oder_dqty, NaN);
        const filled = parseDecimal(r.cntg_qty ?? r.cntg_dqty, NaN);
        // 수량을 못 읽는 행은 버린다 — 0으로 읽으면 부분 체결 뒤 취소가 "체결 없는 취소"가 돼 체결분이 장부에서
        // 빠진다. 버리면 조회가 "not found"로 실패하고 reconcile이 다음 실행에서 다시 본다.
        if (!(ordered > 0) || !(filled >= 0)) continue;
        const how = ORDER_TYPES[r.aspr_type_code ?? ''] ?? UNKNOWN_TYPE;
        const amount = parseDecimal(r.cntg_camt, 0);
        const stat = r.ovrs_stck_oder_stat_cls_code;
        // 취소한 수량은 취소 행이 말해 준다. 원주문의 행만 보면 안 된다: 다 취소돼도 그 칸은 0이다(실계좌에서 확인, 2026-12-24).
        const cancel = cancels.get(id);
        // 취소 행이 있는데 걸려 있는 수량이 없으면 다 거둔 것이다. 확정 수량이 늦게 차도 그렇다.
        const isGone = cancel != null && parseDecimal(r.ncnt_qty, NaN) === 0;
        const taken = isGone
            ? ordered - filled
            : Math.max(cancel?.quantity ?? 0, parseDecimal(r.cncl_cnfr_qty, 0));
        // 증권사 앱에서는 일부만 취소할 수 있다. 전부 취소된 것으로 읽으면 살아 있는 나머지가 장부에서 사라진다.
        const canceled = stat === '3' || (taken > 0 && filled + taken >= ordered - 1e-9);
        const quantity = canceled ? ordered : ordered - taken;
        // 정정 여부는 정정 행이 가리키는지로만 본다. 당일 목록의 정정확인수량은 원주문과 정정 주문 중 어느 행에
        // 채워지는지 스펙이 말하지 않는다 — 살아 있는 정정 주문을 "대체됨"으로 닫으면 안 된다.
        const replaced = amendTargets.has(id);
        let status: TossOrderStatus;
        if (stat === '1' || stat === '2') status = 'REJECTED';
        else if (filled >= quantity - 1e-9) status = 'FILLED';
        else if (replaced) status = 'REPLACED';
        else if (canceled) status = 'CANCELED';
        else if (filled > 0) status = 'PARTIAL_FILLED';
        else status = 'PENDING';
        out.push({
            date: r.oder_date,
            no,
            symbol: symbolOf(r),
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
            orderedAt: kstTime(r.oder_exec_ymdh) ?? new Date(NaN),
            filledAt: kstTime(r.cntg_ymdh),
            canceledAt: (canceled && cancel?.at) || null,
            wasCanceled: canceled && stat !== '3',
            rejectReason: r.ovrs_stck_rfus_reas || undefined,
            amendOf: kind === '1' ? targetOf(r) : null,
            type: how.type,
            cls: how.cls,
            cond: r.oder_cond_cls_code || COND_NONE,
            limitPrice: how.priced ? positiveOrNull(r.ovrs_stck_oder_prc) : null,
            resting: parseDecimal(r.ncnt_qty, quantity - filled),
            isUs: (r.ovrs_stck_mrkt_tr_cls_code ?? US_MARKET) === US_MARKET,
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

/**
 * 당일 목록(취소확인수량이 있다)에서 먼저 찾고, 없으면 그 날짜의 기간 내역에서 찾는다. 내역은 다음 날까지 읽는다 —
 * 자정을 넘겨 취소 · 정정한 행이 거기 있다.
 */
async function findOrder(id: string): Promise<OrderRow & { next?: OrderRow }> {
    const { date, no } = parseOrderId(id);
    const find = (rows: OrderRow[]) => {
        const row = rows.find((o) => o.date === date && o.no === no);
        const next = rows.find((o) => o.amendOf === id && o.status !== 'REJECTED');
        return row && { ...row, next };
    };
    const row = find(await todayOrders()) ?? find(await historyOrders(date, shiftDate(date, 1)));
    if (!row) throw new OrderNotFoundError(`Meritz: order ${id} not found`);
    return row;
}

export async function getOrder(id: string): Promise<OrderDetail> {
    const row = await findOrder(id);
    return {
        orderId: id,
        status: row.status,
        quantity: row.quantity,
        filledQuantity: row.filled,
        avgFilledPrice: row.avgPrice,
        canceledAt: row.canceledAt?.toISOString() ?? null,
        wasCanceled: row.wasCanceled,
        rejectReason: row.rejectReason,
        ...(row.status === 'REPLACED' &&
            row.next?.limitPrice != null && {
                replacedBy: {
                    orderId: orderId(row.next.date, row.next.no),
                    quantity: row.next.quantity,
                    limitPrice: row.next.limitPrice,
                },
            }),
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
            oder_cls_code: row.cls,
            odqt: remaining,
        },
    }).catch(unlessRefused);
    const ack = env.data;
    // 읽지 못한 답은 거절이 아니다. 거절로 보면 이루어진 취소를 사람이 거둔 것으로 읽는다.
    if (typeof ack?.warn_cls_code === 'string' && ack.warn_cls_code !== '0') {
        throw new Error(`Meritz: cancel not accepted (${ack.warn_msg || env.rsp_msg || '?'})`);
    }
}

/**
 * 앞뒤 하루의 기간 내역에서 조건에 맞는 주문이 **딱 한 건**일 때만 돌려준다 — 번호는 날마다 다시 매겨진다.
 */
async function findNearby(mine: (o: OrderRow) => boolean): Promise<OrderRow | undefined> {
    const kstNow = Date.now() + 9 * 3_600_000;
    const near = await historyOrders(ymd(kstNow - DAY_MS), ymd(kstNow + DAY_MS)).then(
        (rows) => rows.filter(mine),
        () => [],
    );
    return near.length === 1 ? near[0] : undefined;
}

/**
 * 서버가 요청을 읽고 거절한 것이 확실한가. 업무 코드(rsp_cd가 숫자 계열: 잔고 부족·장 종료 등)와 호출 한도(EGW00200,
 * 처리되지 않은 요청)다. 그 밖은 접수 여부를 모른다: rsp_cd 없는 실패(5xx·타임아웃)와, 주문을 넘긴 뒤에 났을 수 있는
 * 게이트웨이 코드(EGW·IGW).
 */
const isRefusal = (err: unknown): err is MeritzApiError =>
    err instanceof MeritzApiError && (err.code === RATE_LIMIT || !/^(http-|[EI]GW)/.test(err.code));

/** 거절이면 그대로, 접수됐는지 모르면 `UnknownOutcomeError`로 던진다. */
const unlessRefused = (err: unknown): never => {
    if (isRefusal(err)) throw err;
    throw new UnknownOutcomeError(err instanceof Error ? err.message : String(err));
};

/**
 * 미체결 지정가 주문의 가격을 바꾼다. 수량은 늘 남은 전량을 보낸다: 스펙이 `odqt`가 "바꿀 수량"인지 "새 주문
 * 수량"인지 말하지 않아서, 전량이면 어느 쪽으로 읽어도 같은 주문이 된다.
 */
export async function modifyOrder(id: string, limitPrice: number): Promise<{ orderId: string }> {
    const row = await findOrder(id);
    const remaining = row.quantity - row.filled;
    if (!(remaining > 0) || (row.status !== 'PENDING' && row.status !== 'PARTIAL_FILLED')) {
        throw new Error(`Meritz: order ${id} is not open (${row.status})`);
    }
    const body = {
        oder_date: row.date,
        orgl_oder_no: row.no,
        oder_cls_code: ORDER_CLS_LIMIT,
        odqt: remaining,
        ovrs_stck_oder_prc: limitPriceText(limitPrice),
        oder_cond_cls_code: row.cond,
    };
    const { data: ack, rsp_msg } = await meritzFetch<OrderAck>(
        'POST',
        '/trading/v1/overseas/orders/modify',
        { body },
    ).catch(unlessRefused);
    if (typeof ack?.warn_cls_code === 'string' && ack.warn_cls_code !== '0') {
        throw new Error(`Meritz: modify not accepted (${ack.warn_msg || rsp_msg || '?'})`);
    }
    // 새 번호를 못 읽었거나 목록에서 못 찾으면 id를 비운다. 날짜를 추측하면 다른 날의 같은 번호를 가리킬 수 있다.
    const no = Number(ack?.oder_no);
    if (!Number.isInteger(no) || no <= 0) return { orderId: '' };
    const mine = (o: OrderRow) => o.no === no && o.side === row.side && o.symbol === row.symbol;
    for (let i = 0; i < POLL_ATTEMPTS; i++) {
        const hit = await todayOrders().then(
            (rows) => rows.find(mine),
            () => undefined,
        );
        if (hit) return { orderId: orderId(hit.date, no) };
        if (i < POLL_ATTEMPTS - 1) await delay(POLL_INTERVAL_MS);
    }
    const near = await findNearby(mine);
    return { orderId: near ? orderId(near.date, no) : '' };
}

type MarketData = Record<string, string | number | undefined>;
/** 해외 시세 조회. 종목의 거래소를 찾지 못하면 undefined. */
async function marketData<T = MarketData>(
    path: string,
    symbol: string,
    query: Record<string, string> = {},
): Promise<T | undefined> {
    const vendor = await resolveExchange(symbol, 'BUY');
    const quoteCode = US_EXCHANGES.find(([, code]) => code === vendor)?.[0];
    if (!quoteCode) return undefined;
    const { data } = await meritzFetch<T>('GET', `/market/v1/overseas/${path}`, {
        query: {
            mrkt_div_code: 'OV',
            mrkt_cls_code: quoteCode,
            iscd: symbol.toUpperCase(),
            dely_rltm_cls_code: '0',
            ...query,
        },
    });
    return data;
}

const NO_VALUE = 'Meritz 시세 응답에 값이 없습니다';
/** `20261224` → `2026-12-24`. */
const dashed = (ymd: string | undefined) => ymd?.replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3');

/**
 * 1분마다 모은 체결의 마지막 줄. 메리츠의 시세 가운데 날짜와 시각이 있는 것은 이것뿐이고, 데이장부터 애프터장까지 이어져 있다. 적힌 시각은 그
 * 1분의 **끝**이고, 끝난 1분만 있다(2026-12-25에 틱과 맞춰 봤다). 거래된 적이 없으면 null.
 */
async function lastMinute(symbol: string): Promise<{ price: number; at: number } | null> {
    const rows = await marketData<
        Array<{ korea_date?: string; korea_hour?: string; prpr?: string }>
    >('trades/minutes', symbol);
    if (!Array.isArray(rows)) throw new Error(NO_VALUE);
    const [row] = rows;
    const clock = row?.korea_hour?.replace(/^(\d{2})(\d{2})(\d{2})$/, '$1:$2:$3');
    const end = kstTime(`${dashed(row?.korea_date)} ${clock}`);
    const price = positiveOrNull(row?.prpr);
    return end && price != null ? { price, at: end.getTime() - 60_000 } : null;
}

/** 장마다 따로 있는 현재가 조회와 그 응답의 이름. 프리장의 것은 명세에 없어 분 단위 체결의 가격을 쓴다. */
const EXTENDED_PRICE = {
    day: { path: 'prices/daytime', price: 'dytm_prpr', volume: 'dytm_acml_vol' },
    pre: null,
    regular: { path: 'prices', price: 'prpr', volume: 'acml_vol' },
    // 애프터장의 거래량은 정규장부터의 누적이라 쓰지 않는다.
    after: { path: 'prices/after', price: 'mkt_aft_prpr', volume: null },
} as const;

/**
 * 현재가에는 시각이 없다: 그 장에 체결이 없으면 앞 장의 가격이 그대로 온다. 이 장에서 체결이 있었다는 것은 분 단위 체결로 안다. 그래서 장이
 * 열리고 1분까지는, 체결이 있어도 없다고(null) 한다.
 */
export async function getExtendedPrice(
    symbol: string,
    session: SessionWindow,
): Promise<ExtendedPrice | null> {
    const spec = EXTENDED_PRICE[session.kind];
    const [minute, data] = await Promise.all([
        lastMinute(symbol),
        spec && marketData(spec.path, symbol),
    ]);
    if (spec && !data) throw new Error(NO_VALUE);
    if (!minute || !isWithin(minute.at, session)) return null;
    return {
        price: (spec && positiveOrNull(data?.[spec.price])) ?? minute.price,
        volume: spec?.volume ? positiveOrNull(data?.[spec.volume]) : null,
        at: minute.at,
    };
}

/** 메리츠에 없는 종목이면 null이다. */
const unlessUnknown = (err: unknown): null => {
    if (err instanceof UnknownSymbolError) return null;
    throw err;
};

async function dailyBars(symbol: string): Promise<DailyBar[]> {
    // 분할을 지난 봉에까지 반영한 것이다.
    const rows = await marketData<MarketData[]>('candles/days', symbol, { mod_stpr_cls_code: '0' });
    if (!Array.isArray(rows)) throw new Error(NO_VALUE);
    return rows.map((r) => ({
        date: dashed(String(r.date)) ?? '',
        open: positiveOrNull(r.oprc),
        high: positiveOrNull(r.hprc),
        low: positiveOrNull(r.lprc),
        close: positiveOrNull(r.prpr),
        volume: positiveOrNull(r.acml_vol),
    }));
}

export async function getRegularQuote(symbol: string): Promise<RegularQuote | null> {
    const now = new Date();
    const read = await Promise.all([
        dailyBars(symbol),
        isEtRegularSessionOpen(now) ? getExtendedPrice(symbol, regularSession(now)) : null,
    ]).catch(unlessUnknown);
    return read && regularQuoteOf(...read, now);
}

export async function getStockName(symbol: string): Promise<string | null> {
    const data = await marketData('prices', symbol).catch(unlessUnknown);
    return String(data?.kor_isnm ?? '').trim() || null;
}

const BOOK_DEPTH = 10;

/** 호가 10단계. 전부 0이면(시세 권한이 없거나 호가가 없는 시간) `null` — 0달러 호가로 답하지 않는다. */
export async function getOrderbook(symbol: string): Promise<Orderbook | null> {
    const data = await marketData('orderbook', symbol);
    const side = (prefix: 'askp' | 'bidp'): OrderbookLevel[] =>
        Array.from({ length: BOOK_DEPTH }, (_, i) => i + 1).flatMap((n) => {
            const price = positiveOrNull(data?.[`${prefix}${n}`]);
            return price == null
                ? []
                : [{ price, quantity: parseDecimal(data?.[`${prefix}_rsqn${n}`], 0) }];
        });
    const asks = side('askp').sort((a, b) => a.price - b.price);
    const bids = side('bidp').sort((a, b) => b.price - a.price);
    return asks.length || bids.length ? { asks, bids } : null;
}

async function executeOrder(
    side: OrderSide,
    symbol: string,
    quantity: number,
    clientOrderId?: string,
    limitPrice?: number,
): Promise<OrderOutcome> {
    validateOrderInputs(symbol, quantity);
    const priceText = limitPrice == null ? '0' : limitPriceText(limitPrice); // 시장가 계열은 0
    // 메리츠 주문에는 멱등 키가 없다. clientOrderId는 브로커로 가지 않고 장부(order_tracking)용으로만 돌려준다.
    const coid = clientOrderId ?? crypto.randomUUID();
    const rejected = (rejectReason: string): OrderOutcome => ({
        orderId: '',
        clientOrderId: coid,
        status: 'rejected',
        rejectReason,
    });

    // 거래소를 못 찾으면 주문은 나가지 않았다 — 'rejected'가 사실이고, 청산이면 다음 틱이 다시 낸다. 묻지 못한 것(`not-sent`)은 그런
    // 종목이 없다는 것과 다르다: 잠시 뒤 다시 내면 된다.
    let exchange: string;
    try {
        exchange = await resolveExchange(symbol, side);
    } catch (err) {
        const why = err instanceof Error ? err.message : String(err);
        if (err instanceof UnknownSymbolError) return rejected(why);
        return rejected(`not-sent: ${err instanceof MeritzApiError ? `${err.code}: ` : ''}${why}`);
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
                    oder_cls_code: limitPrice == null ? ORDER_CLS_MARKET : ORDER_CLS_LIMIT,
                    oder_cond_cls_code:
                        limitPrice != null && sessionAt(new Date()).kind === 'day'
                            ? COND_DAY_MARKET
                            : COND_NONE,
                    odqt: quantity,
                    ovrs_stck_oder_prc: priceText,
                },
            },
        ));
    } catch (err) {
        // 접수 여부를 모르면 rethrow, reconcile이 주문 목록에서 찾는다.
        if (isRefusal(err)) return rejected(`${err.code}: ${err.message}`);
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
        // 지정가는 대기하는 것이 보통이다. 목록에서 찾았으면(일자를 알았으면) 더 기다리지 않는다.
        if (last && limitPrice != null) break;
        if (i < POLL_ATTEMPTS - 1) await delay(POLL_INTERVAL_MS);
    }

    // 당일 목록에서 못 찾았다. 받은 주문번호를 버리기 전에 기간 내역에서 번호·종목·방향·수량으로 한 번 더 찾는다.
    if (!last) last = await findNearby(mine);

    // 미확정. 일자를 못 얻었으면 id를 비운다 — 추측한 날짜로 id를 만들면 다른 날의 같은 번호 주문을 가리킬 수 있다.
    return {
        orderId: last ? orderId(last.date, no) : '',
        clientOrderId: coid,
        status: 'pending',
        filledQuantity: last?.filled,
        avgFilledPrice: last?.avgPrice ?? undefined,
    };
}

export function executeBuyOrder(
    symbol: string,
    quantity: number,
    clientOrderId?: string,
    limitPrice?: number,
) {
    return executeOrder('BUY', symbol, quantity, clientOrderId, limitPrice);
}

export function executeSellOrder(
    symbol: string,
    quantity: number,
    clientOrderId?: string,
    limitPrice?: number,
) {
    return executeOrder('SELL', symbol, quantity, clientOrderId, limitPrice);
}

/**
 * 한 종목의 브로커 주문을 KST 날짜 구간으로 조회한다. 주문일자가 KST 기준인지 스펙이 말하지 않아 시작을 하루 앞당긴다 —
 * 호출부가 시각으로 다시 거른다. 기간 내역에 당일 주문이 들어 있는지도 말하지 않아 당일 목록과 합친다.
 */
export async function listBrokerOrders(
    symbol: string,
    fromKst: string,
    toKst: string,
): Promise<BrokerOrderSummary[]> {
    const [from, to] = [ymd(Date.parse(fromKst) - DAY_MS), ymd(Date.parse(toKst))];
    const today = (await todayOrders()).filter((o) => o.date >= from && o.date <= to);
    const byId = new Map<string, OrderRow>();
    for (const o of [...(await historyOrders(from, to)), ...today]) {
        if (o.symbol !== symbol.toUpperCase()) continue;
        // 두 곳에 다 있으면 체결이 더 많이 보이는 쪽, 같으면 체결 시각이 있는 기간 내역을 쓴다.
        const seen = byId.get(orderId(o.date, o.no));
        if (!seen || o.filled > seen.filled) byId.set(orderId(o.date, o.no), o);
    }
    const rows = [...byId.values()];
    // 시각을 못 읽는 행을 빼고 답하면 호출부가 "맞는 주문 없음"으로 종료 처리한다 — 조회 실패로 돌린다.
    if (rows.some((o) => Number.isNaN(o.orderedAt.getTime()))) {
        throw new Error('Meritz order history: unreadable oder_exec_ymdh');
    }
    return rows.map((o) => ({
        orderId: orderId(o.date, o.no),
        symbol: o.symbol,
        side: o.side,
        quantity: o.quantity,
        limitPrice: o.limitPrice,
        filledQuantity: o.filled,
        avgFilledPrice: o.avgPrice,
        status: o.status,
        orderedAt: o.orderedAt,
        filledAt: o.filledAt,
        amended: o.amendOf != null,
    }));
}

/**
 * 걸려 있는 주문 전부. 메리츠 앱에서 낸 것도 있다(실계좌에서 확인, 2026-12-24). 당일 주문뿐이라 당일 목록이면 된다. 거래일이 끝났는데 목록에
 * 그대로 남은 것은 걸려 있는 것이 아니다.
 */
export async function listOpenOrders(): Promise<OpenOrder[]> {
    const isOver = (at: Date) => !Number.isNaN(at.getTime()) && Date.now() >= tradingDayEnd(at);
    return (await todayOrders())
        .filter(
            (o) =>
                ['PENDING', 'PARTIAL_FILLED'].includes(o.status) &&
                o.resting > 0 &&
                o.isUs &&
                !isOver(o.orderedAt),
        )
        .map((o) => ({
            orderId: orderId(o.date, o.no),
            symbol: o.symbol,
            side: o.side,
            type: o.type,
            quantity: o.quantity,
            filledQuantity: o.filled,
            limitPrice: o.limitPrice,
            orderedAt: Number.isNaN(o.orderedAt.getTime()) ? null : o.orderedAt,
            ...(o.amendOf && { amendOf: o.amendOf }),
        }));
}

interface ReservedRowRaw {
    rsev_acpt_date?: string;
    rsev_acpt_srno?: number | string;
    ovrs_stck_mrkt_tr_cls_code?: string;
    ovrs_stck_symb_iscd?: string;
    seln_byov_clcd?: string;
    rsev_aspr_tpcd?: string; // "1" 지정가 · "2" 시장가 · …
    odqt?: number | string;
    acml_cntg_qty?: number | string;
    ovrs_stck_oder_prc?: number | string; // 시장가는 0
    oder_rsev_hour_clcd?: string;
    oder_sta_date?: string;
    oder_fin_date?: string;
}
/** 주문예약시간구분코드 → 그날 언제 나가는가. */
const RESERVED_AT: Record<string, ReservedOrder['at']> = {
    '0': 'open',
    '1': 'close-10',
    '2': 'close-30',
    '3': 'open+30',
};
/** 예약호가유형코드. 지정가와 시장가의 번호가 주문 목록과 반대다. */
const reservedType = (code = '') =>
    ORDER_TYPES[code === '1' ? '2' : code === '2' ? '1' : code] ?? UNKNOWN_TYPE;
/** 예약을 접수한 날로 찾는다. 기간 예약도 이보다 오래 걸려 있지 않는다. */
const RESERVED_LOOKBACK_DAYS = 90;

/** 메리츠 앱의 "해외 예약"에 걸어 둔 것 가운데 아직 나가지 않은 것. 나가고 나면 당일 주문 목록에 오른다. */
export async function listReservedOrders(): Promise<ReservedOrder[]> {
    const kstNow = Date.now() + 9 * 3_600_000;
    const rows = await meritzList<ReservedRowRaw>('/trading/v1/overseas/reserved-orders', {
        iqry_sta_date: ymd(kstNow - RESERVED_LOOKBACK_DAYS * DAY_MS),
        iqry_fin_date: ymd(kstNow + DAY_MS),
        iqry_cls_code: '2', // 예약일
        iqry_idnt_clcd: '2', // 예약 상태인 건만
        seln_byov_clcd: '0',
    });
    const day = (text = '') => text.replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3');
    return rows
        .filter(
            (r) =>
                (r.ovrs_stck_mrkt_tr_cls_code ?? US_MARKET) === US_MARKET &&
                r.ovrs_stck_symb_iscd &&
                parseDecimal(r.odqt, 0) > 0,
        )
        .map((r) => ({
            id: `${r.rsev_acpt_date}-${r.rsev_acpt_srno}`,
            symbol: r.ovrs_stck_symb_iscd!.toUpperCase(),
            side: r.seln_byov_clcd === '1' ? 'SELL' : 'BUY',
            type: reservedType(r.rsev_aspr_tpcd).type,
            quantity: parseDecimal(r.odqt, 0),
            filledQuantity: parseDecimal(r.acml_cntg_qty, 0),
            limitPrice: reservedType(r.rsev_aspr_tpcd).priced
                ? positiveOrNull(r.ovrs_stck_oder_prc)
                : null,
            from: day(r.oder_sta_date),
            to: day(r.oder_fin_date),
            at: RESERVED_AT[r.oder_rsev_hour_clcd ?? ''] ?? null,
        }));
}
