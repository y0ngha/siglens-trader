/**
 * 메리츠증권 Open API의 인메모리 가짜 서버(MSW). 스펙(2026-12-22)의 응답 모양을 따른다:
 * 오류는 HTTP 500 + `rsp_cd`, 목록은 30건 단위 연속조회(`tr_cont` / `tr_cont_key`), 당일 목록과
 * 기간 내역은 수량·체결 필드 이름이 다르다.
 *
 * 스펙이 말하지 않는 것은 실계좌의 응답을 따른다(2026-12-24). 취소하면 따로 취소 행이 생기고, **확정된 수량(`cncl_cnfr_qty`)은 그 행에만
 * 적힌다.** 원주문의 행에서는 그 칸이 0으로 남고 미체결 수량(`ncnt_qty`)만 0이 된다.
 */
import { http, HttpResponse } from 'msw';

export const BASE = 'https://meritz.test';
const PAGE = 30;
const VENDOR = { OQ: '0537', NY: '0321', AX: '0066' } as const;
type Exchange = keyof typeof VENDOR;

export interface FakeOrder {
    date: string;
    no: number;
    symbol: string;
    exch: Exchange;
    side: '1' | '2'; // 1 매도 · 2 매수
    qty: number;
    fills: Array<{ qty: number; price: number }>;
    stat: '0' | '1' | '2' | '3' | '4';
    /** 취소가 확정된 수량. 취소 주문(또는 자동취소)으로 거둔 것이다. */
    cancelQty: number;
    /** 취소 행의 번호. 번호만 있고 `cancelQty`가 0이면 접수만 된 취소다. */
    cancelNo?: number;
    /** 취소 행의 시각. 없으면 낸 시각이다. */
    cancelTime?: string;
    /** 지정가. 없으면 시장가. */
    limit?: number;
    /** 정정으로 생긴 주문이면 바로 앞 주문의 번호. */
    amendOf?: number;
    /** 정정이 확정된 수량(이 주문이 다른 주문으로 대체됐다). */
    amendedQty?: number;
    time: string;
    /** 체결 시각. 없으면 낸 시각에 체결된 것이다. 기간 내역에만 실린다. */
    filledAt?: string;
    /** 거부사유. 상태가 "0"인데 `DFD`(Done For Day)면 체결되지 않고 그날이 끝난 것이다(실계좌, 2026-01-20). */
    reason?: string;
    /** 시장 구분. 없으면 미국("01")이다. */
    market?: string;
    /** 메리츠 앱에서만 내는 방식(호가유형코드, "5" LOC 등)과 그 주문구분코드. 없으면 지정가나 시장가다. */
    aspr?: string;
    cls?: string;
    /** 주문조건코드. 메리츠 앱에서 데이장에 낸 주문은 "8"이다. */
    cond?: string;
}

export interface FakeHolding {
    symbol: string;
    exch: Exchange;
    qty: string;
    sellable?: string;
    /** 평단. */
    avg?: string;
    kind?: '1' | '2' | '3';
    market?: string;
}

export const state = {
    token: '',
    tokensIssued: 0,
    today: '20261222',
    /** 접수 · 취소 행에 찍히는 시각(KST). */
    time: '2026-12-22 15:00:10',
    /** 켜면 체결과 걸린 주문이 잔고에 반영된다: `holdings`는 처음 가진 것이 된다. */
    books: false,
    nextNo: 100,
    listings: {} as Record<string, Exchange>,
    orders: [] as FakeOrder[],
    holdings: [] as FakeHolding[],
    cash: [] as Array<Record<string, string>>,
    marketCode: '004',
    marketHours: ['2330', '0600'] as [string, string],
    /** 호가 조회 응답의 data. 없는 칸은 실제처럼 0. */
    book: {} as Record<string, string | number>,
    /** 정규장, 데이장(주간거래), 애프터장 현재가 응답의 data. 없는 칸은 실제처럼 채운다. */
    price: {} as Record<string, string | number>,
    daytime: {} as Record<string, string | number>,
    after: {} as Record<string, string | number>,
    /** 1분마다 모은 체결, 최근 것부터: `[KST 날짜, 그 1분의 끝(KST), 가격]`. */
    minutes: [] as Array<[string, string, string]>,
    /** 일봉, 최근 것부터: `[거래일, 시가, 고가, 저가, 종가, 거래량]`. */
    days: [] as Array<[string, string, string, string, string, number]>,
    /** 메리츠 앱의 "해외 예약"에 걸려 있는 예약주문의 행. */
    reserved: [] as Array<Record<string, unknown>>,
    /** 죽은 토큰에 대한 응답. 스펙에 없어 두 형태를 다 둔다: HTTP 401, 또는 500 + 게이트웨이 코드. */
    tokenErrorStatus: 401,
    /** 주문 접수 직후의 체결 동작. 기본은 100.5에 전량 체결. */
    onOrder: (o: FakeOrder) => {
        o.fills.push({ qty: o.qty, price: 100.5 });
    },
    /** 정정으로 새 주문이 생긴 직후. 기본은 대기. */
    onAmend: (_o: FakeOrder) => {},
    /** 경로별 호출 기록 — 재시도 횟수·요청 본문 검증용. */
    calls: [] as Array<{
        method: string;
        path: string;
        query: string;
        body?: unknown;
        mac: string;
    }>,
};

