// @vitest-environment node
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import { BASE, callsTo, handlers, resetState, state, type FakeOrder } from './mock-server';

// 재시도·폴링 대기는 건너뛴다. Redis는 테스트가 갈아 끼운다(기본: 미설정).
const util = vi.hoisted(() => ({
    redis: null as null | {
        get: (k: string) => Promise<unknown>;
        set: (...a: unknown[]) => Promise<unknown>;
    },
    delay: vi.fn(async (_ms: number) => {}),
}));
vi.mock('../../_util', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../_util')>()),
    delay: util.delay,
    getTradingRedis: () => util.redis,
}));

const server = setupServer(...handlers);
beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));
afterAll(() => server.close());
afterEach(() => {
    server.resetHandlers();
    vi.useRealTimers();
});

beforeEach(() => {
    vi.resetModules(); // 토큰·거래소 캐시는 모듈 상태다
    resetState();
    util.redis = null;
    util.delay.mockClear();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    // 2026-12-22 15:00 KST — 가짜 서버의 "당일"(20261222)과 같은 날
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-22T06:00:00Z'));
    process.env.MERITZ_BASE_URL = `${BASE}/`;
    process.env.MERITZ_APP_KEY = 'app-key';
    process.env.MERITZ_SECRET_KEY = 'secret-key';
    process.env.MERITZ_MAC_ADDRESS = 'AA:BB:CC:DD:EE:FF';
});

const client = () => import('../client');
const account = () => import('../account');
const orders = () => import('../orders');

const TODAY = '/trading/v1/overseas/orders/today';
const HISTORY = '/trading/v1/overseas/orders/history';
const BUY = '/trading/v1/overseas/orders/buy';
const SELL = '/trading/v1/overseas/orders/sell';
const CANCEL = '/trading/v1/overseas/orders/cancel';
const MODIFY = '/trading/v1/overseas/orders/modify';
const BOOK = '/market/v1/overseas/orderbook';
const PRICES = '/market/v1/overseas/prices';
const HOLDINGS = '/accounts/v1/me/overseas/holdings';
const ESTIMATE = '/trading/v1/overseas/orders/estimate';
const HOURS = '/reference/v1/overseas/market-hours';

function seedOrder(over: Partial<FakeOrder> = {}): FakeOrder {
    const o: FakeOrder = {
        date: state.today,
        no: state.nextNo++,
        symbol: 'AAPL',
        exch: 'OQ',
        side: '2',
        qty: 3,
        fills: [],
        stat: '0',
        cancelQty: 0,
        time: '2026-12-22 15:00:10',
        ...over,
    };
    state.orders.push(o);
    return o;
}

describe('meritz client', () => {
    it('토큰을 발급받아 authorization, mac_address(구분자 제거) 헤더로 보낸다', async () => {
        const { meritzFetch } = await client();
        const env = await meritzFetch('GET', HOURS, {
            query: { ovrs_stck_mrkt_tr_cls_code: '01' },
        });
        expect(env.rsp_cd).toBe('5766');
        expect(state.tokensIssued).toBe(1);
        expect(callsTo(HOURS)[0]!.mac).toBe('AABBCCDDEEFF');
    });

    it('토큰은 한 번만 발급한다 (문자열 expires_in 수용)', async () => {
        const { meritzFetch } = await client();
        await meritzFetch('GET', HOURS);
        await meritzFetch('GET', HOURS);
        expect(state.tokensIssued).toBe(1);
    });

    it('worst: MERITZ_BASE_URL 없음 → throw (추측한 주소로 보내지 않는다)', async () => {
        delete process.env.MERITZ_BASE_URL;
        const { meritzFetch } = await client();
        await expect(meritzFetch('GET', HOURS)).rejects.toThrow('MERITZ_BASE_URL is required');
    });

    it.each(['', 'AABBCC', 'not-a-mac'])('worst: MAC 주소 "%s" → throw', async (mac) => {
        process.env.MERITZ_MAC_ADDRESS = mac;
        const { meritzFetch } = await client();
        await expect(meritzFetch('GET', HOURS)).rejects.toThrow('MERITZ_MAC_ADDRESS');
    });

    it('worst: 앱 키 없음 → 토큰 발급에서 throw', async () => {
        delete process.env.MERITZ_APP_KEY;
        const { meritzFetch } = await client();
        await expect(meritzFetch('GET', HOURS)).rejects.toThrow(/MERITZ_APP_KEY/);
    });

    it('worst: 잘못된 시크릿 → 토큰 발급 실패 (본문 원문 비노출)', async () => {
        process.env.MERITZ_SECRET_KEY = 'wrong';
        const { meritzFetch } = await client();
        await expect(meritzFetch('GET', HOURS)).rejects.toThrow(
            'Meritz OAuth2 token issue failed: 401 invalid_client',
        );
    });

    it('worst: HTTP 500 + rsp_cd는 업무 오류: MeritzApiError로 던지고 GET도 재시도하지 않는다', async () => {
        server.use(
            http.get(`${BASE}${HOURS}`, () =>
                HttpResponse.json(
                    { rsp_cd: '0000', rsp_msg: '범위 밖', rsp_sub_msg: '코드 확인' },
                    { status: 500 },
                ),
            ),
        );
        const { meritzFetch, MeritzApiError } = await client();
        const err = await meritzFetch('GET', HOURS).catch((e) => e);
        expect(err).toBeInstanceOf(MeritzApiError);
        expect(err).toMatchObject({ code: '0000', status: 500, message: '범위 밖: 코드 확인' });
        expect(util.delay).not.toHaveBeenCalled();
    });

    it('worst: rsp_cd 없는 5xx(인프라 장애): GET은 백오프 재시도 후 성공', async () => {
        let n = 0;
        server.use(
            http.get(`${BASE}${HOURS}`, () =>
                n++ < 2
                    ? new HttpResponse('Bad Gateway', { status: 502 })
                    : HttpResponse.json({ data: { ovrs_mkop_cls_code: '004' }, rsp_cd: '5766' }),
            ),
        );
        const { meritzFetch } = await client();
        const env = await meritzFetch<{ ovrs_mkop_cls_code: string }>('GET', HOURS);
        expect(env.data?.ovrs_mkop_cls_code).toBe('004');
        expect(util.delay.mock.calls.map((c) => c[0])).toEqual([1000, 2000]);
    });

    it('worst: GET 인프라 장애가 계속되면 http-{status}로 throw', async () => {
        server.use(http.get(`${BASE}${HOURS}`, () => new HttpResponse('down', { status: 503 })));
        const { meritzFetch } = await client();
        await expect(meritzFetch('GET', HOURS)).rejects.toMatchObject({
            code: 'http-503',
            status: 503,
        });
        expect(util.delay).toHaveBeenCalledTimes(2);
    });

    it('worst: POST 인프라 장애는 재시도하지 않는다. 멱등 키가 없어 중복 주문이 된다', async () => {
        let n = 0;
        server.use(
            http.post(`${BASE}${BUY}`, () => {
                n++;
                return new HttpResponse('Bad Gateway', { status: 502 });
            }),
        );
        const { meritzFetch } = await client();
        await expect(meritzFetch('POST', BUY, { body: {} })).rejects.toMatchObject({
            code: 'http-502',
        });
        expect(n).toBe(1);
    });

    it('호출 한도(EGW00200)는 POST도 재시도한다. 게이트웨이가 처리하지 않은 요청이다', async () => {
        let n = 0;
        server.use(
            http.post(`${BASE}${BUY}`, () =>
                n++ === 0
                    ? HttpResponse.json(
                          { rsp_cd: 'EGW00200', rsp_msg: '초당 한도' },
                          { status: 500 },
                      )
                    : HttpResponse.json({ data: { oder_no: 1 }, rsp_cd: '0001' }),
            ),
        );
        const { meritzFetch } = await client();
        const env = await meritzFetch<{ oder_no: number }>('POST', BUY, { body: {} });
        expect(env.data?.oder_no).toBe(1);
        expect(util.delay).toHaveBeenCalledWith(1000);
    });

    it('worst: 호출 한도가 풀리지 않으면 EGW00200으로 throw', async () => {
        server.use(
            http.get(`${BASE}${HOURS}`, () =>
                HttpResponse.json({ rsp_cd: 'EGW00200' }, { status: 429 }),
            ),
        );
        const { meritzFetch } = await client();
        await expect(meritzFetch('GET', HOURS)).rejects.toMatchObject({ code: 'EGW00200' });
        expect(util.delay).toHaveBeenCalledTimes(2);
    });

    it('worst: 401이면 토큰을 강제 재발급하고 1회 재시도한다', async () => {
        const { meritzFetch } = await client();
        await meritzFetch('GET', HOURS);
        state.token = 'revoked-elsewhere'; // 서버 쪽에서 토큰이 무효화됨
        const env = await meritzFetch('GET', HOURS);
        expect(env.rsp_cd).toBe('5766');
        expect(state.tokensIssued).toBe(2);
    });

    it('worst: 재발급 뒤에도 401이면 throw (무한 재발급 금지)', async () => {
        server.use(
            http.get(`${BASE}${HOURS}`, () =>
                HttpResponse.json(
                    { rsp_cd: 'EGW00121', rsp_msg: 'invalid token' },
                    { status: 401 },
                ),
            ),
        );
        const { meritzFetch } = await client();
        await expect(meritzFetch('GET', HOURS)).rejects.toMatchObject({ status: 401 });
        expect(state.tokensIssued).toBe(2);
    });

    it('worst: 죽은 토큰이 500 + 게이트웨이 코드로 와도 GET에서 재발급해 복구한다', async () => {
        state.tokenErrorStatus = 500;
        const { meritzFetch } = await client();
        await meritzFetch('GET', HOURS);
        state.token = 'revoked-elsewhere';
        expect((await meritzFetch('GET', HOURS)).rsp_cd).toBe('5766');
        expect(state.tokensIssued).toBe(2);
    });

    it('worst: 게이트웨이 코드로 인한 재발급은 10분에 한 번: 토큰과 무관한 오류가 재발급 폭주가 되지 않는다', async () => {
        server.use(
            http.get(`${BASE}${HOURS}`, () =>
                HttpResponse.json({ rsp_cd: 'EGW00999', rsp_msg: 'mac' }, { status: 500 }),
            ),
        );
        const { meritzFetch } = await client();
        await expect(meritzFetch('GET', HOURS)).rejects.toMatchObject({ code: 'EGW00999' });
        await expect(meritzFetch('GET', HOURS)).rejects.toMatchObject({ code: 'EGW00999' });
        expect(state.tokensIssued).toBe(2); // 최초 발급 + 재발급 1회
        vi.setSystemTime(Date.now() + 11 * 60_000);
        await expect(meritzFetch('GET', HOURS)).rejects.toMatchObject({ code: 'EGW00999' });
        expect(state.tokensIssued).toBe(3);
    });

    it('worst: POST는 게이트웨이 코드에 재발급, 재전송하지 않는다 (주문이 넘어간 뒤일 수 있다)', async () => {
        let n = 0;
        server.use(
            http.post(`${BASE}${BUY}`, () => {
                n++;
                return HttpResponse.json(
                    { rsp_cd: 'EGW00500', rsp_msg: 'timeout' },
                    { status: 500 },
                );
            }),
        );
        const { meritzFetch } = await client();
        await expect(meritzFetch('POST', BUY, { body: {} })).rejects.toMatchObject({
            code: 'EGW00500',
        });
        expect(n).toBe(1);
        expect(state.tokensIssued).toBe(1);
    });

    it('"조회할 자료 없음"(5820)은 HTTP 500으로 와도 오류가 아니다', async () => {
        server.use(
            http.get(`${BASE}${HOLDINGS}`, () =>
                HttpResponse.json({ rsp_cd: '5820', rsp_msg: '자료 없음' }, { status: 500 }),
            ),
        );
        const { meritzList } = await client();
        await expect(meritzList(HOLDINGS)).resolves.toEqual([]);
    });

    it('연속조회: 키를 공백까지 그대로 %20으로 보내 끝까지 모은다', async () => {
        state.holdings = Array.from({ length: 65 }, (_, i) => ({
            symbol: `S${i}`,
            exch: 'OQ' as const,
            qty: '1.0000000000',
        }));
        const { meritzList } = await client();
        const rows = await meritzList(HOLDINGS);
        expect(rows).toHaveLength(65);
        const queries = callsTo(HOLDINGS).map((c) => c.query);
        expect(queries).toEqual([
            '',
            '?tr_cont=1&tr_cont_key=30%20%20%20%20%20%20',
            '?tr_cont=1&tr_cont_key=60%20%20%20%20%20%20',
        ]);
    });

    it('worst: 페이지가 끝나지 않으면 throw: 잘린 목록으로 답하지 않는다', async () => {
        server.use(
            http.get(`${BASE}${HOLDINGS}`, () =>
                HttpResponse.json({ data: [{}], rsp_cd: '5762', tr_cont: '1', tr_cont_key: 'k' }),
            ),
        );
        const { meritzList } = await client();
        await expect(meritzList(HOLDINGS)).rejects.toThrow('too many pages');
    });

    it('worst: 다음 페이지가 있다는데 키가 없으면 throw', async () => {
        server.use(
            http.get(`${BASE}${HOLDINGS}`, () =>
                HttpResponse.json({ data: [{}], rsp_cd: '5762', tr_cont: '1' }),
            ),
        );
        const { meritzList } = await client();
        await expect(meritzList(HOLDINGS)).rejects.toThrow('no tr_cont_key');
    });

    it('worst: 200인데 data가 배열이 아니면 throw (0건으로 읽지 않는다)', async () => {
        server.use(
            http.get(`${BASE}${HOLDINGS}`, () => HttpResponse.json({ rsp_cd: '5766', data: null })),
        );
        const { meritzList } = await client();
        await expect(meritzList(HOLDINGS)).rejects.toThrow('unexpected response (rsp_cd 5766)');
    });
});

