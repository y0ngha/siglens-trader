// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ auth: vi.fn(), book: vi.fn() }));
vi.mock('../_lib/auth', () => ({ isAuthenticated: () => m.auth() }));
vi.mock('../../lib/trading/orders', () => ({ getOrderbook: (...a: unknown[]) => m.book(...a) }));

const levels = (from: number, step: number, n = 12) =>
    Array.from({ length: n }, (_, i) => ({ price: from + i * step, quantity: 100 + i }));
const BOOK = { asks: levels(101, 1), bids: levels(100, -1) };

let GET: (req: Request) => Promise<Response>;
let currentBroker: () => string | undefined;
const get = (query = '?symbol=aapl&broker=meritz', init?: RequestInit) =>
    GET(new Request(`http://localhost/api/orderbook${query}`, init));

beforeEach(async () => {
    vi.resetModules(); // 1초 캐시는 모듈 상태다
    vi.resetAllMocks();
    vi.useRealTimers();
    process.env.BROKER = 'toss,meritz,paper';
    m.auth.mockResolvedValue(true);
    m.book.mockResolvedValue(BOOK);
    ({ GET } = await import('../orderbook'));
    // 모듈을 다시 읽었으니 계좌 컨텍스트도 핸들러와 같은 인스턴스를 봐야 한다.
    ({ currentBroker } = await import('../../lib/broker-context'));
});

describe('GET /api/orderbook', () => {
    it('403 / 405 / 400', async () => {
        m.auth.mockResolvedValueOnce(false);
        expect((await get()).status).toBe(403);
        expect((await get(undefined, { method: 'POST' })).status).toBe(405);
        expect((await get('')).status).toBe(400);
        expect((await get('?symbol=a%20b')).status).toBe(400);
        expect((await get('?symbol=AAPL&broker=kiwoom')).status).toBe(400);
    });

    it('고른 계좌에서 10단계를 준다', async () => {
        const asked: unknown[] = [];
        m.book.mockImplementation(async () => {
            asked.push(currentBroker());
            return BOOK;
        });
        const body = await (await get()).json();
        expect(asked).toEqual(['meritz']);
        expect(body).toMatchObject({ symbol: 'AAPL', source: 'meritz' });
        expect(body.asks).toHaveLength(10);
        expect(body.asks[0]).toEqual({ price: 101, quantity: 100 });
        expect(body.bids[0].price).toBe(100);
    });

    it('계좌를 안 보내면 첫 번째 계좌', async () => {
        expect(await (await get('?symbol=AAPL')).json()).toMatchObject({ source: 'toss' });
    });

    it.each([
        ['호가가 없는 계좌(null)', async () => null],
        ['빈 호가', async () => ({ asks: [], bids: [] })],
        ['조회 실패', async () => Promise.reject(new Error('권한 없음'))],
    ])('고른 계좌가 줄 수 없으면 다른 계좌에 묻는다: %s', async (_name, first) => {
        m.book.mockImplementationOnce(first);
        const body = await (await get('?symbol=AAPL&broker=paper')).json();
        expect(body.source).toBe('toss');
        expect(m.book).toHaveBeenCalledTimes(2);
    });

    it('호가를 줄 계좌가 없으면 source가 null이고 목록이 빈다 (오류가 아니다)', async () => {
        m.book.mockResolvedValue(null);
        const res = await get();
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ symbol: 'AAPL', source: null, asks: [], bids: [] });
    });

    it('worst: 아무도 못 줬는데 실패한 계좌가 있으면 502. "호가 없음"과 구분한다', async () => {
        m.book.mockResolvedValue(null).mockRejectedValueOnce(new Error('toss 503'));
        const res = await get('?symbol=AAPL&broker=toss');
        expect(res.status).toBe(502);
        expect((await res.json()).error).toBe('호가 조회 실패: toss 503');
        // 실패는 돌려쓰지 않는다: 바로 다시 물으면 다시 조회한다.
        m.book.mockResolvedValue(BOOK);
        expect((await get('?symbol=AAPL&broker=toss')).status).toBe(200);
    });

    it('같은 종목을 1초 안에 다시 물으면 돌려쓴다', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        await Promise.all([get(), get()]);
        expect(m.book).toHaveBeenCalledTimes(1);
        await get('?symbol=MSFT&broker=meritz');
        expect(m.book).toHaveBeenCalledTimes(2);
        vi.setSystemTime(Date.now() + 1001);
        await get();
        expect(m.book).toHaveBeenCalledTimes(3);
    });
});
