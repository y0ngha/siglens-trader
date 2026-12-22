// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ auth: vi.fn(), bars: vi.fn(), news: vi.fn(), cards: vi.fn() }));
vi.mock('../_lib/auth', () => ({ isAuthenticated: () => m.auth() }));
vi.mock('../_lib/db', () => ({ getDb: () => ({ fake: 'db' }) }));
vi.mock('../../lib/db/queries', () => ({
    getNewsCards: (_db: unknown, ids: string[]) => m.cards(ids),
}));
vi.mock('../../lib/data/fmp-market-data-provider', () => ({
    getMarketDataProvider: () => ({ getBars: (o: { symbol: string }) => m.bars(o.symbol, o) }),
}));
vi.mock('../../lib/data/fmp-news', () => ({
    MARKET_SYMBOL: 'MARKET',
    FmpNewsClient: class {
        fetchNewsBetween(...a: unknown[]) {
            return m.news(...a);
        }
    },
}));

let GET: (req: Request) => Promise<Response>;
const get = (query = '?symbol=nvda', method = 'GET') =>
    GET(new Request(`http://localhost/api/moves${query}`, { method }));
const days = async (query?: string) => (await (await get(query)).json()).days;

/** 2026-12-22(화) 장중까지의 거래일. */
const DATES = [
    '12-04',
    '12-07',
    '12-08',
    '12-09',
    '12-10',
    '12-11',
    '12-14',
    '12-15',
    '12-16',
].concat(['12-17', '12-18', '12-21', '12-22']);
/** 날짜별 등락(%)으로 일봉을 만든다. 적지 않은 날은 0.1% 오른다. */
const series = (moves: Record<string, number>) => {
    let close = 100;
    return DATES.map((d) => {
        close *= 1 + (moves[d] ?? 0.1) / 100;
        return { time: Date.parse(`2026-${d}T00:00:00Z`) / 1000, close };
    });
};
/** `at`은 ET 시각(겨울, UTC-5). */
const item = (title: string, at: string) => ({
    id: title,
    symbol: 'X',
    source: 'Wire',
    url: `https://example.com/${encodeURIComponent(title)}`,
    publishedAt: new Date(`2026-${at}:00-05:00`).toISOString(),
    titleEn: title,
    bodyEn: 'long body',
});
const titles = (items: Array<{ title: string }>) => items.map((n) => n.title);

beforeEach(async () => {
    vi.resetModules(); // 5분 캐시는 모듈 상태다
    vi.resetAllMocks();
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-22T18:00:00Z') });
    m.auth.mockResolvedValue(true);
    m.news.mockResolvedValue([]);
    m.cards.mockResolvedValue(new Map());
    m.bars.mockImplementation(async (symbol: string) =>
        symbol === 'SPY'
            ? series({ '12-10': -2.9, '12-17': 3.3, '12-22': -0.7 })
            : series({ '12-10': -5.5, '12-16': 1.2, '12-17': 11.8, '12-22': -0.5 }),
    );
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    ({ GET } = await import('../moves'));
});

