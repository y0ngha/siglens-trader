import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
    auth: vi.fn(),
    session: vi.fn(),
    config: vi.fn(),
    watchlist: vi.fn(),
    recent: vi.fn(),
    /** 저장된 분석. `recent`의 기본 구현이 종류, 시간축, 시각으로 거른다. */
    rows: [] as Array<{ type: string; timeframe: string; analyzedAt: Date }>,
    save: vi.fn(),
    run: vi.fn(),
    runNews: vi.fn(),
}));

vi.mock('../../_lib/auth', () => ({
    isAuthenticated: () => m.auth(),
    getSessionUser: () => m.session(),
}));
vi.mock('../../_lib/db', () => ({ getDb: () => ({ fake: 'db' }) }));
vi.mock('../../../lib/db/queries', () => ({
    getAnalysisConfig: (...a: unknown[]) => m.config(...a),
    getEnabledWatchlist: (...a: unknown[]) => m.watchlist(...a),
    getRecentAnalysisResults: (...a: unknown[]) => m.recent(...a),
    saveAnalysisResult: (...a: unknown[]) => m.save(...a),
    getNewsCards: vi.fn(),
    upsertNewsCards: vi.fn(),
}));
vi.mock('../../../lib/analysis/run-news', () => ({
    runNewsAnalysis: (...a: unknown[]) => m.runNews(...a),
}));
vi.mock('../../../lib/analysis/run-technical', () => ({
    runTechnicalAnalysis: (...a: unknown[]) => m.run(...a),
}));

vi.mock('../../_lib/extended-bars', () => ({ extendedBarsProvider: 'extended bars' }));

import { GET, POST } from '../trigger';

const post = (body: unknown) =>
    POST(
        new Request('https://example.com/api/analysis/trigger', {
            method: 'POST',
            body: typeof body === 'string' ? body : JSON.stringify(body),
        }),
    );
const status = async (symbol: string) =>
    (await GET(new Request(`https://example.com/api/analysis/trigger?symbol=${symbol}`))).json();
