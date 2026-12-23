import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { currentBroker } from '../../../lib/broker-context';

const mockGetDb = vi.fn();
vi.mock('../../_lib/db', () => ({ getDb: () => mockGetDb() }));

const mockIsAuthenticated = vi.fn();
vi.mock('../../_lib/auth', () => ({ isAuthenticated: () => mockIsAuthenticated() }));

const q = {
    getConfigValue: vi.fn(),
    getPendingSubmittedOrders: vi.fn(),
    getNeedsReviewSymbols: vi.fn(),
    getOpenPositions: vi.fn(),
    getBotManagedSymbols: vi.fn(),
    startCronRun: vi.fn(),
    finishCronRun: vi.fn(),
};
vi.mock('../../../lib/db/queries', () => ({
    getConfigValue: (...a: unknown[]) => q.getConfigValue(...a),
    getPendingSubmittedOrders: (...a: unknown[]) => q.getPendingSubmittedOrders(...a),
    getNeedsReviewSymbols: (...a: unknown[]) => q.getNeedsReviewSymbols(...a),
    getOpenPositions: (...a: unknown[]) => q.getOpenPositions(...a),
    getBotManagedSymbols: (...a: unknown[]) => q.getBotManagedSymbols(...a),
    startCronRun: (...a: unknown[]) => q.startCronRun(...a),
    finishCronRun: (...a: unknown[]) => q.finishCronRun(...a),
}));

const mockApply = vi.fn();
vi.mock('../../../lib/db/holdings-sync', async (orig) => {
    const real = await orig<typeof import('../../../lib/db/holdings-sync')>();
    return { ...real, applyHoldingsSync: (...a: unknown[]) => mockApply(...a) };
});

const mockManualNet = vi.fn();
vi.mock('../../../lib/db/manual-orders', () => ({
    getManualNetBySymbol: () => mockManualNet() ?? Promise.resolve(new Map()),
}));
const mockRefresh = vi.fn();
vi.mock('../../_lib/manual-orders', () => ({
    refreshManualOrders: (...a: unknown[]) => mockRefresh(...a) ?? Promise.resolve(new Set()),
    claimsSince: () => new Date(Date.now() - 7 * 86_400_000),
}));

// 분할은 실제 DB로 따로 본다(`api/__tests__/stock-splits.integration.test.ts`).
vi.mock('../../_lib/stock-splits', () => ({ settleSplitsByHoldings: async () => new Set() }));

const mockGetHoldings = vi.fn();
vi.mock('../../../lib/trading/account', () => ({ getHoldings: () => mockGetHoldings() }));

const mockAcquire = vi.fn();
const mockRelease = vi.fn();
vi.mock('../../../lib/lock', () => ({
    acquireLockDetailed: (...a: unknown[]) => mockAcquire(...a),
    releaseLock: (...a: unknown[]) => mockRelease(...a),
}));

import { GET, POST } from '../sync';
import { HoldingsSyncConflictError } from '../../../lib/db/holdings-sync';

const db = { fake: 'db' };
const holding = (symbol: string, quantity: number, avgPrice: number) => ({
    symbol,
    quantity,
    avgPrice,
    currentPrice: avgPrice,
    pnl: 0,
    currency: 'USD',
    marketCountry: 'US',
});