export function resetState(): void {
    Object.assign(state, {
        token: '',
        tokensIssued: 0,
        today: '20261222',
        time: '2026-12-22 15:00:10',
        books: false,
        nextNo: 100,
        listings: { AAPL: 'OQ', IBM: 'NY', SPY: 'AX' },
        orders: [],
        holdings: [],
        cash: [
            { crcd: 'USD', oder_crnc_oder_able_camt: '13233.1900', stnd_deps_camt: '13233.1900' },
        ],
        marketCode: '004',
        marketHours: ['2330', '0600'],
        book: {},
        price: {},
        daytime: {},
        after: {},
        minutes: [],
        days: [],
        reserved: [],
        tokenErrorStatus: 401,
        onOrder: (o: FakeOrder) => {
            o.fills.push({ qty: o.qty, price: 100.5 });
        },
        onAmend: () => {},
        calls: [],
    });
}

export const callsTo = (path: string) => state.calls.filter((c) => c.path === path);

const err = (rsp_cd: string, rsp_msg: string, status = 500) =>
    HttpResponse.json({ rsp_cd, rsp_msg }, { status });

const filled = (o: FakeOrder) => o.fills.reduce((s, f) => s + f.qty, 0);
const amount = (o: FakeOrder) => o.fills.reduce((s, f) => s + f.qty * f.price, 0);
const lastPrice = (o: FakeOrder) => o.fills.at(-1)?.price ?? 0;
/** 취소 행이 있는가. 자동취소("3")는 취소 주문 없이 거둔 것이라 행이 없다. */
const hasCancelRow = (o: FakeOrder) => o.cancelNo != null || (o.cancelQty > 0 && o.stat !== '3');
const cancelRowNo = (o: FakeOrder) => o.cancelNo ?? 900_000 + o.no;

function todayRows(): unknown[] {
    return state.orders
        .filter((o) => o.date === state.today)
        .flatMap((o) => {
            const base = {
                oder_date: o.date,
                oder_no: o.no,
                orgl_oder_no: o.amendOf ?? 0,
                ovrs_stck_mrkt_tr_cls_code: o.market ?? '01',
                iscd: `${o.symbol}.${o.exch}`,
                ovrs_stck_symb_iscd: o.symbol,
                ovrs_exch_vndr_idno: VENDOR[o.exch],
                seln_byov_clcd: o.side,
                aspr_type_code: o.aspr ?? (o.limit == null ? '1' : '2'),
                oder_cond_cls_code: o.cond ?? '0',
                ovrs_stck_oder_prc: (o.limit ?? 0).toFixed(8),
                odqt: o.qty,
                cncl_odqt: 0,
                cncl_cnfr_qty: 0,
                // 어느 행에 채워지는지 스펙이 말하지 않는다. 두 행 모두에 채워 구현이 이 값에 기대지 않는지 본다.
                rctf_cnfr_qty: o.amendOf ? o.qty : (o.amendedQty ?? 0),
                cntg_qty: filled(o),
                cntg_crnc_prc: lastPrice(o).toFixed(8),
                cntg_camt: amount(o).toFixed(4),
                ncnt_qty: remainingOf(o),
                oder_rctf_cncl_cls_code: o.amendOf ? '1' : '0',
                oder_exec_ymdh: o.time,
                ovrs_stck_oder_stat_cls_code: o.stat,
                ovrs_stck_rfus_reas: o.reason ?? '',
            };
            return hasCancelRow(o)
                ? [
                      base,
                      {
                          ...base,
                          oder_no: cancelRowNo(o),
                          orgl_oder_no: o.no,
                          odqt: o.cancelQty || o.qty - filled(o),
                          cncl_odqt: o.cancelQty || o.qty - filled(o),
                          cncl_cnfr_qty: o.cancelQty,
                          ncnt_qty: 0,
                          cntg_qty: 0,
                          oder_rctf_cncl_cls_code: '2',
                          oder_exec_ymdh: o.cancelTime ?? o.time,
                          ovrs_stck_oder_stat_cls_code: '0',
                      },
                  ]
                : [base];
        });
}