describe('meritz account', () => {
    it('getHoldings: 일반 잔고만 정규화한다 (소수, 대출 제외, 미국 → US)', async () => {
        state.holdings = [
            { symbol: 'AAPL', exch: 'OQ', qty: '10.0000000000', sellable: '10.0000000000' },
            { symbol: 'AAPL', exch: 'OQ', qty: '0.5000000000', kind: '2' },
            { symbol: 'TSLA', exch: 'OQ', qty: '4.0000000000', kind: '3' },
            { symbol: '00700', exch: 'OQ', qty: '100.0000000000', market: '02' },
        ];
        const { getHoldings } = await account();
        expect(await getHoldings()).toEqual([
            {
                symbol: 'AAPL',
                quantity: 10,
                avgPrice: 247.1084,
                currentPrice: 309.6,
                pnl: 674.65,
                marketCountry: 'US',
                currency: 'USD',
            },
            expect.objectContaining({ symbol: '00700', quantity: 100, marketCountry: '02' }),
        ]);
    });

    it('getHoldings: 보유가 없으면 빈 배열', async () => {
        const { getHoldings } = await account();
        expect(await getHoldings()).toEqual([]);
    });

    it('worst: getHoldings 조회 실패는 throw (빈 보유로 읽지 않는다)', async () => {
        server.use(
            http.get(`${BASE}${HOLDINGS}`, () =>
                HttpResponse.json({ rsp_cd: '9999', rsp_msg: '계좌 오류' }, { status: 500 }),
            ),
        );
        const { getHoldings } = await account();
        await expect(getHoldings()).rejects.toMatchObject({ code: '9999' });
    });

    it.each([{ ovrs_stck_symb_iscd: 'AAPL' }, { rmnd_clcd: '1' }])(
        'worst: 구분, 종목을 못 읽는 잔고 행 %j → throw (보유 없음으로 읽지 않는다)',
        async (row) => {
            server.use(
                http.get(`${BASE}${HOLDINGS}`, () =>
                    HttpResponse.json({ data: [row], rsp_cd: '5766', tr_cont: '0' }),
                ),
            );
            const { getHoldings, getSellableQuantity, holdingExchange } = await account();
            await expect(getHoldings()).rejects.toThrow('unreadable row');
            // 호출부는 `.catch(() => null)`로 받는다 — 0(팔 주식 없음)이 되면 청산이 건너뛰어진다
            await expect(getSellableQuantity('AAPL')).rejects.toThrow('unreadable row');
            await expect(holdingExchange('AAPL')).rejects.toThrow('unreadable row');
        },
    );

    it('holdingExchange: 보유 종목의 주문용 거래소 코드, 없거나 이상하면 undefined', async () => {
        state.holdings = [{ symbol: 'IBM', exch: 'NY', qty: '1' }];
        const { holdingExchange } = await account();
        expect(await holdingExchange('ibm')).toBe('0321');
        expect(await holdingExchange('AAPL')).toBeUndefined();
        server.use(
            http.get(`${BASE}${HOLDINGS}`, () =>
                HttpResponse.json({
                    data: [
                        { rmnd_clcd: '1', ovrs_stck_symb_iscd: 'IBM', ovrs_exch_vndr_idno: 'NY' },
                    ],
                    rsp_cd: '5766',
                }),
            ),
        );
        expect(await holdingExchange('IBM')).toBeUndefined();
    });

    it('getBuyingPower: 주문 통화 기준 주문가능금액, 일반 기준(N)으로 묻는다', async () => {
        const { getBuyingPower } = await account();
        expect(await getBuyingPower('USD')).toBe(13233.19);
        expect(callsTo(ESTIMATE)[0]!.query).toBe('?intg_marg_iqry_yn=N');
    });

    it('getBuyingPower: 그 통화 행이 없으면 0 (예수금 없음)', async () => {
        const { getBuyingPower } = await account();
        expect(await getBuyingPower('KRW')).toBe(0);
        state.cash = [];
        expect(await getBuyingPower('USD')).toBe(0);
    });

    it.each([undefined, '', 'abc', '-1.00'])(
        'worst: getBuyingPower 값 %s → throw (0이 아니다)',
        async (value) => {
            state.cash = [
                {
                    crcd: 'USD',
                    ...(value === undefined ? {} : { oder_crnc_oder_able_camt: value }),
                },
            ];
            const { getBuyingPower } = await account();
            await expect(getBuyingPower('USD')).rejects.toThrow('unreadable');
        },
    );

    it('getSellableQuantity: 잔고의 매도가능수량 (대소문자 무시)', async () => {
        state.holdings = [{ symbol: 'AAPL', exch: 'OQ', qty: '10', sellable: '7.0000000000' }];
        const { getSellableQuantity } = await account();
        expect(await getSellableQuantity('aapl')).toBe(7);
    });

    it('getSellableQuantity: 명시적 0은 0, 잔고에 없는 종목도 0', async () => {
        state.holdings = [{ symbol: 'AAPL', exch: 'OQ', qty: '10', sellable: '0.0000000000' }];
        const { getSellableQuantity } = await account();
        expect(await getSellableQuantity('AAPL')).toBe(0);
        expect(await getSellableQuantity('MSFT')).toBe(0);
    });

    it.each([undefined, 'abc', '-3'])(
        'worst: getSellableQuantity 값 %s → null (가드 비활성, 0이 아니다)',
        async (sellable) => {
            state.holdings = [{ symbol: 'AAPL', exch: 'OQ', qty: '10', sellable }];
            const { getSellableQuantity } = await account();
            expect(await getSellableQuantity('AAPL')).toBeNull();
        },
    );

    it.each([
        ['004', '2330', '0600', true],
        ['004', '0000', '0000', true], // 문서화된 개장 코드는 시각과 무관하게 열림
        ['012', '2330', '0600', false],
        ['012', '0000', '0000', false],
        ['002', '0000', '0000', false], // 스펙 예시 — 닫힌 시장은 두 시각이 모두 0000
        ['002', '2330', '0600', true], // 모르는 코드 + 운영 시각 있음: 휴장으로 읽지 않는다(손절까지 건너뛴다)
        ['002', '0000', '0600', true],
    ])('isUsMarketOpen: 코드 %s, 개시 %s, 종료 %s → %s', async (code, begin, fin, open) => {
        state.marketCode = code;
        state.marketHours = [begin, fin];
        const { isUsMarketOpen } = await account();
        expect(await isUsMarketOpen('2026-12-22')).toBe(open);
        expect(callsTo(HOURS)[0]!.query).toBe('?ovrs_stck_mrkt_tr_cls_code=01');
    });

    it('worst: isUsMarketOpen 상태 코드가 없으면 throw (호출부가 진입만 막는다)', async () => {
        server.use(http.get(`${BASE}${HOURS}`, () => HttpResponse.json({ rsp_cd: '5820' })));
        const { isUsMarketOpen } = await account();
        await expect(isUsMarketOpen('2026-12-22')).rejects.toThrow('no status (rsp_cd 5820)');
    });
});