/** 백그라운드 분석이 끝날 때까지 기다린다. */
const settled = async (symbol: string) => {
    for (let i = 0; i < 50; i++) {
        const s = await status(symbol);
        if (s.status === 'idle') return s;
        await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error('분석이 끝나지 않았다');
};

beforeEach(() => {
    vi.resetAllMocks();
    m.auth.mockResolvedValue(true);
    m.session.mockResolvedValue({ id: 'user-1', email: 'op@example.test', name: null });
    m.config.mockResolvedValue({ enabled: true, modelId: 'claude-x', useByok: false });
    m.watchlist.mockResolvedValue([{ symbol: 'AAPL', companyName: 'Apple Inc' }]);
    m.rows = [];
    m.recent.mockImplementation(
        async (_db: unknown, p: { type: string; timeframe: string; since: Date }) =>
            m.rows.filter(
                (r) => r.type === p.type && r.timeframe === p.timeframe && r.analyzedAt >= p.since,
            ),
    );
    m.run.mockResolvedValue({ status: 'done', result: { summary: 'ok' } });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
});

describe('/api/analysis/trigger', () => {
    it('403 / 405 / 400', async () => {
        m.auth.mockResolvedValueOnce(false);
        expect((await post({ symbol: 'AAPL' })).status).toBe(403);
        m.auth.mockResolvedValueOnce(false);
        expect(
            (await GET(new Request('https://example.com/api/analysis/trigger?symbol=AAPL'))).status,
        ).toBe(403);
        expect(
            (await POST(new Request('https://example.com/api/analysis/trigger', { method: 'PUT' })))
                .status,
        ).toBe(405);
        const bad = await post('not json');
        expect(bad.status).toBe(400);
        expect((await bad.json()).error).toBe('Invalid JSON');
        for (const body of [{}, { symbol: 123 }]) {
            const res = await post(body);
            expect(res.status).toBe(400);
            expect((await res.json()).error).toBe('Missing symbol');
        }
        expect((await post({ symbol: 'a b;' })).status).toBe(400);
        expect(
            (await GET(new Request('https://example.com/api/analysis/trigger?symbol=%20'))).status,
        ).toBe(400);
        expect((await GET(new Request('https://example.com/api/analysis/trigger'))).status).toBe(
            400,
        );
        expect(m.run).not.toHaveBeenCalled();
    });

    it('일봉 분석을 회사명과 함께 돌려 저장한다. 요청은 기다리지 않는다(202)', async () => {
        const res = await post({ symbol: ' aapl ' });
        expect(res.status).toBe(202);
        expect(await res.json()).toEqual({ status: 'running' });
        expect(await settled('AAPL')).toEqual({ status: 'idle', error: null });
        expect(m.run.mock.calls[0][0]).toMatchObject({
            symbol: 'AAPL',
            companyName: 'Apple Inc',
            modelId: 'claude-x',
            userApiKey: undefined,
            // 분석은 요청한 회원(로그인한 운영자)으로 나간다.
            userId: 'user-1',
            timeframe: '1Day',
        });
        expect(m.save.mock.calls[0][1]).toMatchObject({
            symbol: 'AAPL',
            analysisType: 'technical',
            result: { summary: 'ok' },
            modelId: 'claude-x',
            timeframe: '1Day',
        });
    });

    it('감시 종목이 아니면 종목 코드를 이름으로 쓰고, BYOK면 키를 넘긴다', async () => {
        process.env.ANTHROPIC_API_KEY = 'k-test';
        m.config.mockResolvedValue({ enabled: true, modelId: 'claude-x', useByok: true });
        await post({ symbol: 'NVDA' });
        await settled('NVDA');
        expect(m.run.mock.calls[0][0]).toMatchObject({ companyName: 'NVDA', userApiKey: 'k-test' });
        // 세션이 없는 로그인(Access JWT·개발 우회)이면 익명으로 나간다.
        m.session.mockResolvedValue(null);
        await post({ symbol: 'ARM' });
        await settled('ARM');
        expect(m.run.mock.calls[1][0].userId).toBeNull();
        delete process.env.ANTHROPIC_API_KEY;
    });

    it('돌고 있는 종목을 또 누르면 새로 돌리지 않는다', async () => {
        let finish!: (v: unknown) => void;
        m.run.mockReturnValue(new Promise((r) => (finish = r)));
        expect((await post({ symbol: 'TSLA' })).status).toBe(202);
        expect((await post({ symbol: 'TSLA' })).status).toBe(202);
        expect(await status('TSLA')).toEqual({ status: 'running', error: null });
        // run()은 감시 종목 조회 뒤에 러너를 부른다
        await vi.waitFor(() => expect(m.run).toHaveBeenCalledTimes(1));
        finish({ status: 'cached', result: {} });
        await settled('TSLA');
        expect(m.save).toHaveBeenCalledTimes(1);
    });

    it('같은 종목의 요청 둘이 동시에 와도 한 번만 돌린다. 거절된 요청은 자리를 남기지 않는다', async () => {
        const [a, b] = await Promise.all([post({ symbol: 'QQQ' }), post({ symbol: 'QQQ' })]);
        expect([a.status, b.status]).toEqual([202, 202]);
        await settled('QQQ');
        expect(m.run).toHaveBeenCalledTimes(1);

        // 꺼져 있어 거절된 요청이 "돌고 있음"으로 남으면 그 종목은 영영 막힌다.
        m.config.mockResolvedValueOnce({ enabled: false, modelId: 'claude-x', useByok: false });
        expect((await post({ symbol: 'IWM' })).status).toBe(409);
        expect(await status('IWM')).toEqual({ status: 'idle', error: null });
        m.recent.mockRejectedValueOnce(new Error('db down'));
        await expect(post({ symbol: 'IWM' })).rejects.toThrow('db down');
        expect(await status('IWM')).toEqual({ status: 'idle', error: null });
    });

    it('동시에 둘까지만 돈다', async () => {
        const finish: Array<(v: unknown) => void> = [];
        m.run.mockImplementation(() => new Promise((r) => finish.push(r)));
        await post({ symbol: 'AA' });
        await post({ symbol: 'BB' });
        const third = await post({ symbol: 'CC' });
        expect(third.status).toBe(429);
        await vi.waitFor(() => expect(finish).toHaveLength(2));
        finish.forEach((f) => f({ status: 'done', result: {} }));
        await settled('AA');
        await settled('BB');
    });

    it('30분 안에 받은 일봉 분석이 있으면 다시 돌리지 않는다. 다른 시간축, 오래된 분석은 돌린다', async () => {
        const saved = (timeframe: string, minutesAgo = 0) => ({
            type: 'technical',
            timeframe,
            analyzedAt: new Date(Date.now() - minutesAgo * 60_000),
        });
        // 그 뒤에 다른 시간축을 받았어도 일봉은 방금 받은 것이다.
        m.rows = [saved('5Min'), saved('1Day', 29)];
        const fresh = await post({ symbol: 'AAPL' });
        expect(fresh.status).toBe(200);
        expect(await fresh.json()).toEqual({ status: 'fresh' });
        expect(m.run).not.toHaveBeenCalled();

        m.rows = [saved('1Hour')];
        expect((await post({ symbol: 'AAPL' })).status).toBe(202);
        await settled('AAPL');
        m.rows = [saved('1Day', 31)];
        expect((await post({ symbol: 'AAPL' })).status).toBe(202);
        await settled('AAPL');
        expect(m.run).toHaveBeenCalledTimes(2);
    });

    describe('시간축', () => {
        const statusOf = async (symbol: string, timeframe: string) =>
            (
                await GET(
                    new Request(
                        `https://example.com/api/analysis/trigger?symbol=${symbol}&timeframe=${timeframe}`,
                    ),
                )
            ).json();

        it('고른 시간축으로 돌려 그 시간축으로 저장한다', async () => {
            expect((await post({ symbol: 'AAPL', timeframe: '15Min' })).status).toBe(202);
            for (let i = 0; i < 50 && (await statusOf('AAPL', '15Min')).status !== 'idle'; i++) {
                await new Promise((r) => setTimeout(r, 5));
            }
            expect(m.run.mock.calls[0][0]).toMatchObject({ symbol: 'AAPL', timeframe: '15Min' });
            expect(m.save.mock.calls[0][1]).toMatchObject({ timeframe: '15Min' });
        });

        it.each([['1Month'], [5], [''], [null]])('모르는 시간축 %j은 400', async (timeframe) => {
            const res = await post({ symbol: 'AAPL', timeframe });
            // null은 "안 보냄"과 같다: 일봉으로 돈다.
            if (timeframe === null) {
                expect(res.status).toBe(202);
                await settled('AAPL');
                return;
            }
            expect(res.status).toBe(400);
            expect((await res.json()).error).toBe('시간축을 확인하세요.');
            expect(m.run).not.toHaveBeenCalled();
        });

        it('진행 상태와 방금 받은 분석은 시간축마다 따로 본다', async () => {
            let release!: () => void;
            m.run.mockImplementationOnce(
                () =>
                    new Promise((resolve) => {
                        release = () => resolve({ status: 'done', result: {} });
                    }),
            );
            await post({ symbol: 'AAPL', timeframe: '1Hour' });
            expect((await statusOf('AAPL', '1Hour')).status).toBe('running');
            // 같은 종목의 다른 시간축은 돌고 있지 않다.
            expect((await status('AAPL')).status).toBe('idle');
            release();
            for (let i = 0; i < 50 && (await statusOf('AAPL', '1Hour')).status !== 'idle'; i++) {
                await new Promise((r) => setTimeout(r, 5));
            }

            // 일봉 분석을 방금 받았어도 1시간봉은 새로 돌린다. 1시간봉을 방금 받았으면 돌리지 않는다.
            m.rows = [{ type: 'technical', timeframe: '1Day', analyzedAt: new Date() }];
            expect((await post({ symbol: 'AAPL', timeframe: '1Hour' })).status).toBe(202);
            for (let i = 0; i < 50 && (await statusOf('AAPL', '1Hour')).status !== 'idle'; i++) {
                await new Promise((r) => setTimeout(r, 5));
            }
            m.rows = [{ type: 'technical', timeframe: '1Hour', analyzedAt: new Date() }];
            expect(await (await post({ symbol: 'AAPL', timeframe: '1Hour' })).json()).toEqual({
                status: 'fresh',
            });
        });

        it('실패 사유도 시간축마다 따로 남는다', async () => {
            m.run.mockResolvedValueOnce({ status: 'error', error: '봉 부족' });
            await post({ symbol: 'MSFT', timeframe: '5Min' });
            for (let i = 0; i < 50 && (await statusOf('MSFT', '5Min')).status !== 'idle'; i++) {
                await new Promise((r) => setTimeout(r, 5));
            }
            expect((await statusOf('MSFT', '5Min')).error).toContain('봉 부족');
            expect((await status('MSFT')).error).toBeNull();
        });
    });

    describe('시간외 포함', () => {
        const extended = (body: object = {}) => post({ symbol: 'AAPL', extended: true, ...body });
        const statusOf = async (query: string) =>
            (
                await GET(
                    new Request(`https://example.com/api/analysis/trigger?symbol=AAPL${query}`),
                )
            ).json();

        it('시간외까지 보는 봉으로 돌려 따로 저장한다. 정규장만이면 그 봉을 넘기지 않는다', async () => {
            await extended({ timeframe: '1Hour' });
            await vi.waitFor(() => expect(m.save).toHaveBeenCalledTimes(1));
            expect(m.run.mock.calls[0][0]).toMatchObject({
                timeframe: '1Hour',
                extendedBars: 'extended bars',
            });
            expect(m.save.mock.calls[0][1]).toMatchObject({ timeframe: '1Hour+ext' });
            await post({ symbol: 'AAPL', timeframe: '1Hour' });
            await vi.waitFor(() => expect(m.save).toHaveBeenCalledTimes(2));
            expect(m.run.mock.calls[1][0]).not.toHaveProperty('extendedBars');
            expect(m.save.mock.calls[1][1]).toMatchObject({ timeframe: '1Hour' });
        });

        it('진행 상태와 방금 받은 분석도 정규장 분석과 따로 본다', async () => {
            m.rows = [{ type: 'technical', timeframe: '1Day', analyzedAt: new Date() }];
            let finish = (_: unknown) => {};
            m.run.mockReturnValue(new Promise((r) => (finish = r)));
            // 정규장 분석을 방금 받았어도 시간외까지 본 것은 없다.
            expect(await (await extended()).json()).toEqual({ status: 'running' });
            expect(await statusOf('&extended=1')).toMatchObject({ status: 'running' });
            expect(await statusOf('')).toMatchObject({ status: 'idle' });
            finish({ status: 'done', result: {} });
            await vi.waitFor(async () =>
                expect(await statusOf('&extended=1')).toMatchObject({ status: 'idle' }),
            );
        });

        it('뉴스는 장과 무관하다', async () => {
            m.runNews.mockResolvedValue({ status: 'done', result: {} });
            await extended({ type: 'news' });
            await vi.waitFor(() => expect(m.save).toHaveBeenCalled());
            expect(m.save.mock.calls[0][1]).toMatchObject({ timeframe: '1Day' });
        });

        it('worst: 시간외 시세를 못 읽어 실패하면 사유를 남기고 저장하지 않는다', async () => {
            m.run.mockResolvedValue({
                status: 'error',
                error: 'Error: 시간외 시세를 읽지 못했습니다.',
            });
            await extended();
            await vi.waitFor(async () =>
                expect(await statusOf('&extended=1')).toEqual({
                    status: 'idle',
                    error: '시간외 시세를 읽지 못했습니다.',
                }),
            );
            expect(m.save).not.toHaveBeenCalled();
        });
    });

    describe('뉴스', () => {
        const news = (over: Record<string, unknown> = {}) =>
            post({ symbol: 'AAPL', type: 'news', ...over });
        const newsStatus = async () =>
            (
                await GET(
                    new Request('https://example.com/api/analysis/trigger?symbol=AAPL&type=news'),
                )
            ).json();
        const done = () => vi.waitFor(async () => expect((await newsStatus()).status).toBe('idle'));
        beforeEach(() => {
            m.runNews.mockResolvedValue({
                status: 'done',
                result: { currentDriverKo: '신제품 발표', overallSentiment: 'bullish' },
            });
        });

        it('뉴스 분석을 돌려 일봉 행으로 저장한다. 기술적 분석은 돌리지 않는다', async () => {
            expect((await news({ timeframe: '5Min' })).status).toBe(202);
            await done();
            expect(m.run).not.toHaveBeenCalled();
            expect(m.config).toHaveBeenCalledWith({ fake: 'db' }, 'news');
            expect(m.runNews.mock.calls[0][0]).toMatchObject({
                symbol: 'AAPL',
                cardStore: expect.any(Object),
                // core가 저장해 둔 같은 기사 묶음의 결과를 새 분석이라고 적지 않는다.
                force: true,
            });
            expect(m.save.mock.calls[0][1]).toMatchObject({
                analysisType: 'news',
                timeframe: '1Day',
            });
        });

        it('기술적 분석이 도는 동안에도 따로 돌고, 상태도 따로 본다', async () => {
            let finish: (v: unknown) => void = () => {};
            m.run.mockImplementation(() => new Promise((r) => (finish = r)));
            await post({ symbol: 'AAPL' });
            await news();
            await done();
            expect((await status('AAPL')).status).toBe('running');
            finish({ status: 'done', result: {} });
            await settled('AAPL');
        });

        it('30분 안에 받은 뉴스 분석이 있으면 돌리지 않는다. 기술적 분석이 있는 것은 상관없다', async () => {
            m.rows = [{ type: 'technical', timeframe: '1Day', analyzedAt: new Date() }];
            expect((await news()).status).toBe(202);
            await done();
            m.rows = [{ type: 'news', timeframe: '1Day', analyzedAt: new Date() }];
            expect(await (await news()).json()).toEqual({ status: 'fresh' });
        });

        it('worst: 뉴스가 없으면 그렇게 말하고, 꺼져 있으면 409, 모르는 종류는 400', async () => {
            m.runNews.mockResolvedValue({ status: 'skipped' });
            await news();
            await done();
            expect((await newsStatus()).error).toBe('분석할 최근 뉴스가 없습니다.');
            m.config.mockResolvedValue({ enabled: false });
            const off = await news();
            expect(off.status).toBe(409);
            expect((await off.json()).error).toContain('뉴스 분석이 꺼져');
            expect((await post({ symbol: 'AAPL', type: 'options' })).status).toBe(400);
        });
    });

    it('force면 방금 받은 분석이 있어도 다시 돌린다. 돌고 있는 것과 동시 2건 상한은 그대로', async () => {
        m.rows = [{ type: 'technical', timeframe: '1Day', analyzedAt: new Date() }];
        expect((await post({ symbol: 'AAPL', force: 'yes' })).status).toBe(200); // true만 받는다
        const res = await post({ symbol: 'AAPL', force: true });
        expect(res.status).toBe(202);
        await settled('AAPL');
        expect(m.run).toHaveBeenCalledTimes(1);
        expect(m.save).toHaveBeenCalledTimes(1);

        const finish: Array<(v: unknown) => void> = [];
        m.run.mockImplementation(() => new Promise((r) => finish.push(r)));
        await post({ symbol: 'AAPL', force: true });
        expect((await post({ symbol: 'AAPL', force: true })).status).toBe(202);
        await post({ symbol: 'MSFT', force: true });
        expect((await post({ symbol: 'GOOG', force: true })).status).toBe(429);
        await vi.waitFor(() => expect(finish).toHaveLength(2));
        finish.forEach((f) => f({ status: 'done', result: {} }));
        await settled('AAPL');
        await settled('MSFT');
        expect(m.run).toHaveBeenCalledTimes(3);
    });

    it('기술적 분석이 꺼져 있으면 409', async () => {
        m.config.mockResolvedValue({ enabled: false, modelId: 'claude-x', useByok: false });
        expect((await post({ symbol: 'AAPL' })).status).toBe(409);
        expect(m.run).not.toHaveBeenCalled();
    });

    it('분석이 실패하면 저장하지 않고 사유를 상태로 준다. 다시 누르면 사유가 지워진다', async () => {
        m.run.mockResolvedValueOnce({ status: 'error', error: 'usage limit' });
        await post({ symbol: 'AMD' });
        expect(await settled('AMD')).toEqual({ status: 'idle', error: 'usage limit' });
        expect(m.save).not.toHaveBeenCalled();

        m.run.mockResolvedValueOnce({ status: 'skipped' });
        await post({ symbol: 'AMD' });
        expect((await settled('AMD')).error).toBe('분석 결과가 없습니다.');

        m.run.mockRejectedValueOnce('boom');
        await post({ symbol: 'AMD' });
        expect((await settled('AMD')).error).toBe('boom');

        m.run.mockRejectedValueOnce(new Error('run_deadline'));
        await post({ symbol: 'AMD' });
        expect((await settled('AMD')).error).toBe('분석이 시간 안에 끝나지 않았습니다.');

        await post({ symbol: 'AMD' });
        expect(await settled('AMD')).toEqual({ status: 'idle', error: null });
    });
});