describe('GET /api/moves', () => {
    it('403 / 405 / 400', async () => {
        m.auth.mockResolvedValueOnce(false);
        expect((await get()).status).toBe(403);
        expect((await get(undefined, 'POST')).status).toBe(405);
        expect((await get('')).status).toBe(400);
        expect((await get('?symbol=<x>')).status).toBe(400);
    });

    it('오늘과 최근에 크게 움직인 날을 최신순으로. 오늘은 조금 움직였어도 넣는다. 시장의 등락을 나란히 둔다', async () => {
        const list = await days();
        expect(
            list.map((d: { date: string; changePct: number; marketPct: number }) => [
                d.date,
                d.changePct,
                d.marketPct,
            ]),
        ).toEqual([
            ['2026-12-22', -0.5, -0.7],
            ['2026-12-17', 11.8, 3.3],
            ['2026-12-16', 1.2, 0.1],
            ['2026-12-10', -5.5, -2.9],
        ]);
    });

    it('기사는 그 장의 것만: 전날 마감 뒤에 나온 것은 넣고, 그날 마감 뒤에 나온 것은 뺀다', async () => {
        m.news.mockImplementation(async (symbol: string, _from: string, to: string) =>
            symbol === 'NVDA' && to === '2026-12-17'
                ? [
                      item('After the close', '12-17T17:00'),
                      item('Midday', '12-17T12:00'),
                      item('Previous evening', '12-16T18:00'),
                      item('Previous morning', '12-16T10:00'),
                  ]
                : [],
        );
        const day = (await days()).find((d: { date: string }) => d.date === '2026-12-17');
        expect(titles(day.items)).toEqual(['Midday', 'Previous evening']);
        // 앞 거래일부터 묻는다: 주말을 낀 날도 금요일 저녁 기사가 들어온다.
        expect(m.news).toHaveBeenCalledWith('NVDA', '2026-12-16', '2026-12-17');
    });

    it('움직임을 말하는 제목을 앞에, 그 안에서는 최신순. 셋까지', async () => {
        m.news.mockImplementation(async (symbol: string, _from: string, to: string) =>
            symbol === 'NVDA' && to === '2026-12-22'
                ? [
                      item('Arm vs. Nvidia: Which is better?', '12-22T12:00'),
                      item('Nvidia drops 4%', '12-22T11:00'),
                      item('A new data center', '12-22T10:30'),
                      item('S&P cuts Nvidia rating', '12-22T10:00'),
                  ]
                : [],
        );
        expect(titles((await days())[0].items)).toEqual([
            'Nvidia drops 4%',
            'S&P cuts Nvidia rating',
            'Arm vs. Nvidia: Which is better?',
        ]);
    });

    it('시장도 평소보다 크게 같은 방향으로 움직인 날만 시장 뉴스를 붙인다. 시장 전체를 말하는 제목이 먼저다', async () => {
        m.news.mockImplementation(async (symbol: string, _from: string, to: string) =>
            symbol === 'MARKET'
                ? [
                      item('Shipping firm invests in port', `${to.slice(5)}T12:00`),
                      item('Stocks rally on Fed', `${to.slice(5)}T11:00`),
                      item('Third', `${to.slice(5)}T10:00`),
                  ]
                : [],
        );
        const list = await days();
        expect(list.map((d: { withMarket: boolean }) => d.withMarket)).toEqual([
            true, // -0.5%와 -0.7%: 시장이 평소(0.1%)보다 크게 내렸다
            true,
            false, // 시장은 평소만큼 움직였다
            true,
        ]);
        expect(titles(list[1].marketItems)).toEqual([
            'Stocks rally on Fed',
            'Shipping firm invests in port',
        ]);
        expect(list[2].marketItems).toEqual([]);
    });

    it('방향이 반대면 시장과 함께가 아니다', async () => {
        m.bars.mockImplementation(async (symbol: string) =>
            symbol === 'SPY' ? series({ '12-22': 2 }) : series({ '12-22': -3 }),
        );
        expect((await days())[0]).toMatchObject({ marketPct: 2, withMarket: false });
    });

    it('시장 자체(MARKET)는 S&P 500의 등락과 시장 뉴스다', async () => {
        m.news.mockResolvedValue([item('Stocks fall', '12-22T10:00')]);
        const [today] = await days('?symbol=MARKET');
        expect(today).toMatchObject({
            changePct: -0.7,
            marketPct: null,
            withMarket: false,
            marketItems: [],
        });
        expect(titles(today.items)).toEqual(['Stocks fall']);
        expect(m.bars.mock.calls.map(([symbol]) => symbol)).toEqual(['SPY']);
    });

    it('worst: 뉴스를 못 읽은 날은 null이다. 등락은 그대로 준다. 그 답은 돌려쓰지 않는다', async () => {
        m.news.mockRejectedValue(new Error('FMP 429'));
        expect((await days())[0]).toMatchObject({ changePct: -0.5, items: null });
        m.news.mockResolvedValue([item('Nvidia drops', '12-22T10:00')]);
        expect(titles((await days())[0].items)).toEqual(['Nvidia drops']);
    });

    it('worst: 시장 뉴스만 못 읽었으면 "없음"이 아니라 null이고, 그 답도 돌려쓰지 않는다', async () => {
        let broken = true;
        m.news.mockImplementation(async (symbol: string, _from: string, to: string) => {
            if (symbol === 'MARKET' && broken) throw new Error('FMP 429');
            return [item(`${symbol} falls`, `${to.slice(5)}T10:00`)];
        });
        const answer = await (await get()).json();
        expect(answer.complete).toBe(false);
        const [today] = answer.days;
        expect(titles(today.items)).toEqual(['NVDA falls']);
        expect(today).toMatchObject({ withMarket: true, marketItems: null });
        broken = false;
        expect(titles((await days())[0].marketItems)).toEqual(['MARKET falls']);
    });

    it('worst: 종목 뉴스만 못 읽은 답도 돌려쓰지 않는다', async () => {
        let broken = true;
        m.news.mockImplementation(async (symbol: string, _from: string, to: string) => {
            if (symbol === 'NVDA' && broken) throw new Error('FMP 429');
            return [item(`${symbol} falls`, `${to.slice(5)}T10:00`)];
        });
        const [today] = await days();
        expect(today.items).toBeNull();
        expect(titles(today.marketItems)).toEqual(['MARKET falls']);
        broken = false;
        expect(titles((await days())[0].items)).toEqual(['NVDA falls']);
    });

    it('worst: 시장 일봉을 못 읽어도 종목의 등락과 뉴스는 준다. 그 답은 돌려쓰지 않는다', async () => {
        const bars = m.bars.getMockImplementation()!;
        m.bars.mockImplementation(async (symbol: string) => {
            if (symbol === 'SPY') throw new Error('FMP 429');
            return bars(symbol);
        });
        m.news.mockResolvedValue([item('Nvidia drops', '12-22T10:00')]);
        const [today] = await days();
        expect(today).toMatchObject({ changePct: -0.5, marketPct: null, withMarket: false });
        expect(titles(today.items)).toEqual(['Nvidia drops']);
        m.bars.mockImplementation(bars);
        expect((await days())[0].marketPct).toBe(-0.7);
    });

    it('edge: 창의 첫날에도 전날 마감 뒤에 나온 기사가 붙는다', async () => {
        // 12-22에서 14일 앞은 12-08이다. 12-07 저녁의 실적 발표가 12-08을 움직였다.
        m.bars.mockImplementation(async (symbol: string) =>
            symbol === 'SPY' ? series({}) : series({ '12-08': 12 }),
        );
        m.news.mockImplementation(async (_symbol: string, _from: string, to: string) =>
            to === '2026-12-08' ? [item('Earnings beat', '12-07T17:00')] : [],
        );
        const first = (await days()).find((d: { date: string }) => d.date === '2026-12-08');
        expect(titles(first.items)).toEqual(['Earnings beat']);
    });

    it('AI가 읽은 기사는 한국어 제목이다. 돌려쓰는 동안 요약을 받아도 바로 바뀐다', async () => {
        m.news.mockImplementation(async (symbol: string, _from: string, to: string) => [
            item(symbol === 'MARKET' ? 'Stocks fall' : 'Nvidia drops', `${to.slice(5)}T10:00`),
        ]);
        expect(titles((await days())[0].items)).toEqual(['Nvidia drops']);
        const called = m.news.mock.calls.length;
        m.cards.mockResolvedValue(
            new Map([
                ['Nvidia drops', { titleKo: '엔비디아 하락' }],
                ['Stocks fall', { titleKo: '증시 하락' }],
            ]),
        );
        const [today] = await days();
        expect(titles(today.items)).toEqual(['엔비디아 하락']);
        expect(titles(today.marketItems)).toEqual(['증시 하락']);
        expect(m.news).toHaveBeenCalledTimes(called);
    });

    it('worst: 오늘 봉의 가격이 0이나 null이면(거래 정지) 그 봉을 버린다. -100%라고 하지 않는다', async () => {
        for (const close of [0, null]) {
            vi.setSystemTime(Date.now() + 5 * 60_000);
            m.bars.mockImplementation(async (symbol: string) =>
                symbol === 'SPY'
                    ? series({})
                    : series({ '12-21': -4 }).map((b, i, all) =>
                          i === all.length - 1 ? { ...b, close } : b,
                      ),
            );
            expect((await days())[0]).toMatchObject({ date: '2026-12-21', changePct: -4 });
        }
    });

    describe('다 읽었는지(complete)', () => {
        const complete = async (query?: string) => (await (await get(query)).json()).complete;
        /** 오늘 시세를 못 읽어 어제까지만 온 일봉. */
        const lacking = (broken: string) => {
            const bars = m.bars.getMockImplementation()!;
            m.bars.mockImplementation(async (symbol: string) =>
                symbol === broken ? (await bars(symbol)).slice(0, -1) : bars(symbol),
            );
        };

        it('다 읽었으면 true, 뉴스를 못 읽었으면 false', async () => {
            expect(await complete()).toBe(true);
            m.news.mockRejectedValue(new Error('FMP 429'));
            expect(await complete('?symbol=ARM')).toBe(false);
        });

        it.each(['SPY', 'NVDA'])(
            'worst: 장이 열린 날인데 %s의 오늘 봉이 없으면 일부 실패다. 돌려쓰지 않고 다시 읽는다',
            async (broken) => {
                const bars = m.bars.getMockImplementation()!;
                lacking(broken);
                expect(await complete()).toBe(false);
                m.bars.mockImplementation(bars);
                expect(await complete()).toBe(true);
                expect((await days())[0]).toMatchObject({ date: '2026-12-22', marketPct: -0.7 });
            },
        );

        it.each([
            ['개장 전', '2026-12-22T14:29:00Z', false],
            ['개장 뒤', '2026-12-22T14:30:00Z', true],
            ['장이 끝난 저녁', '2026-12-23T00:00:00Z', true],
            ['휴장일(성탄절)', '2026-12-25T18:00:00Z', false],
        ])('%s에 오늘 봉이 없는 것이 실패인가', async (_when, now, failure) => {
            vi.setSystemTime(new Date(now));
            lacking('SPY');
            lacking('NVDA');
            expect(await complete()).toBe(!failure);
        });
    });

    describe('FMP를 아껴 부른다(봇의 시세 조회와 같은 통로다)', () => {
        const askedFor = (symbol: string) =>
            m.news.mock.calls.filter(([s]) => s === symbol).map(([, , to]) => to.slice(5));

        it('뉴스는 한 번에 둘까지만 묻는다', async () => {
            let running = 0;
            let most = 0;
            m.news.mockImplementation(async () => {
                most = Math.max(most, ++running);
                await new Promise((resolve) => setTimeout(resolve, 1));
                running--;
                return [];
            });
            await days();
            expect(m.news.mock.calls.length).toBeGreaterThan(4);
            expect(most).toBe(2);
        });

        it('지난 장의 기사는 다시 묻지 않는다. 마지막 장의 것만 5분 뒤에 다시 읽는다', async () => {
            await get();
            expect(askedFor('NVDA')).toEqual(['12-22', '12-17', '12-16', '12-10']);
            m.news.mockClear();
            vi.setSystemTime(Date.now() + 5 * 60_000);
            await get();
            expect(askedFor('NVDA')).toEqual(['12-22']);
        });

        it('같은 날의 시장 기사는 종목마다 다시 묻지 않는다', async () => {
            await get();
            const once = askedFor('MARKET');
            expect(once).toEqual(['12-22', '12-17', '12-10']);
            await get('?symbol=ARM');
            await get('?symbol=MARKET');
            expect(askedFor('MARKET')).toEqual(once);
        });

        it('worst: 다시 읽을 때는 실패한 것만 읽는다', async () => {
            m.news.mockImplementation(async (symbol: string, _from: string, to: string) => {
                if (symbol === 'NVDA' && to === '2026-12-17') throw new Error('FMP 429');
                return [];
            });
            await get();
            m.news.mockClear();
            m.bars.mockClear();
            await get();
            expect(m.news.mock.calls.map(([symbol, , to]) => `${symbol} ${to}`)).toEqual([
                'NVDA 2026-12-17',
            ]);
            expect(m.bars).not.toHaveBeenCalled();
        });
    });

    it('edge: 일봉이 거의 없으면(새로 상장) 빈 목록', async () => {
        m.bars.mockImplementation(async (symbol: string) =>
            symbol === 'SPY' ? series({}) : series({}).slice(-1),
        );
        expect(await days()).toEqual([]);
        m.bars.mockResolvedValue([]);
        expect(await days('?symbol=ZZZ')).toEqual([]);
    });

    it('5분 동안 돌려쓴다. 실패는 돌려쓰지 않는다', async () => {
        await Promise.all([get(), get()]);
        expect(m.bars).toHaveBeenCalledTimes(2); // NVDA, SPY
        vi.setSystemTime(Date.now() + 5 * 60_000);
        await get();
        expect(m.bars).toHaveBeenCalledTimes(4);

        m.bars.mockRejectedValue(new Error('FMP 500'));
        const res = await get('?symbol=ARM');
        expect(res.status).toBe(502);
        expect((await res.json()).error).toBe('일봉 조회 실패: FMP 500');
        m.bars.mockResolvedValue(series({}));
        expect((await get('?symbol=ARM')).status).toBe(200);
    });
});