describe('meritz orders', () => {
    it('worst: 빈 심볼, 0주, 소수 수량은 요청 전에 거부', async () => {
        const { executeBuyOrder, executeSellOrder } = await orders();
        await expect(executeBuyOrder('', 1)).rejects.toThrow('Invalid symbol');
        await expect(executeBuyOrder('AAPL', 0)).rejects.toThrow('positive integer');
        await expect(executeSellOrder('AAPL', 2.5)).rejects.toThrow('positive integer');
        expect(state.calls).toHaveLength(0);
    });

    it('매수: 거래소를 찾아 시장가로 내고, 당일 목록에서 일자, 체결을 읽어 filled', async () => {
        const { executeBuyOrder } = await orders();
        const out = await executeBuyOrder('ibm', 3, 'coid-1');
        expect(callsTo(BUY)[0]!.body).toEqual({
            ovrs_stck_symb_iscd: 'IBM',
            ovrs_exch_vndr_idno: '0321', // 나스닥(OQ)에 없어 뉴욕(NY)에서 찾음
            oder_cls_code: '05',
            oder_cond_cls_code: '0',
            odqt: 3,
            ovrs_stck_oder_prc: '0',
        });
        expect(out).toEqual({
            orderId: '20261222-100',
            clientOrderId: 'coid-1',
            status: 'filled',
            filledQuantity: 3,
            avgFilledPrice: 100.5,
            rejectReason: undefined,
        });
    });

    it('매도: sell 경로로 나가고 clientOrderId가 없으면 만들어 돌려준다', async () => {
        const { executeSellOrder } = await orders();
        const out = await executeSellOrder('SPY', 2);
        expect(callsTo(SELL)).toHaveLength(1);
        expect(callsTo(SELL)[0]!.body).toMatchObject({ ovrs_exch_vndr_idno: '0066', odqt: 2 });
        expect(out.status).toBe('filled');
        expect(out.clientOrderId).toMatch(/^[0-9a-f-]{36}$/);
    });

    it('매도: 거래소는 잔고 행에서 읽는다. 시세 조회에 기대지 않는다', async () => {
        state.holdings = [{ symbol: 'IBM', exch: 'NY', qty: '5', sellable: '5' }];
        server.use(http.get(`${BASE}${PRICES}`, () => HttpResponse.error())); // 시세 장애
        const { executeSellOrder } = await orders();
        const out = await executeSellOrder('IBM', 5);
        expect(out.status).toBe('filled');
        expect(callsTo(SELL)[0]!.body).toMatchObject({ ovrs_exch_vndr_idno: '0321' });
    });

    it('매도: 잔고 조회가 실패하면 시세 조회로 거래소를 찾는다', async () => {
        server.use(http.get(`${BASE}${HOLDINGS}`, () => new HttpResponse('down', { status: 503 })));
        const { executeSellOrder } = await orders();
        expect((await executeSellOrder('IBM', 1)).status).toBe('filled');
        expect(callsTo(PRICES).length).toBeGreaterThan(0);
    });

    it('거래소는 프로세스에 캐시한다. 두 번째 주문은 시세를 다시 묻지 않는다', async () => {
        const { executeBuyOrder } = await orders();
        await executeBuyOrder('AAPL', 1);
        const probes = callsTo(PRICES).length;
        await executeBuyOrder('AAPL', 1);
        expect(callsTo(PRICES)).toHaveLength(probes);
        expect(callsTo(PRICES)[0]!.query).toBe(
            '?mrkt_div_code=OV&mrkt_cls_code=OQ&iscd=AAPL&dely_rltm_cls_code=0',
        );
    });

    it('거래소는 Redis에도 둔다. 캐시가 있으면 시세를 묻지 않고, 없으면 찾아서 30일 저장', async () => {
        state.token = 'cached-token';
        const store = new Map<string, unknown>([
            ['meritz:oauth:token', 'cached-token'],
            ['meritz:exch:IBM', '0321'],
        ]);
        const set = vi.fn(async (k: unknown, v: unknown) => store.set(String(k), v));
        util.redis = { get: async (k) => store.get(k) ?? null, set };
        const { executeBuyOrder } = await orders();
        await executeBuyOrder('IBM', 1);
        expect(callsTo(PRICES)).toHaveLength(0);
        await executeBuyOrder('SPY', 1);
        expect(set).toHaveBeenCalledWith('meritz:exch:SPY', '0066', { ex: 30 * 86_400 });
        expect(state.tokensIssued).toBe(0);
    });

    it('worst: 어느 거래소에도 없는 종목 → rejected, 주문은 나가지 않는다', async () => {
        const { executeBuyOrder } = await orders();
        const out = await executeBuyOrder('NOPE', 1, 'c');
        expect(out).toEqual({
            orderId: '',
            clientOrderId: 'c',
            status: 'rejected',
            rejectReason: 'Meritz: exchange not found for NOPE',
        });
        expect(callsTo(PRICES)).toHaveLength(3);
        expect(callsTo(BUY)).toHaveLength(0);
    });

    it.each([
        // 게이트웨이의 오류면 묻지 못한 것이다. 예약은 이것으로 끝나지 않는다.
        ['IGW50025', '실시간 권한 없음', 'not-sent: IGW50025: 실시간 권한 없음'],
        ['3001', '없는 종목', 'Meritz: exchange not found for AAPL (3001: 없는 종목)'],
    ])(
        'worst: 시세 조회가 오류(%s)면 다음 거래소로 넘기고, 끝내 못 찾으면 그 오류를 사유에 남긴다',
        async (rsp_cd, rsp_msg, rejectReason) => {
            server.use(
                http.get(`${BASE}${PRICES}`, () =>
                    HttpResponse.json({ rsp_cd, rsp_msg }, { status: 500 }),
                ),
            );
            const { executeSellOrder } = await orders();
            const out = await executeSellOrder('AAPL', 1);
            expect(out).toMatchObject({ status: 'rejected', rejectReason });
            expect(callsTo(SELL)).toHaveLength(0);
        },
    );

    it('worst: 시세 조회 네트워크 실패 → rejected (주문 전이라 미접수가 확실하다)', async () => {
        server.use(http.get(`${BASE}${PRICES}`, () => HttpResponse.error()));
        const { executeBuyOrder } = await orders();
        const out = await executeBuyOrder('AAPL', 1);
        expect(out.status).toBe('rejected');
        expect(out.rejectReason).toMatch(/^not-sent: /);
        expect(callsTo(BUY)).toHaveLength(0);
    });

    it('worst: 주문이 rsp_cd와 함께 거절되면 rejected + 사유', async () => {
        server.use(
            http.post(`${BASE}${BUY}`, () =>
                HttpResponse.json(
                    { rsp_cd: '3021', rsp_msg: '주문가능금액 부족' },
                    { status: 500 },
                ),
            ),
        );
        const { executeBuyOrder } = await orders();
        const out = await executeBuyOrder('AAPL', 1, 'c');
        expect(out).toEqual({
            orderId: '',
            clientOrderId: 'c',
            status: 'rejected',
            rejectReason: '3021: 주문가능금액 부족',
        });
    });

    it('worst: 호출 한도가 끝내 안 풀리면 rejected: 처리되지 않은 요청이다', async () => {
        server.use(
            http.post(`${BASE}${BUY}`, () =>
                HttpResponse.json({ rsp_cd: 'EGW00200', rsp_msg: '초당 한도' }, { status: 500 }),
            ),
        );
        const { executeBuyOrder } = await orders();
        expect(await executeBuyOrder('AAPL', 1)).toMatchObject({
            status: 'rejected',
            rejectReason: 'EGW00200: 초당 한도',
        });
    });

    it.each(['EGW00500', 'IGW50099'])(
        'worst: 주문이 게이트웨이 코드 %s로 실패하면 rethrow: 주문이 넘어간 뒤일 수 있다',
        async (code) => {
            server.use(
                http.post(`${BASE}${SELL}`, () =>
                    HttpResponse.json({ rsp_cd: code, rsp_msg: 'gateway' }, { status: 500 }),
                ),
            );
            const { executeSellOrder } = await orders();
            await expect(executeSellOrder('AAPL', 1)).rejects.toMatchObject({ code });
        },
    );

    it('worst: 주문 요청이 rsp_cd 없이 실패하면 rethrow: 접수 여부를 모른다', async () => {
        let n = 0;
        server.use(
            http.post(`${BASE}${SELL}`, () => {
                n++;
                return new HttpResponse('Gateway Timeout', { status: 504 });
            }),
        );
        const { executeSellOrder } = await orders();
        await expect(executeSellOrder('AAPL', 1)).rejects.toMatchObject({ code: 'http-504' });
        expect(n).toBe(1);
    });

    it('worst: 주문 요청 네트워크 오류도 rethrow', async () => {
        server.use(http.post(`${BASE}${BUY}`, () => HttpResponse.error()));
        const { executeBuyOrder } = await orders();
        await expect(executeBuyOrder('AAPL', 1)).rejects.toThrow();
    });

    it.each([
        [{ oder_no: 0, warn_cls_code: '1', warn_msg: '투자경고 종목' }, '투자경고 종목'],
        [{ oder_no: 0, warn_cls_code: '3', warn_msg: '' }, 'order not accepted'],
    ])('worst: 200이어도 warn_cls_code가 "0"이 아니면 rejected (%#)', async (data, reason) => {
        server.use(http.post(`${BASE}${BUY}`, () => HttpResponse.json({ data, rsp_cd: '0001' })));
        const { executeBuyOrder } = await orders();
        const out = await executeBuyOrder('AAPL', 1);
        expect(out).toMatchObject({ orderId: '', status: 'rejected', rejectReason: reason });
        expect(callsTo(TODAY)).toHaveLength(0);
    });

    it.each([undefined, {}, { oder_no: null }, { oder_no: 0, warn_cls_code: 0 }])(
        'worst: 200인데 접수 결과 %j를 못 읽으면 거절이 아니라 id 없는 pending: 체결됐을 수 있다',
        async (data) => {
            server.use(
                http.post(`${BASE}${SELL}`, () => HttpResponse.json({ data, rsp_cd: '0001' })),
            );
            const { executeSellOrder } = await orders();
            expect(await executeSellOrder('AAPL', 1, 'c')).toEqual({
                orderId: '',
                clientOrderId: 'c',
                status: 'pending',
            });
        },
    );

    it('접수 결과에 경고 구분이 없어도 주문번호가 있으면 당일 목록에서 확정한다', async () => {
        server.use(
            http.post(`${BASE}${BUY}`, () => {
                seedOrder({ no: 777, qty: 1, fills: [{ qty: 1, price: 9 }] });
                return HttpResponse.json({ data: { oder_no: 777 }, rsp_cd: '0001' });
            }),
        );
        const { executeBuyOrder } = await orders();
        expect(await executeBuyOrder('AAPL', 1)).toMatchObject({
            orderId: '20261222-777',
            status: 'filled',
        });
    });

    it('worst: 접수됐는데 주문번호를 못 읽으면 id 없는 pending (reconcile이 목록에서 찾는다)', async () => {
        server.use(
            http.post(`${BASE}${BUY}`, () =>
                HttpResponse.json({ data: { warn_cls_code: '0' }, rsp_cd: '0001' }),
            ),
        );
        const { executeBuyOrder } = await orders();
        const out = await executeBuyOrder('AAPL', 1, 'c');
        expect(out).toEqual({ orderId: '', clientOrderId: 'c', status: 'pending' });
    });

    it('미체결이 이어지면 3회 폴링 뒤 pending: 주문 id는 보존', async () => {
        state.onOrder = () => {};
        const { executeBuyOrder } = await orders();
        const out = await executeBuyOrder('AAPL', 5, 'c');
        expect(out).toEqual({
            orderId: '20261222-100',
            clientOrderId: 'c',
            status: 'pending',
            filledQuantity: 0,
            avgFilledPrice: undefined,
        });
        expect(callsTo(TODAY)).toHaveLength(3);
        expect(util.delay.mock.calls.map((c) => c[0])).toEqual([1500, 1500]);
    });

    it('폴링 중에 체결되면 그 시점에 filled', async () => {
        let held: FakeOrder | undefined;
        state.onOrder = (o) => {
            held = o;
        };
        util.delay.mockImplementationOnce(async () => {
            held!.fills.push({ qty: held!.qty, price: 201.25 });
        });
        const { executeBuyOrder } = await orders();
        const out = await executeBuyOrder('AAPL', 2);
        expect(out).toMatchObject({ status: 'filled', filledQuantity: 2, avgFilledPrice: 201.25 });
        expect(callsTo(TODAY)).toHaveLength(2);
    });

    it('부분 체결 → partial, 평균 체결가는 체결금액 ÷ 체결수량', async () => {
        state.onOrder = (o) => {
            o.fills.push({ qty: 1, price: 100 }, { qty: 2, price: 103 });
        };
        const { executeBuyOrder } = await orders();
        const out = await executeBuyOrder('AAPL', 5);
        expect(out).toMatchObject({
            orderId: '20261222-100',
            status: 'partial',
            filledQuantity: 3,
            avgFilledPrice: 102, // 마지막 체결가(103)가 아니다
        });
    });

    it('worst: 접수 뒤 거부(주문상태 1) → rejected + 거부 사유', async () => {
        state.onOrder = (o) => {
            o.stat = '1';
            o.reason = '매매정지 종목';
        };
        const { executeSellOrder } = await orders();
        const out = await executeSellOrder('AAPL', 1);
        expect(out).toMatchObject({
            orderId: '20261222-100',
            status: 'rejected',
            rejectReason: '매매정지 종목',
        });
    });

    it('worst: 체결 없이 자동취소 → canceled, 부분 체결 뒤 취소 → partial (체결분을 장부에서 잃지 않는다)', async () => {
        state.onOrder = (o) => {
            o.stat = '3';
        };
        const { executeBuyOrder } = await orders();
        expect((await executeBuyOrder('AAPL', 4)).status).toBe('canceled');
        state.onOrder = (o) => {
            o.fills.push({ qty: 1, price: 50 });
            o.cancelQty = 3;
        };
        const out = await executeBuyOrder('AAPL', 4);
        expect(out).toMatchObject({ status: 'partial', filledQuantity: 1, avgFilledPrice: 50 });
    });

    it('worst: 당일 목록에 안 보이면 앞뒤 하루의 기간 내역에서 찾아 id를 보존한다', async () => {
        state.onOrder = (o) => {
            o.date = '20261223'; // 서버의 "당일"과 다른 일자로 채번됨
        };
        const { executeBuyOrder } = await orders();
        const out = await executeBuyOrder('AAPL', 1, 'c');
        expect(out).toMatchObject({ orderId: '20261223-100', status: 'pending' });
        expect(callsTo(TODAY)).toHaveLength(3);
        expect(callsTo(HISTORY)[0]!.query).toContain(
            'oder_sta_date=20261221&oder_fin_date=20261223',
        );
    });

    it('worst: 기간 내역에 맞는 주문이 두 건이면 고르지 않는다. id 없는 pending', async () => {
        state.onOrder = (o) => {
            o.date = '20261223';
            seedOrder({ date: '20261221', no: o.no, qty: o.qty }); // 다른 날의 같은 번호·종목·수량
        };
        const { executeBuyOrder } = await orders();
        expect(await executeBuyOrder('AAPL', 3)).toMatchObject({ orderId: '', status: 'pending' });
    });

    it('worst: 같은 번호의 다른 종목, 다른 수량 주문을 내 주문으로 읽지 않는다', async () => {
        state.onOrder = (o) => {
            o.symbol = 'MSFT';
            o.fills.push({ qty: o.qty, price: 1 });
        };
        const { executeBuyOrder } = await orders();
        expect(await executeBuyOrder('AAPL', 1)).toMatchObject({ orderId: '', status: 'pending' });
        state.onOrder = (o) => {
            o.qty = 9;
            o.fills.push({ qty: 9, price: 1 });
        };
        expect(await executeBuyOrder('AAPL', 1)).toMatchObject({ orderId: '', status: 'pending' });
    });

    it('worst: 폴링 조회가 실패하면 기다리지 않고 기간 내역으로 id만 얻어 pending', async () => {
        server.use(
            http.get(`${BASE}${TODAY}`, () =>
                HttpResponse.json({ rsp_cd: '9999', rsp_msg: '조회 오류' }, { status: 500 }),
            ),
        );
        const { executeBuyOrder } = await orders();
        const out = await executeBuyOrder('AAPL', 1, 'c');
        expect(out).toMatchObject({ orderId: '20261222-100', status: 'pending' });
        expect(callsTo(BUY)).toHaveLength(1);
        expect(util.delay).not.toHaveBeenCalled();
    });

    it('worst: 당일 목록, 기간 내역이 모두 실패하면 id 없는 pending (주문은 이미 접수됐다)', async () => {
        server.use(
            http.get(`${BASE}${TODAY}`, () => new HttpResponse('down', { status: 503 })),
            http.get(`${BASE}${HISTORY}`, () => new HttpResponse('down', { status: 503 })),
        );
        const { executeBuyOrder } = await orders();
        expect(await executeBuyOrder('AAPL', 1, 'c')).toEqual({
            orderId: '',
            clientOrderId: 'c',
            status: 'pending',
            filledQuantity: undefined,
            avgFilledPrice: undefined,
        });
    });

    it('한 번 찾은 주문은 다음 폴링에서 안 보여도 id를 놓지 않는다', async () => {
        state.onOrder = () => {};
        util.delay.mockImplementationOnce(async () => {
            state.orders.length = 0; // 목록에서 잠시 사라짐
        });
        const { executeBuyOrder } = await orders();
        expect(await executeBuyOrder('AAPL', 2)).toMatchObject({
            orderId: '20261222-100',
            status: 'pending',
        });
    });

    it('당일 주문이 30건을 넘어도 연속조회로 내 주문을 찾는다', async () => {
        for (let i = 0; i < 35; i++) seedOrder({ symbol: 'MSFT', qty: 1 });
        const { executeBuyOrder } = await orders();
        const out = await executeBuyOrder('AAPL', 1);
        expect(out).toMatchObject({ orderId: '20261222-135', status: 'filled' });
        expect(callsTo(TODAY)).toHaveLength(2);
    });

    it('getOrder: 당일 주문은 당일 목록에서', async () => {
        const o = seedOrder({ qty: 3, fills: [{ qty: 3, price: 349.29 }] });
        const { getOrder } = await orders();
        expect(await getOrder(`${o.date}-${o.no}`)).toEqual({
            orderId: `20261222-${o.no}`,
            status: 'FILLED',
            quantity: 3,
            filledQuantity: 3,
            avgFilledPrice: 349.29,
            canceledAt: null,
            wasCanceled: false,
        });
        expect(callsTo(HISTORY)).toHaveLength(0);
    });

    it('getOrder: 취소 주문으로 거둔 것과 증권사가 스스로 거둔 것(자동취소)을 가른다', async () => {
        const { getOrder } = await orders();
        const wasCanceled = async (over: object) => {
            const o = seedOrder({ qty: 3, ...over });
            return (await getOrder(`${o.date}-${o.no}`)).wasCanceled;
        };
        expect(await wasCanceled({ cancelQty: 3, cancelNo: 991 })).toBe(true);
        expect(await wasCanceled({ cancelQty: 3, stat: '3' })).toBe(false);
    });

    // 2026-01-20에 데이장에 낸 두 주문이 이렇게 끝나 있었다: 상태 "0", 취소 행 없음, 거부사유 칸에 DFD(Done For Day).
    it('worst: DFD가 붙은 주문은 끝난 것이다. 걸려 있는 줄 알면 그 예약이 증권사에 없는 채로 하루가 간다', async () => {
        const { getOrder, listOpenOrders } = await orders();
        const limit = { limit: 150, qty: 3, time: `2026-12-22 16:34:37` };
        const o = seedOrder({ ...limit, reason: 'DFD' });
        const old = seedOrder({ ...limit, reason: 'DFD', date: '20261218' });
        for (const { date, no } of [o, old]) {
            expect(await getOrder(`${date}-${no}`)).toMatchObject({
                status: 'CANCELED',
                filledQuantity: 0,
                wasCanceled: false,
            });
        }
        expect(await listOpenOrders()).toEqual([]);
        // 그 전에 체결된 것은 남는다. 다 체결됐거나 정정으로 이어졌으면 DFD가 붙어도 그쪽이 사실이다.
        o.fills.push({ qty: 1, price: 150 });
        expect(await getOrder(`${o.date}-${o.no}`)).toMatchObject({
            status: 'CANCELED',
            filledQuantity: 1,
        });
        o.fills.push({ qty: 2, price: 150 });
        expect((await getOrder(`${o.date}-${o.no}`)).status).toBe('FILLED');
        const amended = seedOrder({ ...limit, reason: 'DFD', amendedQty: 3 });
        seedOrder({ ...limit, amendOf: amended.no });
        expect((await getOrder(`${amended.date}-${amended.no}`)).status).toBe('REPLACED');
        // 그 밖의 말은 끝났다는 뜻이 아니다.
        const live = seedOrder({ ...limit, reason: '정상' });
        expect((await getOrder(`${live.date}-${live.no}`)).status).toBe('PENDING');
    });

    it('getOrder: 지난 날짜 주문은 그 날짜의 기간 내역에서 (문자열 수량)', async () => {
        const o = seedOrder({ date: '20261218', qty: 3, fills: [{ qty: 1, price: 10 }] });
        const { getOrder } = await orders();
        expect(await getOrder(`20261218-${o.no}`)).toMatchObject({
            status: 'PARTIAL_FILLED',
            filledQuantity: 1,
            avgFilledPrice: 10,
        });
        expect(callsTo(HISTORY)[0]!.query).toBe(
            // 다음 날까지 읽는다: 한국 자정을 넘겨 취소 · 정정한 행이 거기 있다.
            '?oder_sta_date=20261218&oder_fin_date=20261219&seln_byov_clcd=0&cntg_cls_code=0',
        );
    });

    it('getOrder: 기간 내역에서는 취소 행이 가리키는 주문이 CANCELED', async () => {
        const o = seedOrder({ date: '20261218', qty: 3, cancelQty: 3, cancelNo: 999 });
        seedOrder({ date: '20261218', qty: 3 });
        const { getOrder } = await orders();
        expect((await getOrder(`20261218-${o.no}`)).status).toBe('CANCELED');
        expect((await getOrder(`20261218-${o.no + 1}`)).status).toBe('PENDING');
        // 취소 행 자체는 주문으로 조회되지 않는다
        await expect(getOrder('20261218-999')).rejects.toThrow('not found');
    });

    it('getOrder: 당일 목록에서는 취소 요청만으로 CANCELED가 아니다. 취소확인수량을 본다', async () => {
        const o = seedOrder({ qty: 3, cancelNo: 998 }); // 취소 접수됨, 확인 전
        const { getOrder } = await orders();
        expect((await getOrder(`${o.date}-${o.no}`)).status).toBe('PENDING');
        o.cancelQty = 3;
        expect((await getOrder(`${o.date}-${o.no}`)).status).toBe('CANCELED');
    });

    it('getOrder: 취소된 시각은 취소 행의 시각이다(KST). 확인 전이거나 취소 행이 없으면 null', async () => {
        const o = seedOrder({ qty: 3, cancelNo: 998, cancelTime: '2026-12-23 00:18:19' });
        const { getOrder } = await orders();
        const canceledAt = async () => (await getOrder(`${o.date}-${o.no}`)).canceledAt;
        expect(await canceledAt()).toBeNull();
        o.cancelQty = 3;
        expect(await canceledAt()).toBe('2026-12-22T15:18:19.000Z');
        // 자동취소에는 취소 행이 없다.
        Object.assign(o, { cancelNo: undefined, stat: '3' });
        expect(await canceledAt()).toBeNull();
    });

    describe('취소의 실제 모양 (실계좌의 당일 목록, 2026-12-24)', () => {
        /** 원주문의 행. 취소가 확정돼도 `cncl_cnfr_qty`는 0이고 `ncnt_qty`만 줄어든다. */
        const original = (over: Record<string, unknown> = {}) => ({
            oder_date: '20261222',
            oder_no: 100,
            orgl_oder_no: 0,
            ovrs_stck_symb_iscd: 'AAPL',
            seln_byov_clcd: '2',
            aspr_type_code: '2',
            ovrs_stck_oder_prc: '150.00000000',
            odqt: 10,
            cncl_odqt: 0,
            cncl_cnfr_qty: 0,
            cntg_qty: 0,
            ncnt_qty: 0,
            oder_rctf_cncl_cls_code: '0',
            ovrs_stck_oder_stat_cls_code: '0',
            oder_exec_ymdh: '2026-12-22 15:00:00',
            ...over,
        });
        /** 취소 행. 확정된 수량은 여기 적힌다. */
        const cancelRow = (over: Record<string, unknown> = {}) =>
            original({
                oder_no: 101,
                orgl_oder_no: 100,
                cncl_odqt: 10,
                cncl_cnfr_qty: 10,
                oder_rctf_cncl_cls_code: '2',
                oder_exec_ymdh: '2026-12-22 15:11:00',
                ovrs_stck_rfus_reas: 'Client canceled the order',
                ...over,
            });
        const read = async (...data: unknown[]) => {
            server.use(
                http.get(`${BASE}${TODAY}`, () => HttpResponse.json({ data, rsp_cd: '5766' })),
            );
            return (await orders()).getOrder('20261222-100');
        };

        it('원주문의 취소확인수량이 0이어도, 취소 행이 확정을 말하면 CANCELED다', async () => {
            expect(await read(cancelRow(), original())).toMatchObject({
                status: 'CANCELED',
                quantity: 10,
                filledQuantity: 0,
                wasCanceled: true,
                canceledAt: '2026-12-22T06:11:00.000Z',
            });
        });

        it('일부 체결된 뒤 나머지를 취소했다', async () => {
            const rest = { odqt: 6, cncl_odqt: 6, cncl_cnfr_qty: 6 };
            expect(await read(cancelRow(rest), original({ cntg_qty: 4 }))).toMatchObject({
                status: 'CANCELED',
                quantity: 10,
                filledQuantity: 4,
            });
        });

        it('증권사 앱에서 일부만 취소했으면 나머지는 살아 있다', async () => {
            const part = { odqt: 3, cncl_odqt: 3, cncl_cnfr_qty: 3 };
            expect(await read(cancelRow(part), original({ ncnt_qty: 7 }))).toMatchObject({
                status: 'PENDING',
                quantity: 7,
            });
        });

        it('worst: 취소가 접수만 됐으면 아직 살아 있다. 그사이 체결될 수 있다', async () => {
            expect(
                await read(cancelRow({ cncl_cnfr_qty: 0 }), original({ ncnt_qty: 10 })),
            ).toMatchObject({ status: 'PENDING', quantity: 10 });
        });

        it('worst: 확정 수량이 늦게 차도, 걸려 있는 수량이 없으면 다 거둔 것이다', async () => {
            expect((await read(cancelRow({ cncl_cnfr_qty: 0 }), original())).status).toBe(
                'CANCELED',
            );
        });

        it('worst: 거절된 취소는 세지 않는다', async () => {
            const refused = cancelRow({ ovrs_stck_oder_stat_cls_code: '1' });
            expect((await read(refused, original({ ncnt_qty: 10 }))).status).toBe('PENDING');
        });

        it('worst: 걸려 있는 수량이 0이어도 취소 행이 없으면 취소됐다고 하지 않는다', async () => {
            expect((await read(original())).status).toBe('PENDING');
        });

        it('확정 수량이 원주문의 행에 적혀 와도 읽는다. 스펙은 어느 행인지 말하지 않는다', async () => {
            expect((await read(original({ cncl_cnfr_qty: 10 }))).status).toBe('CANCELED');
        });
    });

    it.each([
        ['1', 'REJECTED'],
        ['2', 'REJECTED'],
        ['4', 'PENDING'], // 미접수
    ])('getOrder: 주문상태 %s → %s', async (stat, status) => {
        const o = seedOrder({ stat: stat as FakeOrder['stat'] });
        const { getOrder } = await orders();
        expect((await getOrder(`${o.date}-${o.no}`)).status).toBe(status);
    });

    it('worst: getOrder 체결가를 못 읽으면 null (0이 아니다)', async () => {
        server.use(
            http.get(`${BASE}${TODAY}`, () =>
                HttpResponse.json({
                    data: [
                        {
                            oder_date: '20261222',
                            oder_no: 7,
                            oder_rctf_cncl_cls_code: '0',
                            ovrs_stck_oder_stat_cls_code: '0',
                            seln_byov_clcd: '1',
                            odqt: 2,
                            cntg_qty: 2,
                            cntg_crnc_prc: '',
                        },
                        { oder_no: 'x', oder_rctf_cncl_cls_code: '0' }, // 깨진 행은 건너뛴다
                    ],
                    rsp_cd: '5766',
                }),
            ),
        );
        const { getOrder } = await orders();
        expect(await getOrder('20261222-7')).toMatchObject({
            status: 'FILLED',
            filledQuantity: 2,
            avgFilledPrice: null,
        });
    });

    it.each([
        { odqt: 3 }, // 체결수량 없음
        { cntg_qty: 1 }, // 주문수량 없음
        { odqt: 'x', cntg_qty: 1 },
        { odqt: 3, cntg_qty: '' },
    ])('worst: 수량을 못 읽는 행 %j은 상태를 지어내지 않는다. not found로 실패', async (qty) => {
        server.use(
            http.get(`${BASE}${TODAY}`, () =>
                HttpResponse.json({
                    data: [
                        {
                            oder_date: '20261222',
                            oder_no: 7,
                            oder_rctf_cncl_cls_code: '0',
                            ovrs_stck_oder_stat_cls_code: '0',
                            cncl_cnfr_qty: 2, // 0으로 읽었다면 "체결 없는 취소"가 됐을 행
                            ...qty,
                        },
                    ],
                    rsp_cd: '5766',
                }),
            ),
        );
        const { getOrder } = await orders();
        await expect(getOrder('20261222-7')).rejects.toThrow('not found');
    });

    it('worst: getOrder: 없는 주문, 잘못된 id, 같은 번호 다른 날짜는 throw', async () => {
        const o = seedOrder();
        const { getOrder } = await orders();
        await expect(getOrder('20261222-555')).rejects.toThrow('order 20261222-555 not found');
        await expect(getOrder(`20261101-${o.no}`)).rejects.toThrow('not found');
        await expect(getOrder('abc')).rejects.toThrow('invalid order id "abc"');
        await expect(getOrder(String(o.no))).rejects.toThrow('invalid order id');
    });

    it('worst: getOrder 조회 실패는 throw (상태를 지어내지 않는다)', async () => {
        server.use(http.get(`${BASE}${TODAY}`, () => new HttpResponse('down', { status: 503 })));
        const { getOrder } = await orders();
        await expect(getOrder('20261222-1')).rejects.toMatchObject({ code: 'http-503' });
    });

    it('cancelOrder: 주문일자, 원주문번호, 시장가 구분, 잔량으로 취소한다', async () => {
        const o = seedOrder({ qty: 5, fills: [{ qty: 2, price: 10 }] });
        const { cancelOrder, getOrder } = await orders();
        await cancelOrder(`${o.date}-${o.no}`);
        expect(callsTo(CANCEL)[0]!.body).toEqual({
            oder_date: '20261222',
            orgl_oder_no: o.no,
            oder_cls_code: '05',
            odqt: 3,
        });
        // 부분 체결 뒤 취소 — reconcile이 needs_review로 넘길 수 있게 CANCELED + 체결수량
        expect(await getOrder(`${o.date}-${o.no}`)).toMatchObject({
            status: 'CANCELED',
            filledQuantity: 2,
        });
    });

    it('worst: 이미 다 체결된 주문은 취소 요청을 보내지 않고 throw', async () => {
        const o = seedOrder({ qty: 2, fills: [{ qty: 2, price: 10 }] });
        const { cancelOrder } = await orders();
        await expect(cancelOrder(`${o.date}-${o.no}`)).rejects.toThrow('nothing to cancel');
        expect(callsTo(CANCEL)).toHaveLength(0);
    });

    it('worst: 취소가 거절(rsp_cd), 미접수(warn), 없는 주문이면 throw', async () => {
        const o = seedOrder({ qty: 2 });
        const { cancelOrder } = await orders();
        await expect(cancelOrder('20261222-555')).rejects.toThrow('not found');
        server.use(
            http.post(`${BASE}${CANCEL}`, () =>
                HttpResponse.json({ rsp_cd: '3175', rsp_msg: '취소 불가' }, { status: 500 }),
            ),
        );
        await expect(cancelOrder(`${o.date}-${o.no}`)).rejects.toMatchObject({ code: '3175' });
        server.use(
            http.post(`${BASE}${CANCEL}`, () =>
                HttpResponse.json({
                    data: { warn_cls_code: '2', warn_msg: '보류' },
                    rsp_cd: '0001',
                }),
            ),
        );
        await expect(cancelOrder(`${o.date}-${o.no}`)).rejects.toThrow(
            'cancel not accepted (보류)',
        );
        server.use(
            http.post(`${BASE}${CANCEL}`, () =>
                HttpResponse.json({ data: { warn_cls_code: '2' } }),
            ),
        );
        await expect(cancelOrder(`${o.date}-${o.no}`)).rejects.toThrow('(?)');
    });

    it('worst: 취소의 답을 읽지 못했으면 거절로 보지 않는다. 이루어진 취소를 사람이 거둔 것으로 읽게 된다', async () => {
        const o = seedOrder({ qty: 2 });
        const { cancelOrder } = await orders();
        for (const body of [{ rsp_msg: '응답 이상' }, {}, { data: { oder_no: 3 } }]) {
            server.use(http.post(`${BASE}${CANCEL}`, () => HttpResponse.json(body)));
            await expect(cancelOrder(`${o.date}-${o.no}`)).resolves.toBeUndefined();
        }
    });

    describe('지정가', () => {
        it('구분 01과 가격 문자열로 낸다. 대기하면 한 번만 보고 pending으로 돌아온다', async () => {
            state.onOrder = () => {};
            const { executeBuyOrder } = await orders();
            const out = await executeBuyOrder('AAPL', 3, 'c1', 150.129);
            expect(callsTo(BUY)[0]!.body).toMatchObject({
                oder_cls_code: '01',
                ovrs_stck_oder_prc: '150.13',
                odqt: 3,
            });
            expect(out).toEqual({
                orderId: '20261222-100',
                clientOrderId: 'c1',
                status: 'pending',
                filledQuantity: 0,
                avgFilledPrice: undefined,
            });
            expect(util.delay).not.toHaveBeenCalled();
        });

        it('바로 체결되면 filled. $1 아래는 넷째 자리까지', async () => {
            const { executeSellOrder } = await orders();
            state.holdings = [{ symbol: 'AAPL', exch: 'OQ', qty: '5' }];
            const out = await executeSellOrder('AAPL', 1, 'c1', 0.51239);
            expect(callsTo(SELL)[0]!.body).toMatchObject({ ovrs_stck_oder_prc: '0.5124' });
            expect(out).toMatchObject({ status: 'filled', avgFilledPrice: 100.5 });
        });

        it.each([0, -1, Number.NaN, Infinity])(
            'worst: 가격이 %s이면 주문을 내기 전에 throw',
            async (price) => {
                const { executeBuyOrder } = await orders();
                await expect(executeBuyOrder('AAPL', 1, 'c1', price)).rejects.toThrow('positive');
                expect(callsTo(BUY)).toHaveLength(0);
            },
        );

        it.each([
            ['데이장(01:00 ET)', '2026-12-22T06:00:00Z', '8'],
            ['데이장이 시작하는 때(20:00 ET)', '2026-12-22T01:00:00Z', '8'],
            ['프리장', '2026-12-22T09:00:00Z', '0'],
            ['정규장', '2026-12-22T15:00:00Z', '0'],
            ['애프터장', '2026-12-22T22:00:00Z', '0'],
            ['주말', '2026-12-26T15:00:00Z', '0'],
        ])('주문 조건 코드: %s에 낸 지정가', async (_name, now, cond) => {
            vi.setSystemTime(new Date(now));
            state.onOrder = () => {};
            state.holdings = [{ symbol: 'AAPL', exch: 'OQ', qty: '5' }];
            const { executeBuyOrder, executeSellOrder } = await orders();
            await executeBuyOrder('AAPL', 1, 'c1', 150);
            await executeSellOrder('AAPL', 1, 'c2', 151);
            for (const path of [BUY, SELL]) {
                expect(callsTo(path)[0]!.body).toMatchObject({ oder_cond_cls_code: cond });
            }
        });

        it('취소는 원주문의 구분(지정가 01)을 그대로 보낸다', async () => {
            const o = seedOrder({ limit: 150 });
            const { cancelOrder, getOrder } = await orders();
            await cancelOrder(`20261222-${o.no}`);
            expect(callsTo(CANCEL)[0]!.body).toMatchObject({ oder_cls_code: '01', odqt: 3 });
            expect((await getOrder(`20261222-${o.no}`)).status).toBe('CANCELED');
        });
    });

    describe('정정 (modifyOrder)', () => {
        it('남은 수량 전부를 새 가격으로 보내고 새 주문의 id를 준다. 원주문은 REPLACED, 새 주문은 살아 있다', async () => {
            const o = seedOrder({ limit: 150, qty: 5, fills: [{ qty: 2, price: 149.5 }] });
            const { modifyOrder, getOrder } = await orders();
            const next = await modifyOrder(`20261222-${o.no}`, 151);
            expect(callsTo(MODIFY)[0]!.body).toEqual({
                oder_date: '20261222',
                orgl_oder_no: o.no,
                oder_cls_code: '01',
                odqt: 3,
                ovrs_stck_oder_prc: '151.00',
                oder_cond_cls_code: '0',
            });
            expect(next.orderId).toBe(`20261222-${o.no + 1}`);
            expect(await getOrder(`20261222-${o.no}`)).toMatchObject({
                status: 'REPLACED',
                filledQuantity: 2,
                avgFilledPrice: 149.5,
            });
            expect(await getOrder(next.orderId)).toMatchObject({
                status: 'PENDING',
                filledQuantity: 0,
            });
        });

        it('정정한 주문을 다시 정정하고 취소할 수 있다 (번호가 바로 앞 주문을 가리킨다)', async () => {
            const o = seedOrder({ limit: 150 });
            const { modifyOrder, cancelOrder, getOrder } = await orders();
            const a = await modifyOrder(`20261222-${o.no}`, 151);
            const b = await modifyOrder(a.orderId, 152);
            expect((await getOrder(a.orderId)).status).toBe('REPLACED');
            await cancelOrder(b.orderId);
            expect((await getOrder(b.orderId)).status).toBe('CANCELED');
        });

        it('기간 내역에서도 정정 행이 가리키는 주문은 REPLACED, 정정 주문은 제 상태로 읽는다', async () => {
            const o = seedOrder({ limit: 150, date: '20261221' });
            seedOrder({
                limit: 151,
                date: '20261221',
                amendOf: o.no,
                fills: [{ qty: 3, price: 151 }],
            });
            const { getOrder } = await orders();
            expect((await getOrder(`20261221-${o.no}`)).status).toBe('REPLACED');
            expect((await getOrder(`20261221-${o.no + 1}`)).status).toBe('FILLED');
        });

        it('한국 자정을 넘겨 정정하면(정정 행의 날짜가 다음 날) 원주문은 그래도 REPLACED다', async () => {
            const o = seedOrder({ date: '20261221', limit: 150, amendedQty: 1 });
            const next = seedOrder({ date: '20261222', limit: 151, amendOf: o.no });
            const { getOrder } = await orders();
            expect((await getOrder(`20261221-${o.no}`)).status).toBe('REPLACED');
            expect((await getOrder(`20261222-${next.no}`)).status).toBe('PENDING');
        });

        it('worst: 다음 날의 같은 번호가 이 종목의 주문이면 그쪽이 정정된 것이다. 전날 주문을 닫지 않는다', async () => {
            const old = seedOrder({ date: '20261221', limit: 150 });
            const same = seedOrder({ date: '20261222', limit: 150, no: old.no, amendedQty: 1 });
            seedOrder({ date: '20261222', limit: 151, amendOf: same.no });
            const { getOrder } = await orders();
            expect((await getOrder(`20261221-${old.no}`)).status).toBe('PENDING');
            expect((await getOrder(`20261222-${same.no}`)).status).toBe('REPLACED');
        });

        it('worst: 거절된 정정은 원주문을 닫지 않는다', async () => {
            const o = seedOrder({ limit: 150 });
            seedOrder({ limit: 151, amendOf: o.no, stat: '1' });
            const { getOrder } = await orders();
            expect((await getOrder(`20261222-${o.no}`)).status).toBe('PENDING');
        });

        it.each([
            ['체결된', { fills: [{ qty: 3, price: 150 }] }],
            ['취소된', { cancelQty: 3 }],
            ['거부된', { stat: '1' as const }],
        ])('worst: 이미 %s 주문은 정정 요청을 보내지 않고 throw', async (_label, over) => {
            const o = seedOrder({ limit: 150, ...over });
            const { modifyOrder } = await orders();
            await expect(modifyOrder(`20261222-${o.no}`, 151)).rejects.toThrow('not open');
            expect(callsTo(MODIFY)).toHaveLength(0);
        });

        it('worst: 접수되지 않은 정정(경고, 업무 오류)은 throw', async () => {
            const o = seedOrder({ limit: 150 });
            const { modifyOrder } = await orders();
            server.use(
                http.post(`${BASE}${MODIFY}`, () =>
                    HttpResponse.json({
                        data: { oder_no: 0, warn_cls_code: '2', warn_msg: '보류' },
                        rsp_cd: '0001',
                    }),
                ),
            );
            await expect(modifyOrder(`20261222-${o.no}`, 151)).rejects.toThrow('보류');
            server.use(
                http.post(`${BASE}${MODIFY}`, () =>
                    HttpResponse.json({ rsp_cd: '3177', rsp_msg: '정정 불가' }, { status: 500 }),
                ),
            );
            await expect(modifyOrder(`20261222-${o.no}`, 151)).rejects.toThrow('정정 불가');
        });

        it.each([
            ['업무 코드', { rsp_cd: '3177', rsp_msg: '정정 불가' }, false],
            ['게이트웨이 코드', { rsp_cd: 'IGW50002', rsp_msg: 'x' }, true],
            ['코드 없는 5xx', {}, true],
        ])('worst: %s: 거절과 "됐는지 모른다"를 가른다', async (_name, answer, unknown) => {
            const { UnknownOutcomeError } = await import('../../types');
            const o = seedOrder({ limit: 150 });
            const { modifyOrder } = await orders();
            server.use(
                http.post(`${BASE}${MODIFY}`, () => HttpResponse.json(answer, { status: 500 })),
            );
            const thrown = await modifyOrder(`20261222-${o.no}`, 151).catch((e: unknown) => e);
            expect(thrown instanceof UnknownOutcomeError).toBe(unknown);
        });

        it('worst: 접수됐는데 새 번호를 모르면 id를 비운다 (날짜를 추측하지 않는다)', async () => {
            const o = seedOrder({ limit: 150 });
            const { modifyOrder } = await orders();
            const answer = (oder_no: unknown) =>
                server.use(
                    http.post(`${BASE}${MODIFY}`, () =>
                        HttpResponse.json({
                            data: { oder_no, warn_cls_code: '0' },
                            rsp_cd: '0001',
                        }),
                    ),
                );
            answer(undefined);
            expect(await modifyOrder(`20261222-${o.no}`, 151)).toEqual({ orderId: '' });
            // 번호는 왔는데 어느 목록에도 없다.
            answer(9999);
            expect(await modifyOrder(`20261222-${o.no}`, 151)).toEqual({ orderId: '' });
        });

        it('새 주문이 당일 목록에 늦게 보이면 기간 내역에서 찾는다', async () => {
            const o = seedOrder({ limit: 150 });
            state.onAmend = (n) => {
                n.date = '20261223';
            };
            const { modifyOrder } = await orders();
            expect(await modifyOrder(`20261222-${o.no}`, 151)).toEqual({
                orderId: `20261223-${o.no + 1}`,
            });
        });
    });

    describe('시세', () => {
        // 2026-12-22(화). 데이장 10:00 ~ 18:00, 프리장 ~ 23:30, 정규장 ~ 06:00(KST).
        const session = (kind: 'day' | 'pre' | 'regular' | 'after') => {
            const [start, end] = {
                day: ['2026-12-22T01:00:00Z', '2026-12-22T09:00:00Z'],
                pre: ['2026-12-22T09:00:00Z', '2026-12-22T14:30:00Z'],
                regular: ['2026-12-22T14:30:00Z', '2026-12-22T21:00:00Z'],
                after: ['2026-12-22T21:00:00Z', '2026-12-23T01:00:00Z'],
            }[kind].map((iso) => Date.parse(iso));
            return { kind, start: start!, end: end! };
        };
        const down = (path: string) =>
            server.use(
                http.get(`${BASE}/market/v1/overseas/${path}`, () =>
                    HttpResponse.json({ rsp_cd: '9999', rsp_msg: '점검' }, { status: 500 }),
                ),
            );
        const empty = (path: string) =>
            server.use(
                http.get(`${BASE}/market/v1/overseas/${path}`, () =>
                    HttpResponse.json({ rsp_cd: '0000', rsp_msg: 'ok' }),
                ),
            );

        describe('시간외 (getExtendedPrice)', () => {
            it('데이장과 애프터장은 각자의 조회에서 가격을 읽고, 시각은 분 단위 체결에서 안다. 애프터장의 거래량은 하루 누적이라 쓰지 않는다', async () => {
                state.daytime = { dytm_prpr: '340.4800', dytm_acml_vol: 141046 };
                state.after = { mkt_aft_prpr: '338.1000', acml_vol: 5200 };
                const { getExtendedPrice } = await orders();
                state.minutes = [['20261222', '142100', '340.1000']];
                expect(await getExtendedPrice('aapl', session('day'))).toEqual({
                    price: 340.48,
                    volume: 141046,
                    // 적힌 시각은 그 1분의 끝이다.
                    at: Date.parse('2026-12-22T05:20:00Z'),
                });
                state.minutes = [['20261223', '063000', '338.0000']];
                expect(await getExtendedPrice('AAPL', session('after'))).toEqual({
                    price: 338.1,
                    volume: null,
                    at: Date.parse('2026-12-22T21:29:00Z'),
                });
            });

            it('프리장은 현재가 조회가 명세에 없어 분 단위 체결의 가격이다', async () => {
                state.minutes = [
                    ['20261222', '181500', '339.5000'],
                    ['20261222', '180900', '339.0000'],
                ];
                const { getExtendedPrice } = await orders();
                expect(await getExtendedPrice('AAPL', session('pre'))).toEqual({
                    price: 339.5,
                    volume: null,
                    at: Date.parse('2026-12-22T09:14:00Z'),
                });
                expect(callsTo('/market/v1/overseas/prices/daytime')).toHaveLength(0);
            });

            it.each<[string, 'day' | 'pre', [string, string, string], boolean]>([
                [
                    '장이 열린 순간까지의 1분은 앞 장의 것이다',
                    'pre',
                    ['20261222', '180000', '339'],
                    false,
                ],
                ['그 뒤의 1분은 이 장의 것이다', 'pre', ['20261222', '180100', '339'], true],
                ['어제 애프터장의 체결', 'day', ['20261222', '095900', '339'], false],
                ['며칠 전의 같은 시각', 'day', ['20261218', '142100', '339'], false],
            ])('%s', async (_name, kind, row, isOfThis) => {
                state.daytime = { dytm_prpr: '340.4800', dytm_acml_vol: 10 };
                state.minutes = [row];
                const { getExtendedPrice } = await orders();
                const found = await getExtendedPrice('AAPL', session(kind));
                expect(found != null).toBe(isOfThis);
            });

            it('worst: 체결이 한 번도 없거나 시각이나 가격이 깨졌으면 null', async () => {
                state.after = { mkt_aft_prpr: '338.1000', acml_vol: 5200 };
                const { getExtendedPrice } = await orders();
                const broken: Array<typeof state.minutes> = [
                    [],
                    [['', '', '338']],
                    [['20261223', 'x', '338']],
                    [['20261223', '063000', '0.0000']],
                ];
                for (const minutes of broken) {
                    state.minutes = minutes;
                    expect(await getExtendedPrice('AAPL', session('after'))).toBeNull();
                }
            });

            it('현재가가 0으로 오면 분 단위 체결의 가격을 쓴다', async () => {
                state.minutes = [['20261222', '142100', '340.1000']];
                const { getExtendedPrice } = await orders();
                expect((await getExtendedPrice('AAPL', session('day')))?.price).toBe(340.1);
            });

            it('뉴욕 종목은 뉴욕 거래소로 묻는다', async () => {
                state.daytime = { dytm_prpr: '230.10', dytm_acml_vol: 9 };
                state.minutes = [['20261222', '142100', '230.0000']];
                const { getExtendedPrice } = await orders();
                expect((await getExtendedPrice('IBM', session('day')))?.price).toBe(230.1);
            });

            it('worst: 종목을 찾지 못하거나 조회가 실패하면 던진다. 거래 없음과 다르다', async () => {
                const { getExtendedPrice } = await orders();
                await expect(getExtendedPrice('NOPE', session('day'))).rejects.toThrow(
                    'exchange not found',
                );
                state.minutes = [['20261223', '063000', '338.0000']];
                // 200인데 값이 없는 답도 "체결 없음"이 아니다.
                empty('prices/after');
                await expect(getExtendedPrice('AAPL', session('after'))).rejects.toThrow(
                    '값이 없습니다',
                );
                empty('trades/minutes');
                await expect(getExtendedPrice('AAPL', session('pre'))).rejects.toThrow(
                    '값이 없습니다',
                );
                down('trades/minutes');
                await expect(getExtendedPrice('AAPL', session('pre'))).rejects.toThrow('점검');
            });
        });

        describe('정규장 (getRegularQuote)', () => {
            // 2026-12-25에 받은 SQQQ의 답 그대로다. 24일은 조기 마감했다.
            const days: typeof state.days = [
                ['20261224', '38.3910', '38.4800', '37.6340', '38.0900', 18229655],
                ['20261223', '40.2900', '40.5700', '38.5450', '38.6400', 38013015],
                ['20261222', '40.5900', '41.7800', '40.5900', '40.7700', 46558426],
            ];
            const ask = async (now: string, symbol = 'aapl') => {
                vi.setSystemTime(new Date(now));
                const { getRegularQuote } = await orders();
                return getRegularQuote(symbol);
            };
            beforeEach(() => {
                state.days = days;
            });

            it('닫혀 있으면 마지막 정규장의 일봉이다. 시간외 체결을 섞지 않는다', async () => {
                state.minutes = [['20261225', '065900', '38.2450']];
                expect(await ask('2026-12-25T05:37:00Z')).toEqual({
                    price: 38.09,
                    previousClose: 38.64,
                    open: 38.391,
                    dayHigh: 38.48,
                    dayLow: 37.634,
                    volume: 18229655,
                    at: Date.parse('2026-12-24T18:00:00Z'),
                });
                expect(callsTo('/market/v1/overseas/trades/minutes')).toHaveLength(0);
            });

            it('장중이면 현재가다. 오늘 정규장에 체결이 있었다는 것은 분 단위 체결로 안다', async () => {
                state.price = { prpr: '38.3100' };
                state.minutes = [['20261225', '001000', '38.3000']];
                expect(await ask('2026-12-24T15:10:30Z')).toMatchObject({
                    price: 38.31,
                    previousClose: 38.64,
                    open: 38.391,
                    at: Date.parse('2026-12-24T15:09:00Z'),
                });
            });

            it('worst: 개장했는데 오늘 정규장의 체결을 아직 모르면 어제 종가를 어제 시각으로 준다', async () => {
                state.price = { prpr: '38.3700' };
                // 개장 직전 프리장의 1분이다.
                state.minutes = [['20261224', '233000', '38.3620']];
                expect(await ask('2026-12-24T14:30:30Z')).toMatchObject({
                    price: 38.64,
                    previousClose: 40.77,
                    at: Date.parse('2026-12-23T21:00:00Z'),
                });
            });

            it('메리츠에 없는 종목이면 null, 조회 실패나 빈 답은 던진다', async () => {
                expect(await ask('2026-12-25T05:37:00Z', 'NOPE')).toBeNull();
                empty('candles/days');
                await expect(ask('2026-12-25T05:37:00Z')).rejects.toThrow('값이 없습니다');
                down('candles/days');
                await expect(ask('2026-12-25T05:37:00Z')).rejects.toThrow('점검');
            });

            it('worst: 날짜가 깨진 봉은 쓰지 않는다', async () => {
                state.days = [['', '1', '1', '1', '38.0900', 1]];
                expect(await ask('2026-12-25T05:37:00Z')).toBeNull();
            });
        });

        it('종목 이름 (getStockName): 한글 이름이고, 없는 종목이면 null이다', async () => {
            const { getStockName } = await orders();
            expect(await getStockName('AAPL')).toBe('애플');
            expect(await getStockName('NOPE')).toBeNull();
            state.price = { kor_isnm: ' ' };
            expect(await getStockName('AAPL')).toBeNull();
        });
    });

    describe('호가 (getOrderbook)', () => {
        it('거래소 코드를 바꿔 실시간으로 묻고, 가까운 가격부터 정렬한다. 빈 단계는 뺀다', async () => {
            state.book = {
                askp1: '326.6000',
                askp_rsqn1: 120,
                askp2: '326.7000',
                askp_rsqn2: 80,
                bidp1: '326.5000',
                bidp_rsqn1: 200,
                bidp2: '326.4000',
                bidp_rsqn2: 0,
            };
            const { getOrderbook } = await orders();
            expect(await getOrderbook('AAPL')).toEqual({
                asks: [
                    { price: 326.6, quantity: 120 },
                    { price: 326.7, quantity: 80 },
                ],
                bids: [
                    { price: 326.5, quantity: 200 },
                    { price: 326.4, quantity: 0 },
                ],
            });
            const q = new URLSearchParams(callsTo(BOOK)[0]!.query);
            expect(q.get('mrkt_cls_code')).toBe('OQ');
            expect(q.get('dely_rltm_cls_code')).toBe('0');
        });

        it('worst: 전부 0이면(시세 권한 없음) null. 0달러 호가로 답하지 않는다', async () => {
            const { getOrderbook } = await orders();
            expect(await getOrderbook('IBM')).toBeNull();
        });

        it('worst: 없는 종목, 조회 실패는 throw', async () => {
            const { getOrderbook } = await orders();
            await expect(getOrderbook('NOPE')).rejects.toThrow('exchange not found');
            server.use(
                http.get(`${BASE}${BOOK}`, () =>
                    HttpResponse.json({ rsp_cd: '9999', rsp_msg: '점검' }, { status: 500 }),
                ),
            );
            await expect(getOrderbook('AAPL')).rejects.toThrow('점검');
        });
    });

    describe('걸려 있는 주문 (listOpenOrders)', () => {
        const open = async () => (await orders()).listOpenOrders();

        beforeEach(() => vi.useFakeTimers({ now: new Date('2026-12-22T15:00:10+09:00') }));
        afterEach(() => vi.useRealTimers());

        it('종목을 가리지 않고, 메리츠 앱에서 낸 것까지 모두 준다. 끝난 것은 없다', async () => {
            const buy = seedOrder({ symbol: 'KO', exch: 'NY', qty: 7, limit: 62.15 });
            const part = seedOrder({ side: '1', qty: 5, limit: 200 });
            part.fills.push({ qty: 2, price: 200 });
            seedOrder({ fills: [{ qty: 3, price: 10 }] });
            seedOrder({ cancelQty: 3, cancelNo: 990 });
            seedOrder({ stat: '1' });
            expect(await open()).toEqual([
                {
                    orderId: `20261222-${buy.no}`,
                    symbol: 'KO',
                    side: 'BUY',
                    type: 'limit',
                    quantity: 7,
                    filledQuantity: 0,
                    limitPrice: 62.15,
                    orderedAt: new Date('2026-12-22T06:00:10.000Z'),
                },
                expect.objectContaining({
                    orderId: `20261222-${part.no}`,
                    side: 'SELL',
                    quantity: 5,
                    filledQuantity: 2,
                }),
            ]);
            expect(callsTo(TODAY)).toHaveLength(1);
        });

        it('정정한 주문은 새 주문 하나로 보이고, 무엇을 잇는지 말한다', async () => {
            const o = seedOrder({ limit: 150 });
            await (await orders()).modifyOrder(`20261222-${o.no}`, 151);
            expect(await open()).toMatchObject([
                {
                    orderId: `20261222-${o.no + 1}`,
                    limitPrice: 151,
                    amendOf: `20261222-${o.no}`,
                },
            ]);
        });

        it('일부만 취소했으면 남은 수량이다', async () => {
            seedOrder({ qty: 10, limit: 150, cancelQty: 4, cancelNo: 990 });
            expect(await open()).toMatchObject([{ quantity: 6, filledQuantity: 0 }]);
        });

        it.each([
            ['시장가', '1', undefined, 'market', null],
            ['장 시작 지정가', '4', 150, 'LOO', 150],
            ['장 마감 지정가', '5', 150, 'LOC', 150],
            ['장 시작 시장가', '6', undefined, 'MOO', null],
            ['장 마감 시장가', '7', undefined, 'MOC', null],
            ['나눠 내기(지정가)', '8', 150, 'VWAP', 150],
            ['나눠 내기', 'B', undefined, 'TWAP', null],
            // 스펙은 시장가 행의 가격이 0이라고 말하지 않는다.
            ['worst: 가격 칸이 채워진 시장가', '1', 150, 'market', null],
            ['worst: 모르는 방식', 'Z', undefined, 'other', null],
        ])('메리츠 앱에서 낸 방식 그대로다: %s', async (_name, aspr, limit, type, limitPrice) => {
            seedOrder({ aspr, limit });
            expect(await open()).toMatchObject([{ type, limitPrice }]);
        });

        it('취소에는 그 방식의 구분 코드를 그대로 넣는다', async () => {
            const o = seedOrder({ aspr: '5', cls: '32', limit: 150 });
            await (await orders()).cancelOrder(`20261222-${o.no}`);
            expect(callsTo(CANCEL)[0]!.body).toMatchObject({ oder_cls_code: '32' });
            expect(await open()).toEqual([]);
        });

        it('데이장에 낸 주문은 그 조건 그대로 정정한다', async () => {
            const o = seedOrder({ cond: '8', limit: 150 });
            await (await orders()).modifyOrder(`20261222-${o.no}`, 151);
            expect(callsTo(MODIFY)[0]!.body).toMatchObject({ oder_cond_cls_code: '8' });
        });

        it('다른 나라의 주문은 뺀다', async () => {
            seedOrder({ symbol: '7203', market: '05', limit: 100 });
            expect(await open()).toEqual([]);
        });

        it('worst: 거래일이 끝났는데(20:00 ET) 목록에 남아 있는 것은 걸려 있는 것이 아니다', async () => {
            seedOrder({ limit: 150 });
            vi.setSystemTime(new Date('2026-12-22T20:00:00-05:00'));
            expect(await open()).toEqual([]);
        });

        it('worst: 걸려 있는 수량이 0이라고 하면 끝난 것이다', async () => {
            const row = {
                oder_date: '20261222',
                oder_no: 7,
                orgl_oder_no: 0,
                ovrs_stck_symb_iscd: 'AAPL',
                seln_byov_clcd: '2',
                aspr_type_code: '2',
                ovrs_stck_oder_prc: '150',
                odqt: 3,
                cntg_qty: 0,
                oder_rctf_cncl_cls_code: '0',
                ovrs_stck_oder_stat_cls_code: '0',
                oder_exec_ymdh: '2026-12-22 15:00:00',
            };
            const rows = (over: object) =>
                server.use(
                    http.get(`${BASE}${TODAY}`, () =>
                        HttpResponse.json({ data: [{ ...row, ...over }], rsp_cd: '5766' }),
                    ),
                );
            rows({ ncnt_qty: 0 });
            expect(await open()).toEqual([]);
            // 말해 주지 않으면 남은 수량으로 센다. 시각을 못 읽어도 주문은 보여준다.
            rows({ oder_exec_ymdh: '?' });
            expect(await open()).toMatchObject([{ quantity: 3, orderedAt: null }]);
        });

        it('worst: 조회 실패는 throw ("없다"고 답하지 않는다)', async () => {
            server.use(http.get(`${BASE}${TODAY}`, () => HttpResponse.error()));
            vi.useRealTimers();
            await expect(open()).rejects.toThrow();
        });
    });

    describe('메리츠에 맡겨 둔 예약주문 (listReservedOrders)', () => {
        const reserved = (over: Record<string, unknown> = {}) => ({
            rsev_acpt_date: '20261222',
            rsev_acpt_srno: 7,
            ovrs_stck_mrkt_tr_cls_code: '01',
            seln_byov_clcd: '2',
            iscd: 'AAPL.OQ',
            ovrs_stck_symb_iscd: 'AAPL',
            rsev_aspr_tpcd: '1',
            odqt: 3,
            ovrs_stck_oder_prc: 150.5,
            oder_rsev_hour_clcd: '0',
            oder_sta_date: '20261223',
            oder_fin_date: '20261223',
            acml_cntg_qty: 0,
            ...over,
        });

        it('아직 나가지 않은 것만 물어, 언제 나가는지까지 준다', async () => {
            state.reserved = [
                reserved(),
                reserved({
                    rsev_acpt_srno: 8,
                    seln_byov_clcd: '1',
                    rsev_aspr_tpcd: '2',
                    acml_cntg_qty: 1,
                    oder_rsev_hour_clcd: '1',
                    oder_fin_date: '20261231',
                }),
            ];
            expect(await (await orders()).listReservedOrders()).toEqual([
                {
                    id: '20261222-7',
                    symbol: 'AAPL',
                    side: 'BUY',
                    type: 'limit',
                    quantity: 3,
                    filledQuantity: 0,
                    limitPrice: 150.5,
                    from: '2026-12-23',
                    to: '2026-12-23',
                    at: 'open',
                },
                {
                    id: '20261222-8',
                    symbol: 'AAPL',
                    side: 'SELL',
                    type: 'market',
                    quantity: 3,
                    filledQuantity: 1,
                    limitPrice: null,
                    from: '2026-12-23',
                    to: '2026-12-31',
                    at: 'close-10',
                },
            ]);
            const query = new URLSearchParams(
                callsTo('/trading/v1/overseas/reserved-orders')[0]!.query,
            );
            expect(query.get('iqry_idnt_clcd')).toBe('2');
            expect(query.get('seln_byov_clcd')).toBe('0');
        });

        it('edge: 다른 나라의 것과 읽을 수 없는 행은 뺀다. 나가는 때를 모르면 모른다고 한다', async () => {
            state.reserved = [
                reserved({ ovrs_stck_mrkt_tr_cls_code: '05' }),
                reserved({ odqt: '' }),
                reserved({ ovrs_stck_symb_iscd: '' }),
                reserved({ rsev_acpt_srno: 9, oder_rsev_hour_clcd: 'Z', rsev_aspr_tpcd: '5' }),
                reserved({ rsev_acpt_srno: 10, rsev_aspr_tpcd: undefined }),
            ];
            expect(await (await orders()).listReservedOrders()).toMatchObject([
                { id: '20261222-9', at: null, type: 'LOC' },
                { id: '20261222-10', type: 'other', limitPrice: null },
            ]);
        });

        it('없으면 빈 목록, 조회 실패는 throw', async () => {
            const { listReservedOrders } = await orders();
            expect(await listReservedOrders()).toEqual([]);
            server.use(
                http.get(`${BASE}/trading/v1/overseas/reserved-orders`, () =>
                    HttpResponse.json({ rsp_cd: '9999', rsp_msg: '점검' }, { status: 500 }),
                ),
            );
            await expect(listReservedOrders()).rejects.toThrow('점검');
        });
    });

    it('listBrokerOrders: 정정으로 생긴 주문은 표시해 준다 (봇은 정정하지 않으므로 봇의 주문일 수 없다)', async () => {
        const o = seedOrder({ limit: 150 });
        const amended = seedOrder({ limit: 151, amendOf: o.no });
        const { listBrokerOrders } = await orders();
        const rows = await listBrokerOrders('AAPL', '2026-12-22', '2026-12-22');
        expect(rows.map((r) => [r.orderId, r.amended])).toEqual([
            [`20261222-${o.no}`, false],
            [`20261222-${amended.no}`, true],
        ]);
    });

    it('listBrokerOrders: 시작일을 하루 앞당겨 조회하고 종목, 방향, 수량, KST 시각을 정규화한다', async () => {
        seedOrder({
            date: '20261221',
            symbol: 'AAPL',
            side: '1',
            qty: 4,
            fills: [{ qty: 4, price: 9 }],
        });
        seedOrder({
            date: '20261222',
            symbol: 'AAPL',
            side: '2',
            qty: 2,
            limit: 95.5,
            cancelQty: 2,
            cancelNo: 900,
        });
        seedOrder({ date: '20261222', symbol: 'MSFT', qty: 1 });
        const { listBrokerOrders } = await orders();
        const rows = await listBrokerOrders('aapl', '2026-12-22', '2026-12-23');
        expect(callsTo(HISTORY)[0]!.query).toContain(
            'oder_sta_date=20261221&oder_fin_date=20261223',
        );
        expect(rows).toEqual([
            {
                orderId: '20261221-100',
                symbol: 'AAPL',
                side: 'SELL',
                quantity: 4,
                limitPrice: null,
                filledQuantity: 4,
                avgFilledPrice: 9,
                status: 'FILLED',
                orderedAt: new Date('2026-12-22T06:00:10.000Z'), // 2026-12-22 15:00:10 KST
                filledAt: new Date('2026-12-22T06:00:10.000Z'),
                amended: false,
            },
            expect.objectContaining({
                orderId: '20261222-101',
                side: 'BUY',
                limitPrice: 95.5,
                filledQuantity: 0,
                avgFilledPrice: null,
                filledAt: null,
                status: 'CANCELED',
            }),
        ]);
    });

    it('worst: listBrokerOrders: 그 종목에 시각을 못 읽는 행이 있으면 throw (빼고 "없다"고 답하지 않는다)', async () => {
        seedOrder({ symbol: 'MSFT', time: '' }); // 다른 종목의 깨진 행은 상관없다
        const { listBrokerOrders } = await orders();
        await expect(listBrokerOrders('AAPL', '2026-12-22', '2026-12-22')).resolves.toEqual([]);
        seedOrder({ symbol: 'AAPL', time: 'garbage' });
        await expect(listBrokerOrders('AAPL', '2026-12-22', '2026-12-22')).rejects.toThrow(
            'unreadable oder_exec_ymdh',
        );
    });

    it('listBrokerOrders: 30건이 넘으면 연속조회로 모두 본다, 없으면 빈 배열', async () => {
        const { listBrokerOrders } = await orders();
        expect(await listBrokerOrders('AAPL', '2026-12-22', '2026-12-22')).toEqual([]);
        for (let i = 0; i < 40; i++) seedOrder({ qty: 1 });
        expect(await listBrokerOrders('AAPL', '2026-12-22', '2026-12-22')).toHaveLength(40);
    });

    it('worst: listBrokerOrders 조회 실패는 throw ("없다"고 답하지 않는다)', async () => {
        server.use(
            http.get(`${BASE}${HISTORY}`, () =>
                HttpResponse.json({ rsp_cd: '3174', rsp_msg: '기간 오류' }, { status: 500 }),
            ),
        );
        const { listBrokerOrders } = await orders();
        await expect(listBrokerOrders('AAPL', '2026-12-22', '2026-12-22')).rejects.toMatchObject({
            code: '3174',
        });
    });
});