function historyRows(from: string, to: string): unknown[] {
    return state.orders
        .filter((o) => o.date >= from && o.date <= to)
        .flatMap((o) => {
            const base = {
                oder_date: o.date,
                oder_no: o.no,
                orgl_oder_no: o.amendOf ?? 0,
                iscd: `${o.symbol}.${o.exch}`,
                aspr_type_code: o.limit == null ? '1' : '2',
                ovrs_stck_oder_prc: (o.limit ?? 0).toFixed(8),
                seln_byov_clcd: o.side,
                oder_dqty: o.qty.toFixed(10),
                cntg_dqty: filled(o).toFixed(10),
                cntg_crnc_prc: lastPrice(o).toFixed(8),
                cntg_camt: amount(o).toFixed(4),
                ncnt_odqt: remainingOf(o).toFixed(10),
                oder_rctf_cncl_cls_code: o.amendOf ? '1' : '0',
                rctf_cncl_cls_name: o.amendOf ? '정정' : '',
                oder_exec_ymdh: o.time,
                cntg_ymdh: filled(o) > 0 ? (o.filledAt ?? o.time) : '',
                ovrs_stck_oder_stat_cls_code: o.stat,
                ovrs_stck_rfus_reas: o.reason ?? '',
            };
            return hasCancelRow(o)
                ? [
                      base,
                      {
                          ...base,
                          oder_no: cancelRowNo(o),
                          orgl_oder_no: o.no,
                          oder_dqty: (o.cancelQty || o.qty - filled(o)).toFixed(10),
                          cntg_dqty: '0.0000000000',
                          ncnt_odqt: '0.0000000000',
                          oder_rctf_cncl_cls_code: '2',
                          oder_exec_ymdh: o.cancelTime ?? o.time,
                          rctf_cncl_cls_name: '취소',
                          ovrs_stck_oder_stat_cls_code: '0',
                      },
                  ]
                : [base];
        });
}

/** 30건씩 자른다. 연속조회 키는 실제처럼 오른쪽에 공백이 붙는다. */
function page(rows: unknown[], url: URL) {
    const key = url.searchParams.get('tr_cont_key');
    const start = url.searchParams.get('tr_cont') === '1' && key ? Number(key.trim()) : 0;
    const slice = rows.slice(start, start + PAGE);
    const more = start + PAGE < rows.length;
    if (rows.length === 0) return HttpResponse.json({ data: [], rsp_cd: '5820', rsp_msg: '없음' });
    return HttpResponse.json({
        data: slice,
        rsp_cd: more ? '5762' : '5766',
        rsp_msg: '조회가 완료되었습니다.',
        tr_cont: more ? '1' : '0',
        ...(more ? { tr_cont_key: `${start + PAGE}      ` } : {}),
    });
}

type Resolver = (ctx: { url: URL; body: Record<string, unknown> }) => Response | Promise<Response>;

/** 인증·MAC 검사와 호출 기록을 모든 업무 API 앞에 둔다. */
function api(method: 'get' | 'post', path: string, resolve: Resolver) {
    return http[method](`${BASE}${path}`, async ({ request }) => {
        const url = new URL(request.url);
        const body = method === 'post' ? ((await request.json()) as Record<string, unknown>) : {};
        const mac = request.headers.get('mac_address') ?? '';
        state.calls.push({
            method: method.toUpperCase(),
            path,
            query: url.search,
            body: method === 'post' ? body : undefined,
            mac,
        });
        if (request.headers.get('authorization') !== `Bearer ${state.token}`) {
            return HttpResponse.json(
                { rsp_cd: 'EGW00121', rsp_msg: 'invalid token' },
                { status: state.tokenErrorStatus },
            );
        }
        if (mac.length !== 12) return err('EGW00999', 'mac_address required');
        return resolve({ url, body });
    });
}