function req(method: string, body?: unknown): Request {
    return new Request('http://localhost/api/positions/sync', {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
}

async function previewHash(): Promise<string> {
    const res = await GET(req('GET'));
    return ((await res.json()) as { hash: string }).hash;
}

beforeEach(() => {
    vi.clearAllMocks();
    mockGetDb.mockReturnValue(db);
    mockIsAuthenticated.mockResolvedValue(true);
    q.getConfigValue.mockResolvedValue('auto');
    q.getPendingSubmittedOrders.mockResolvedValue([]);
    q.getNeedsReviewSymbols.mockResolvedValue([]);
    q.getOpenPositions.mockResolvedValue([
        { id: 1, symbol: 'AAPL', quantity: 5, avgPrice: '189.50' },
    ]);
    q.getBotManagedSymbols.mockResolvedValue(new Set(['AAPL', 'AMD']));
    q.startCronRun.mockResolvedValue(undefined);
    q.finishCronRun.mockResolvedValue(undefined);
    mockGetHoldings.mockResolvedValue([holding('AAPL', 6, 188), holding('QQQM', 10, 200)]);
    mockAcquire.mockResolvedValue({ token: 't' });
    mockRelease.mockResolvedValue(undefined);
    mockApply.mockResolvedValue({ applied: 1 });
});

describe('GET /api/positions/sync', () => {
    it('403 when not authenticated', async () => {
        mockIsAuthenticated.mockResolvedValue(false);
        expect((await GET(req('GET'))).status).toBe(403);
    });

    it('405 on other methods', async () => {
        expect((await GET(req('DELETE'))).status).toBe(405);
    });

    it('returns the diff and a hash, ignoring unmanaged holdings', async () => {
        const res = await GET(req('GET'));
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.blockedBy).toBeNull();
        expect(body.items).toHaveLength(1);
        expect(body.items[0]).toMatchObject({ action: 'update', symbol: 'AAPL' });
        expect(typeof body.hash).toBe('string');
    });

    it('앱에서 수동으로 산 주식은 봇 포지션에 흡수하지 않는다', async () => {
        // 기본 픽스처: 브로커 AAPL 수량이 봇 포지션보다 많다 → update. 그 차이가 수동 몫이면 바꿀 것이 없다.
        const first = (await (await GET(req('GET'))).json()).items[0];
        mockManualNet.mockResolvedValueOnce(
            new Map([['AAPL', first.broker.quantity - first.db.quantity]]),
        );
        const body = await (await GET(req('GET'))).json();
        expect(body.items.filter((i: { symbol: string }) => i.symbol === 'AAPL')).toEqual([]);
    });

    it('worst: 수동 주문의 체결 여부를 모르는 종목은 고치지 않는다. 그 차이가 수동으로 산 주식일 수 있다', async () => {
        const hash = await previewHash();
        mockRefresh.mockResolvedValue(new Set(['AAPL']));
        const res = await GET(req('GET'));
        expect(res.status).toBe(502);
        expect((await res.json()).error).toContain('AAPL 수동 주문의 체결 여부');
        expect((await POST(req('POST', { hash }))).status).toBe(502);
        expect(mockApply).not.toHaveBeenCalled();
        // 크론 락(120초)을 잡고 있는 동안 도는 일이라 시간을 정해 둔다.
        expect(mockRefresh.mock.lastCall?.[1].budgetMs).toBeLessThan(120_000);
        // 차이가 없는 종목이면 막지 않는다.
        mockRefresh.mockResolvedValue(new Set(['TSLA']));
        expect((await GET(req('GET'))).status).toBe(200);
        mockRefresh.mockReset();
    });

    it('does not call the broker in dry_run', async () => {
        q.getConfigValue.mockResolvedValue(null);
        const body = await (await GET(req('GET'))).json();
        expect(body).toMatchObject({
            mode: 'dry_run',
            blockedBy: 'dry_run',
            items: [],
            hash: null,
        });
        expect(mockGetHoldings).not.toHaveBeenCalled();
    });

    it('reports in-flight and needs_review symbols as blocking', async () => {
        q.getPendingSubmittedOrders.mockResolvedValue([{ symbol: 'NVDA' }, { symbol: 'AMD' }]);
        q.getNeedsReviewSymbols.mockResolvedValue(['AMD', 'ARM']);
        const body = await (await GET(req('GET'))).json();
        expect(body.blockedBy).toBe('orders_in_flight');
        expect(body.blockingSymbols).toEqual(['AMD', 'ARM', 'NVDA']);
        expect(body.items).toHaveLength(1);
    });

    it('502 when broker holdings are unavailable', async () => {
        mockGetHoldings.mockRejectedValue(new Error('403 access_denied'));
        const res = await GET(req('GET'));
        expect(res.status).toBe(502);
        expect((await res.json()).error).toContain('403 access_denied');
    });

    it('502 with a non-Error rejection', async () => {
        mockGetHoldings.mockRejectedValue('down');
        expect((await GET(req('GET'))).status).toBe(502);
    });
});

describe('POST /api/positions/sync', () => {
    it('400 without a hash', async () => {
        expect((await POST(req('POST', {}))).status).toBe(400);
        expect(mockAcquire).not.toHaveBeenCalled();
    });

    it('400 with an unparseable body', async () => {
        const r = new Request('http://localhost/api/positions/sync', { method: 'POST', body: 'x' });
        expect((await POST(r)).status).toBe(400);
    });

    it('applies when the hash matches and writes an audit row', async () => {
        const hash = await previewHash();
        const res = await POST(req('POST', { hash }));
        expect(res.status).toBe(200);
        expect((await res.json()).applied).toBe(1);
        expect(mockApply).toHaveBeenCalledWith(db, [expect.objectContaining({ symbol: 'AAPL' })]);
        expect(q.startCronRun).toHaveBeenCalledWith(
            db,
            expect.objectContaining({ cronType: 'holdings_sync' }),
        );
        expect(q.finishCronRun).toHaveBeenCalledWith(
            db,
            expect.stringMatching(/^holdings_sync-/),
            expect.objectContaining({
                status: 'completed',
                summary: expect.objectContaining({ applied: 1 }),
            }),
        );
        expect(mockRelease).toHaveBeenCalledTimes(2);
    });

    it('409 when the broker changed after the preview', async () => {
        const hash = await previewHash();
        mockGetHoldings.mockResolvedValue([holding('AAPL', 7, 188)]);
        const res = await POST(req('POST', { hash }));
        expect(res.status).toBe(409);
        expect(mockApply).not.toHaveBeenCalled();
    });

    it('returns applied 0 without an audit row when already in sync', async () => {
        mockGetHoldings.mockResolvedValue([holding('AAPL', 5, 189.5)]);
        const hash = await previewHash();
        const body = await (await POST(req('POST', { hash }))).json();
        expect(body.applied).toBe(0);
        expect(q.startCronRun).not.toHaveBeenCalled();
    });

    it('409 when the execute lock is held', async () => {
        mockAcquire.mockResolvedValueOnce({ token: null, reason: 'contended' });
        expect((await POST(req('POST', { hash: 'x' }))).status).toBe(409);
        expect(mockRelease).not.toHaveBeenCalled();
    });

    it('409 when the reconcile lock is held, releasing the execute lock', async () => {
        mockAcquire
            .mockResolvedValueOnce({ token: 'e' })
            .mockResolvedValueOnce({ token: null, reason: 'contended' });
        expect((await POST(req('POST', { hash: 'x' }))).status).toBe(409);
        expect(mockRelease).toHaveBeenCalledWith('cron:execute:lock:toss', 'e');
    });

    it('409 in dry_run', async () => {
        q.getConfigValue.mockResolvedValue('dry_run');
        const res = await POST(req('POST', { hash: 'x' }));
        expect(res.status).toBe(409);
        expect((await res.json()).blockedBy).toBe('dry_run');
    });

    it('409 with orders in flight, read after taking the locks', async () => {
        const hash = await previewHash();
        q.getPendingSubmittedOrders.mockResolvedValue([{ symbol: 'AAPL' }]);
        const res = await POST(req('POST', { hash }));
        expect(res.status).toBe(409);
        expect((await res.json()).error).toContain('AAPL');
        expect(mockApply).not.toHaveBeenCalled();
        expect(mockRelease).toHaveBeenCalledTimes(2);
    });

    it('502 when the broker fails on apply', async () => {
        const hash = await previewHash();
        mockGetHoldings.mockRejectedValue(new Error('timeout'));
        expect((await POST(req('POST', { hash }))).status).toBe(502);
    });

    it('409 and an error audit row on a ledger conflict', async () => {
        const hash = await previewHash();
        mockApply.mockRejectedValue(new HoldingsSyncConflictError('AAPL'));
        const res = await POST(req('POST', { hash }));
        expect(res.status).toBe(409);
        expect(q.finishCronRun).toHaveBeenCalledWith(
            db,
            expect.any(String),
            expect.objectContaining({ status: 'error' }),
        );
    });

    it('rethrows unexpected apply errors after recording them, still releasing locks', async () => {
        const hash = await previewHash();
        mockApply.mockRejectedValue(new Error('db down'));
        q.finishCronRun.mockRejectedValue(new Error('audit down'));
        await expect(POST(req('POST', { hash }))).rejects.toThrow('db down');
        expect(mockRelease).toHaveBeenCalledTimes(2);
    });

    it('records a non-Error apply failure', async () => {
        const hash = await previewHash();
        mockApply.mockRejectedValue('weird');
        await expect(POST(req('POST', { hash }))).rejects.toBe('weird');
        expect(q.finishCronRun).toHaveBeenCalledWith(
            db,
            expect.any(String),
            expect.objectContaining({ error: 'weird' }),
        );
    });
});

describe('계좌 지정 (?broker=)', () => {
    afterEach(() => {
        delete process.env.BROKER;
    });
    const at = (method: string, broker: string, body?: unknown) =>
        new Request(`https://example.com/api/positions/sync?broker=${broker}`, {
            method,
            headers: { 'Content-Type': 'application/json' },
            body: body === undefined ? undefined : JSON.stringify(body),
        });

    it('그 계좌의 컨텍스트에서 브로커를 읽고, 그 계좌의 크론 락을 잡는다', async () => {
        process.env.BROKER = 'toss,meritz';
        const seen: Array<string | undefined> = [];
        mockGetHoldings.mockImplementation(async () => {
            seen.push(currentBroker());
            return [holding('AAPL', 6, 188)];
        });
        const hash = ((await (await GET(at('GET', 'meritz'))).json()) as { hash: string }).hash;
        expect((await POST(at('POST', 'meritz', { hash }))).status).toBe(200);
        expect(seen).toEqual(['meritz', 'meritz']);
        expect(mockAcquire.mock.calls.map((c) => c[0])).toEqual([
            'cron:execute:lock:meritz',
            'cron:reconcile:lock:meritz',
        ]);
    });

    it('502 문구에 계좌 이름이 실린다', async () => {
        process.env.BROKER = 'toss,meritz';
        mockGetHoldings.mockRejectedValue(new Error('down'));
        const res = await GET(at('GET', 'meritz'));
        expect(res.status).toBe(502);
        expect((await res.json()).error).toBe('브로커(meritz) 보유 조회 실패: down');
    });

    it('worst: 설정되지 않은 계좌는 400: 브로커도 락도 건드리지 않는다', async () => {
        process.env.BROKER = 'toss';
        for (const broker of ['meritz', 'nope']) {
            const res = await POST(at('POST', broker, { hash: 'x' }));
            expect(res.status).toBe(400);
        }
        expect(mockGetHoldings).not.toHaveBeenCalled();
        expect(mockAcquire).not.toHaveBeenCalled();
    });
});