/** 지정가: 소수 넷째 자리까지의 양수 문자열. 아니면 null(IGW50002). */
function limitPrice(body: Record<string, unknown>): number | null {
    const text = String(body.ovrs_stck_oder_prc);
    return /^\d+(\.\d{1,4})?$/.test(text) && Number(text) > 0 ? Number(text) : null;
}

/** 아직 걸려 있는 수량. 거부된 주문(상태 1 · 2)과 그날이 끝난 주문(`DFD`)은 아무것도 묶지 않는다. */
export const remainingOf = (o: FakeOrder) =>
    ['1', '2'].includes(o.stat) || o.reason === 'DFD'
        ? 0
        : o.qty - filled(o) - o.cancelQty - (o.amendedQty ?? 0);

/** 지금 가격이 `price`가 됐다. 걸려 있는 지정가 가운데 닿은 것이 그 지정가에 체결된다. */
export function trade(symbol: string, price: number): void {
    for (const o of state.orders) {
        if (o.symbol !== symbol || o.limit == null || o.date !== state.today) continue;
        const remaining = remainingOf(o);
        if (remaining > 0 && (o.side === '1' ? price >= o.limit : price <= o.limit)) {
            o.fills.push({ qty: remaining, price: o.limit });
            o.filledAt = state.time;
        }
    }
}

/** `books`를 켰을 때의 잔고: 체결을 더하고 빼며, 오늘 걸린 매도는 매도 가능 수량에서 뺀다. */
function bookedHoldings(): FakeHolding[] {
    const symbols = new Set([...state.holdings, ...state.orders].map((x) => x.symbol));
    return [...symbols].flatMap((symbol) => {
        const base = state.holdings.find((h) => h.symbol === symbol);
        const orders = state.orders.filter((o) => o.symbol === symbol);
        const sum = (side: '1' | '2', of: (o: FakeOrder) => number) =>
            orders.filter((o) => o.side === side).reduce((n, o) => n + of(o), 0);
        const qty = Number(base?.qty ?? 0) + sum('2', filled) - sum('1', filled);
        const tied = sum('1', (o) => (o.date === state.today ? remainingOf(o) : 0));
        return qty > 0
            ? [
                  {
                      ...base,
                      symbol,
                      exch: base?.exch ?? state.listings[symbol]!,
                      qty: String(qty),
                      sellable: String(qty - tied),
                  },
              ]
            : [];
    });
}

function placeOrder(side: '1' | '2'): Resolver {
    return ({ body }) => {
        const symbol = String(body.ovrs_stck_symb_iscd);
        const exch = state.listings[symbol];
        if (!exch || VENDOR[exch] !== body.ovrs_exch_vndr_idno) return err('3001', '종목 오류');
        const limit = body.oder_cls_code === '01' ? limitPrice(body) : undefined;
        if (
            limit === null ||
            (limit === undefined &&
                (body.oder_cls_code !== '05' || body.ovrs_stck_oder_prc !== '0'))
        ) {
            return err('IGW50002', '주문 구분, 가격 오류');
        }
        if (!Number.isInteger(body.odqt) || (body.odqt as number) <= 0) {
            return err('IGW50002', '수량 오류');
        }
        const order: FakeOrder = {
            date: state.today,
            no: state.nextNo++,
            symbol,
            exch,
            side,
            qty: body.odqt as number,
            fills: [],
            stat: '0',
            cancelQty: 0,
            time: state.time,
            limit,
            cond: String(body.oder_cond_cls_code),
        };
        state.onOrder(order);
        state.orders.push(order);
        return HttpResponse.json({
            data: { oder_no: order.no, warn_cls_code: '0', warn_msg: '' },
            rsp_cd: '0001',
            rsp_msg: '주문이 완료되었습니다.',
            tr_cont: '0',
        });
    };
}

export const handlers = [
    http.post(`${BASE}/oauth2/token`, async ({ request }) => {
        const form = new URLSearchParams(await request.text());
        if (
            form.get('grant_type') !== 'client_credentials' ||
            form.get('client_id') !== 'app-key' ||
            form.get('client_secret') !== 'secret-key' ||
            form.get('scope') !== 'login'
        ) {
            return HttpResponse.json({ error: 'invalid_client' }, { status: 401 });
        }
        state.token = `tok-${++state.tokensIssued}`;
        // 스펙의 expires_in 타입은 String이다
        return HttpResponse.json({
            access_token: state.token,
            token_type: 'Bearer',
            scope: 'login',
            expires_in: '604800',
        });
    }),

    api('get', '/market/v1/overseas/prices', ({ url }) => {
        const iscd = url.searchParams.get('iscd') ?? '';
        const hit =
            url.searchParams.get('mrkt_div_code') === 'OV' &&
            state.listings[iscd] === url.searchParams.get('mrkt_cls_code');
        // 틀린 거래소는 오류 없이 빈 종목코드·가격 0이 내려온다
        return HttpResponse.json({
            data: hit
                ? { iscd, prpr: '326.5700', kor_isnm: '애플', ...state.price }
                : { iscd: '', prpr: '0.0000' },
            rsp_cd: '0000',
            rsp_msg: '정상 처리',
        });
    }),

    api('post', '/trading/v1/overseas/orders/buy', placeOrder('2')),
    api('post', '/trading/v1/overseas/orders/sell', placeOrder('1')),

    api('post', '/trading/v1/overseas/orders/cancel', ({ body }) => {
        const o = state.orders.find((x) => x.date === body.oder_date && x.no === body.orgl_oder_no);
        if (!o) return err('3174', '원주문 없음');
        const remaining = remainingOf(o);
        if (remaining <= 0 || body.odqt !== remaining) return err('3175', '취소 가능 수량 없음');
        // "원주문의 주문 구분 코드를 그대로 넣습니다"
        const cls = o.cls ?? (o.limit == null ? '05' : '01');
        if (body.oder_cls_code !== cls) return err('3176', '구분 오류');
        o.cancelQty += remaining;
        o.cancelNo = state.nextNo++;
        o.cancelTime = state.time;
        return HttpResponse.json({
            data: { oder_no: o.cancelNo, warn_cls_code: '0', warn_msg: '' },
            rsp_cd: '0001',
            rsp_msg: '주문이 완료되었습니다.',
        });
    }),

    api('post', '/trading/v1/overseas/orders/modify', ({ body }) => {
        const o = state.orders.find((x) => x.date === body.oder_date && x.no === body.orgl_oder_no);
        if (!o) return err('3174', '원주문 없음');
        const limit = body.oder_cls_code === '01' ? limitPrice(body) : null;
        if (limit === null) return err('IGW50002', '주문 구분, 가격 오류');
        if (body.oder_cond_cls_code !== (o.cond ?? '0')) return err('3178', '주문 조건 오류');
        const remaining = remainingOf(o);
        if (remaining <= 0 || body.odqt !== remaining) return err('3177', '정정 가능 수량 없음');
        o.amendedQty = remaining;
        const next: FakeOrder = {
            ...o,
            date: state.today,
            no: state.nextNo++,
            qty: remaining,
            fills: [],
            // 앞 주문의 일부 취소를 물려받지 않는다.
            cancelQty: 0,
            cancelNo: undefined,
            cancelTime: undefined,
            amendedQty: 0,
            amendOf: o.no,
            limit,
        };
        state.onAmend(next);
        state.orders.push(next);
        return HttpResponse.json({
            data: { oder_no: next.no, warn_cls_code: '0', warn_msg: '' },
            rsp_cd: '0001',
            rsp_msg: '주문이 완료되었습니다.',
        });
    }),

    ...(['daytime', 'after'] as const).map((session) =>
        api('get', `/market/v1/overseas/prices/${session}`, ({ url }) => {
            const iscd = url.searchParams.get('iscd') ?? '';
            const hit =
                url.searchParams.get('mrkt_div_code') === 'OV' &&
                url.searchParams.get('dely_rltm_cls_code') === '0' &&
                state.listings[iscd] === url.searchParams.get('mrkt_cls_code');
            if (!hit) return err('IGW50002', '종목 오류');
            const zero: Record<string, string | number> =
                session === 'daytime'
                    ? { dytm_prpr: '0.0000', dytm_acml_vol: 0, dytm_mkt_yn: '1' }
                    : { mkt_aft_prpr: '0.0000', acml_vol: 0 };
            return HttpResponse.json({
                data: { iscd, ...zero, ...state[session] },
                rsp_cd: '0000',
                rsp_msg: '정상 처리 되었습니다.',
            });
        }),
    ),

    api('get', '/market/v1/overseas/trades/minutes', () =>
        HttpResponse.json({
            data: state.minutes.map(([korea_date, korea_hour, prpr]) => ({
                korea_date,
                korea_hour,
                prpr,
            })),
            rsp_cd: '0000',
            rsp_msg: '정상 처리',
            tr_cont: '0',
        }),
    ),
    api('get', '/market/v1/overseas/candles/days', ({ url }) => {
        // 빠뜨리면 오류가 온다(실계좌에서 확인, 2026-12-25).
        if (url.searchParams.get('mod_stpr_cls_code') !== '0') return err('9999', '전문바디 오류');
        return HttpResponse.json({
            data: state.days.map(([date, oprc, hprc, lprc, prpr, acml_vol]) => ({
                date,
                oprc,
                hprc,
                lprc,
                prpr,
                acml_vol,
            })),
            rsp_cd: '0000',
            rsp_msg: '정상 처리',
            tr_cont: '0',
        });
    }),

    api('get', '/market/v1/overseas/orderbook', ({ url }) => {
        const iscd = url.searchParams.get('iscd') ?? '';
        const hit =
            url.searchParams.get('mrkt_div_code') === 'OV' &&
            url.searchParams.get('dely_rltm_cls_code') === '0' &&
            state.listings[iscd] === url.searchParams.get('mrkt_cls_code');
        if (!hit) return err('IGW50002', '종목 오류');
        const zero = Object.fromEntries(
            ['askp', 'bidp'].flatMap((side) =>
                Array.from({ length: 10 }, (_, i) => i + 1).flatMap((n) => [
                    [`${side}${n}`, '0.0000'],
                    [`${side}_rsqn${n}`, 0],
                ]),
            ),
        );
        return HttpResponse.json({
            data: { ...zero, ...state.book },
            rsp_cd: '0000',
            rsp_msg: '정상 처리 되었습니다.',
        });
    }),

    api('get', '/trading/v1/overseas/orders/today', ({ url }) => page(todayRows(), url)),

    api('get', '/trading/v1/overseas/orders/history', ({ url }) => {
        const from = url.searchParams.get('oder_sta_date') ?? '';
        const to = url.searchParams.get('oder_fin_date') ?? '';
        if (!url.searchParams.get('cntg_cls_code')) return err('IGW50002', 'cntg_cls_code 필수');
        if (from > to) return err('3174', '조회 기간 오류');
        return page(historyRows(from, to), url);
    }),

    api('get', '/trading/v1/overseas/reserved-orders', ({ url }) => {
        const query = Object.fromEntries(url.searchParams);
        if (!query.iqry_sta_date || !query.iqry_fin_date || !query.seln_byov_clcd) {
            return err('IGW50002', '조회 기간과 매도매수구분은 필수');
        }
        return page(state.reserved, url);
    }),

    api('get', '/accounts/v1/me/overseas/holdings', ({ url }) =>
        page(
            (state.books ? bookedHoldings() : state.holdings).map((h) => ({
                rmnd_clcd: h.kind ?? '1',
                ovrs_stck_mrkt_tr_cls_code: h.market ?? '01',
                crcd: 'USD',
                iscd: `${h.symbol}.${h.exch}`,
                rmnd_dqty: h.qty,
                ...(h.sellable === undefined ? {} : { seln_able_dqty: h.sellable }),
                avrg_unpr: h.avg ?? '247.108400',
                vltn_prls_camt: '674.6500',
                psnt_prc: '309.600000',
                ovrs_stck_symb_iscd: h.symbol,
                ovrs_exch_vndr_idno: VENDOR[h.exch],
            })),
            url,
        ),
    ),

    api('get', '/trading/v1/overseas/orders/estimate', () =>
        HttpResponse.json({
            data: state.cash,
            rsp_cd: state.cash.length ? '5766' : '5820',
            rsp_msg: '조회가 완료되었습니다.',
            tr_cont: '0',
        }),
    ),

    api('get', '/reference/v1/overseas/market-hours', ({ url }) =>
        HttpResponse.json({
            data: {
                ovrs_stck_mrkt_tr_cls_code: url.searchParams.get('ovrs_stck_mrkt_tr_cls_code'),
                ovrs_mkop_cls_code: state.marketCode,
                mrkt_begn_time: state.marketHours[0],
                mrkt_fin_time: state.marketHours[1],
            },
            rsp_cd: '5766',
            rsp_msg: '조회가 완료되었습니다.',
            tr_cont: '0',
        }),
    ),
];
