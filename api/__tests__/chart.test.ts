import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
    auth: vi.fn(),
    getBars: vi.fn(),
    analysis: vi.fn(),
    params: vi.fn(),
    watchlist: vi.fn(),
    config: vi.fn(),
    wideBars: vi.fn(),
    extended: vi.fn(),
    splitAt: vi.fn(),
    patternsFail: false,
}));
vi.mock('../_lib/chart-drawings', async (orig) => {
    const real = await orig<typeof import('../_lib/chart-drawings')>();
    return {
        ...real,
        candlePatternMarkers: (...a: Parameters<typeof real.candlePatternMarkers>) => {
            if (m.patternsFail) throw new Error('core 예외');
            return real.candlePatternMarkers(...a);
        },
    };
});
vi.mock('../_lib/db', () => ({ getDb: () => ({ fake: 'db' }) }));
vi.mock('../_lib/auth', () => ({ isAuthenticated: () => m.auth() }));
vi.mock('../_lib/mr-config', () => ({ readMrParams: () => m.params() }));
vi.mock('../../lib/db/queries', () => ({
    getLatestAnalysisResults: (...a: unknown[]) => m.analysis(...a),
    getEnabledWatchlist: (...a: unknown[]) => m.watchlist(...a),
    getConfigValue: (_db: unknown, key: string) => m.config(key),
}));
vi.mock('../../lib/db/stock-splits', () => ({ lastSplitAt: () => m.splitAt() }));
vi.mock('../../lib/data/fmp-market-data-provider', () => ({
    getMarketDataProvider: () => ({ getBars: (...a: unknown[]) => m.getBars(...a) }),
    // 시간외 봉까지 주는 공급자.
    FmpMarketProvider: class {
        getBars = (...a: unknown[]) => m.wideBars(...a);
    },
}));
vi.mock('../_lib/extended-price', async (importOriginal) => ({
    ...(await importOriginal<object>()),
    extendedPrice: (...a: unknown[]) => m.extended(...a),
}));

import { GET } from '../chart';

const DAY = 86_400;
/** 완만한 상승 뒤 마지막 `dip`봉이 내린다 — dip > 0이면 200일선 위에서 RSI(2)가 눌린 꼴. */
function series(count: number, dip = 0) {
    return Array.from({ length: count }, (_, i) => {
        const fall = Math.max(0, i - (count - 1 - dip));
        const close = 100 + i * 0.2 - fall * 1.5;
        return {
            time: 1_700_000_000 + i * DAY,
            open: close - 0.3,
            high: close + 1,
            low: close - 1,
            close,
            volume: 1000 + i,
        };
    });
}
const get = (symbol = 'aapl') => GET(new Request(`http://localhost/api/chart?symbol=${symbol}`));

beforeEach(() => {
    vi.resetAllMocks();
    // 저장된 분석은 나이를 본다. 시각을 고정하지 않으면 며칠 뒤부터 실패한다.
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-22T17:00:00Z') });
    m.patternsFail = false;
    m.auth.mockResolvedValue(true);
    m.getBars.mockResolvedValue(series(260));
    m.analysis.mockResolvedValue([]);
    m.params.mockResolvedValue({ rsiEntry: 10 });
    m.watchlist.mockResolvedValue([{ symbol: 'AAPL' }]);
    m.config.mockResolvedValue(null);
    m.splitAt.mockResolvedValue(null);
});

afterEach(() => {
    vi.useRealTimers();
});

describe('GET /api/chart', () => {
    it('403 / 405 / 400', async () => {
        m.auth.mockResolvedValueOnce(false);
        expect((await get()).status).toBe(403);
        expect(
            (await GET(new Request('http://localhost/api/chart?symbol=AAPL', { method: 'POST' })))
                .status,
        ).toBe(405);
        expect((await get('a%20b')).status).toBe(400);
        expect((await GET(new Request('http://localhost/api/chart'))).status).toBe(400);
    });

    it('최근 130봉과 같은 길이의 이동평균선을 돌려준다. 200일선은 보이는 구간 전체에 값이 있다', async () => {
        const body = await (await get()).json();
        expect(m.getBars).toHaveBeenCalledWith(
            expect.objectContaining({ symbol: 'AAPL', timeframe: '1Day' }),
        );
        expect(body.symbol).toBe('AAPL');
        expect(body.bars).toHaveLength(130);
        expect(body.bars.at(-1)).toEqual({
            time: 1_700_000_000 + 259 * DAY,
            open: expect.any(Number),
            high: expect.any(Number),
            low: expect.any(Number),
            close: 100 + 259 * 0.2,
            volume: 1259,
        });
        for (const period of ['5', '20', '200']) expect(body.ma[period]).toHaveLength(130);
        // 260봉 중 마지막 130봉: 200일선은 인덱스 199부터 값이 있으므로 앞 69칸은 null이다.
        expect(body.ma['200'].filter((v: number | null) => v == null)).toHaveLength(69);
        expect(body.ma['5'].every((v: number | null) => typeof v === 'number')).toBe(true);
        // 5일선 = 마지막 5개 종가의 평균.
        expect(body.ma['5'].at(-1)).toBeCloseTo(100 + 257 * 0.2, 2);
    });

    it('차트 아래 창의 RSI와 MACD도 봉과 같은 길이다. MACD는 소수 넷째 자리까지', async () => {
        // 0.5달러 근처의 싼 종목: 둘째 자리로 자르면 MACD가 0만 남는다.
        m.getBars.mockResolvedValue(
            series(260, 3).map((b) => ({
                ...b,
                open: b.open / 200,
                high: b.high / 200,
                low: b.low / 200,
                close: b.close / 200,
            })),
        );
        const { oscillators, indicators, ma } = await (await get()).json();
        for (const key of ['rsi', 'macd', 'signal', 'histogram']) {
            expect(oscillators[key]).toHaveLength(130);
            expect(oscillators[key].every((v: unknown) => typeof v === 'number')).toBe(true);
        }
        // 화면에 적는 자리(소수 첫째)까지만 보낸다.
        expect(indicators.rsi14).toBeCloseTo(oscillators.rsi.at(-1), 0);
        expect(String(indicators.rsi14)).toMatch(/^\d+(\.\d)?$/);
        // 부호로 강세와 약세를 가르는 값이라 0으로 자르지 않는다.
        expect(indicators.macdHistogram).toBe(oscillators.histogram.at(-1));
        expect(indicators.macdHistogram).not.toBe(0);
        // 이동평균도 두 자리로 자르면 선이 계단으로 그려진다.
        expect(new Set(ma['20'].slice(-20)).size).toBeGreaterThan(10);
        expect(new Set(oscillators.histogram.slice(-5)).size).toBeGreaterThan(2);
    });

    it('edge: 봉이 모자라 지표가 없는 앞쪽은 null이다', async () => {
        m.getBars.mockResolvedValue(series(20));
        const { oscillators } = await (await get()).json();
        expect(oscillators.rsi[0]).toBeNull();
        expect(oscillators.macd).toEqual(Array(20).fill(null));
    });

    describe('시간축', () => {
        const tf = (timeframe: string) =>
            GET(new Request(`http://localhost/api/chart?symbol=aapl&timeframe=${timeframe}`));

        it.each([
            ['5Min', 10],
            ['15Min', 30],
            ['30Min', 60],
            ['1Hour', 120],
            ['4Hour', 365],
            ['1Day', 500],
        ])('%s: 그 시간축의 봉을 %i일치 읽는다', async (timeframe, days) => {
            const before = Date.now();
            const body = await (await tf(timeframe)).json();
            expect(body.timeframe).toBe(timeframe);
            const args = m.getBars.mock.calls[0][0];
            expect(args).toMatchObject({ symbol: 'AAPL', timeframe });
            const from = new Date(args.from).getTime();
            expect(Math.abs(before - days * DAY * 1000 - from)).toBeLessThan(2 * DAY * 1000);
        });

        it('안 보내면 일봉, 모르는 값은 400', async () => {
            expect((await (await get()).json()).timeframe).toBe('1Day');
            for (const bad of ['1Month', 'toString', '']) {
                m.getBars.mockClear();
                const res = await tf(bad);
                expect(res.status).toBe(400);
                expect((await res.json()).error).toBe('Invalid timeframe');
                expect(m.getBars).not.toHaveBeenCalled();
            }
        });

        it('봇 규칙은 일봉 규칙이다: 다른 시간축에서는 읽지 않는다. 기본 분석은 어느 시간축에서나 한다', async () => {
            m.getBars.mockResolvedValue(series(260, 3));
            const hour = await (await tf('1Hour')).json();
            expect(hour.rule).toBeNull();
            expect(hour.basic).not.toBeNull();
            expect((await (await get()).json()).rule).not.toBeNull();
        });

        it('AI 기술적 분석은 보는 시간축의 것만 쓴다(요약과 작도 모두)', async () => {
            m.analysis.mockResolvedValue([
                {
                    analysisType: 'technical',
                    timeframe: '1Day',
                    result: { trend: 'bullish', keyLevels: { support: [{ price: 140 }] } },
                    analyzedAt: '2026-12-22T15:00:00Z',
                },
                {
                    analysisType: 'technical',
                    timeframe: '1Hour',
                    result: { trend: 'bearish', keyLevels: { support: [{ price: 150 }] } },
                    analyzedAt: '2026-12-21T15:00:00Z',
                },
            ]);
            const hour = await (await tf('1Hour')).json();
            expect(hour.analysis).toMatchObject([{ type: 'technical', signal: 'bearish' }]);
            expect(hour.drawings.levels).toEqual([
                { price: 150, label: '지지', kind: 'support', layer: '지지 / 저항' },
            ]);
            const min = await (await tf('5Min')).json();
            expect(min.analysis).toEqual([]);
            // AI 분석이 없는 시간축에는 AI의 150이 없다. core의 참고 가격대만 긋는다.
            expect(
                min.drawings.levels.every((l: { layer: string }) => l.layer === '기본 지지 / 저항'),
            ).toBe(true);
        });
    });

    describe('기본 분석 (AI 없이 봉만으로)', () => {
        it('추세, 이동평균 넷, 배열, 거래량 비율, 신호를 싣는다. 차트 선은 다섯(200일선 포함)', async () => {
            const body = await (await get()).json();
            expect(Object.keys(body.ma)).toEqual(['5', '20', '60', '120', '200']);
            expect(body.basic.maStack).toBe('bullish');
            expect(body.basic.structure).toMatchObject({ regime: expect.any(String) });
            expect(['uptrend', 'downtrend', 'sideways']).toContain(body.basic.trend);
            expect(Object.keys(body.basic.ma)).toEqual(['5', '20', '60', '120']);
            // 소수 둘째 자리까지.
            expect(body.basic.ma['5']).toBeCloseTo(100 + 257 * 0.2, 2);
            expect(String(body.basic.ma['120']).split('.')[1]?.length ?? 0).toBeLessThanOrEqual(2);
            expect(body.basic.volume.ratio).toBeGreaterThan(1);
            expect(body.basic.volume.mfi).toBeGreaterThanOrEqual(0);
            expect(Array.isArray(body.basic.signals)).toBe(true);
        });

        it('edge: 봉이 적으면 장기 이동평균과 배열은 null: 있는 것만 준다', async () => {
            m.getBars.mockResolvedValue(series(30));
            const { basic } = await (await get()).json();
            expect(basic.ma['120']).toBeNull();
            expect(basic.ma['5']).not.toBeNull();
            // 5, 20일선 둘만으로도 순서는 읽는다. 하나도 없으면 null.
            expect(basic.maStack).toBe('bullish');
            m.getBars.mockResolvedValue(series(3));
            expect((await (await get()).json()).basic.maStack).toBeNull();
        });
    });

    it('siglens-core 지표의 마지막 값을 싣는다 (계속 오른 종목: RSI 100, 밴드가 가격을 감싼다)', async () => {
        const { indicators, bars } = await (await get()).json();
        expect(indicators.rsi14).toBe(100);
        expect(indicators.macdHistogram).toEqual(expect.any(Number));
        expect(indicators.bollingerUpper).toBeGreaterThan(indicators.bollingerLower);
        expect(indicators.bollingerUpper).toBeGreaterThan(bars.at(-1).close - 5);
    });

    describe('상태가 며칠째인가 (flows)', () => {
        const last = (runs: Array<{ state: string; bars: number }>) => runs.at(-1);

        it('지표마다 이어진 구간을 오래된 것부터 준다. 마지막이 지금이고, 판정은 core의 것이다', async () => {
            // 오르다가 마지막 4봉이 내렸다: 5일선 아래로 꺾인 날을 센다.
            m.getBars.mockResolvedValue(series(260, 4));
            const { flows } = await (await get()).json();
            expect(Object.keys(flows)).toEqual([
                'ma',
                'trend',
                'maStack',
                'macd',
                'rsi',
                'bollinger',
                'cmf',
                'mfi',
            ]);
            expect(last(flows.ma['5'])).toEqual({ state: 'below', bars: 4 });
            expect(flows.ma['5'].at(-2)).toMatchObject({ state: 'above' });
            expect(last(flows.ma['120'])).toMatchObject({ state: 'above' });
            // 받아 온 봉의 맨 앞에서 시작한 구간은 실제로 더 길 수 있다.
            expect(flows.ma['120'][0].atLeast).toBe(true);
        });

        it('화면에 적는 자리까지 줄인 값으로 판정한다. 과매수로 이어진 종목', async () => {
            const { flows, indicators } = await (await get()).json();
            expect(indicators.rsi14).toBe(100);
            expect(last(flows.rsi)!.state).toBe('overbought');
            expect(last(flows.mfi)!.state).toBe('overbought');
        });

        it('edge: 봉이 모자라 값이 없는 지표는 빈 배열이다', async () => {
            m.getBars.mockResolvedValue(series(5));
            const { flows, indicators } = await (await get()).json();
            expect(indicators.rsi14).toBeNull();
            expect([flows.rsi, flows.mfi]).toEqual([[], []]);
        });
    });

    it('지수 ETF면 그 규칙의 종목이라고 싣는다', async () => {
        const rule = async (symbol: string) => (await (await get(symbol)).json()).rule;
        expect((await rule('aapl')).byIndex).toBe(false);
        expect((await rule('spy')).byIndex).toBe(true);
        // 규칙을 못 읽어도 나머지 판독은 준다.
        m.config.mockRejectedValue(new Error('db down'));
        expect(await rule('aapl')).toMatchObject({ rsiEntry: 10, byIndex: false });
    });

    it('감시 종목이 아니면 그렇게 싣는다. 못 읽었으면 null(아니라고 하지 않는다)', async () => {
        const watched = async () => (await (await get('laes')).json()).rule.watched;
        expect(await watched()).toBe(false);
        m.watchlist.mockRejectedValue(new Error('db down'));
        expect(await watched()).toBeNull();
    });

    it('봇 규칙의 판독: 200일선 위에서 RSI(2)가 진입 기준 아래면 신호 구간', async () => {
        m.getBars.mockResolvedValue(series(260, 3));
        const { rule } = await (await get()).json();
        expect(rule).toMatchObject({
            aboveTrend: true,
            rsiEntry: 10,
            entrySignal: true,
            watched: true,
        });
        expect(rule.rsi2).toBeLessThan(10);
        expect(rule.sma200).toBeLessThan(rule.sma5);
    });

    it('오르기만 한 종목은 신호가 아니다 (RSI(2) 100)', async () => {
        const { rule } = await (await get()).json();
        expect(rule).toMatchObject({ aboveTrend: true, rsi2: 100, entrySignal: false });
    });

    it('edge: 일봉이 200개 미만이면 규칙 판독은 null: 차트는 그대로 준다', async () => {
        m.getBars.mockResolvedValue(series(50));
        const body = await (await get()).json();
        expect(body.rule).toBeNull();
        expect(body.bars).toHaveLength(50);
        expect(body.ma['200'].every((v: unknown) => v === null)).toBe(true);
        expect(m.params).not.toHaveBeenCalled();
    });

    describe('시간외까지 (extended=1)', () => {
        // 정규장은 2026-12-22까지의 일봉. 지금은 23일 프리장(07:00 ET)이다.
        const last = Date.UTC(2026, 11, 22) / 1000;
        const daily = (count: number) =>
            series(count).map((b, i) => ({ ...b, time: last - (count - 1 - i) * DAY }));
        const ask = (timeframe = '1Day', extended = '&extended=1') =>
            GET(
                new Request(
                    `http://localhost/api/chart?symbol=aapl&timeframe=${timeframe}${extended}`,
                ),
            );
        beforeEach(() => {
            vi.setSystemTime(new Date('2026-12-23T12:00:00Z'));
            m.getBars.mockImplementation(async () => daily(260));
            m.wideBars.mockImplementation(async () => daily(260));
            m.extended.mockResolvedValue({ price: 200, volume: 10, at: 1, source: 'fmp' });
        });

        it('켜지 않으면 정규장만 읽는다. 시간외는 묻지도 않는다', async () => {
            const body = await (await ask('1Day', '')).json();
            expect(body.extended).toBe(false);
            expect(body.bars.at(-1).time).toBe(last);
            expect(m.wideBars).not.toHaveBeenCalled();
            expect(m.extended).not.toHaveBeenCalled();
        });

        it('일봉: 오늘 거래되는 가격이 오늘 봉이 되고, 지표도 그 봉까지 읽는다', async () => {
            const regular = await (await ask('1Day', '')).json();
            const body = await (await ask()).json();
            expect(body.extended).toBe(true);
            expect(body.bars.at(-1)).toEqual({
                time: last + DAY,
                open: 200,
                high: 200,
                low: 200,
                close: 200,
                volume: 0,
            });
            expect(body.ma['5'].at(-1)).toBeGreaterThan(regular.ma['5'].at(-1));
            expect(body.oscillators.rsi).toHaveLength(body.bars.length);
        });

        it('거래량으로 읽는 것과 봇 규칙은 그래도 정규장 봉이다', async () => {
            const regular = await (await ask('1Day', '')).json();
            m.extended.mockResolvedValue({ price: 60, volume: 10, at: 1, source: 'fmp' });
            const body = await (await ask()).json();
            expect(body.indicators.rsi14).toBeLessThan(regular.indicators.rsi14);
            expect(body.rule).toEqual(regular.rule);
            expect(body.basic.volume).toEqual(regular.basic.volume);
            expect(body.flows.mfi).toEqual(regular.flows.mfi);
            expect(body.flows.cmf).toEqual(regular.flows.cmf);
            expect(body.flows.ma['5']).not.toEqual(regular.flows.ma['5']);
        });

        it('분봉은 시간외 봉을 주는 공급자에게서 읽는다', async () => {
            await ask('1Hour');
            expect(m.wideBars).toHaveBeenCalledWith(
                expect.objectContaining({ symbol: 'AAPL', timeframe: '1Hour' }),
            );
        });

        it('AI 분석도 시간외까지 보고 한 것만 쓴다. 정규장 분석과 섞지 않는다', async () => {
            const row = (timeframe: string, price: number) => ({
                analysisType: 'technical',
                timeframe,
                result: { trend: 'bullish', keyLevels: { support: [{ price }] } },
                analyzedAt: '2026-12-23T11:00:00Z',
            });
            m.analysis.mockResolvedValue([row('1Day', 140), row('1Day+ext', 150)]);
            const levels = async (extended: string) => {
                const { analysis, levels } = await (await ask('1Day', extended)).json();
                expect(analysis).toHaveLength(1);
                return levels.map((l: { price: number }) => l.price);
            };
            expect(await levels('')).toEqual([140]);
            expect(await levels('&extended=1')).toEqual([150]);
            // 한쪽에만 있으면 반대쪽에 있다고 알린다. 다른 시간축의 것은 세지 않는다.
            m.analysis.mockResolvedValue([row('1Day', 140), row('1Hour+ext', 150)]);
            const other = async (extended: string) =>
                (await (await ask('1Day', extended)).json()).otherAnalysis;
            expect(await other('&extended=1')).toBe(true);
            expect(await other('')).toBe(false);
        });

        it('worst: 시간외를 읽지 못하면 정규장만으로 주고, 그렇다고 알린다', async () => {
            m.extended.mockRejectedValue(new Error('403'));
            const failed = await (await ask()).json();
            expect(failed.extended).toBe(false);
            expect(failed.bars.at(-1).time).toBe(last);
            m.extended.mockResolvedValue(null);
            m.wideBars.mockResolvedValue([]);
            expect((await (await ask('1Hour')).json()).extended).toBe(false);
        });

        it('worst: 정규장 봉을 못 읽으면 502다', async () => {
            m.getBars.mockRejectedValue(new Error('429'));
            expect((await ask()).status).toBe(502);
        });
    });

    it('저장된 AI 분석은 유형마다 최신 한 건: 신호와 요약만 추린다', async () => {
        m.analysis.mockResolvedValue([
            {
                analysisType: 'technical',
                // 다른 시간축의 기술적 분석은 더 새것이어도 쓰지 않는다.
                timeframe: '5Min',
                result: { trend: 'bearish', summary: '5분봉' },
                analyzedAt: '2026-12-22T16:00:00Z',
            },
            {
                analysisType: 'technical',
                timeframe: '1Day',
                result: {
                    trend: 'bullish',
                    summary: '상승 추세 유지',
                    huge: 'x'.repeat(100),
                    patternSummaries: [
                        {
                            patternName: '이중 바닥',
                            detected: true,
                            trend: 'bullish',
                            summary: '**넥라인** 돌파',
                        },
                        { patternName: '삼각형', detected: false, summary: '없음' },
                        { detected: true, summary: '이름 없음' },
                    ],
                    candlePatterns: [
                        { patternName: '망치형', summary: '반전 조짐' },
                        // AI가 이름 대신 core의 식별자를 적어 낸 경우.
                        { patternName: 'three_outside_up', summary: '상승 전환' },
                        { patternName: 'hammer', summary: '반등' },
                    ],
                    strategyResults: [
                        {
                            strategyName: '엘리어트 파동',
                            trend: 'bearish',
                            summary: 'x'.repeat(700),
                        },
                        'junk',
                    ],
                },
                analyzedAt: '2026-12-22T15:00:00Z',
            },
            {
                analysisType: 'technical',
                timeframe: '1Day',
                result: { trend: 'bearish' },
                analyzedAt: '2026-12-01',
            },
            {
                analysisType: 'news',
                result: JSON.stringify({ overallSentiment: 'neutral' }),
                analyzedAt: null,
            },
            { analysisType: 'fundamental', result: 'not json', analyzedAt: null },
            // 화면이 쓰지 않는 종류(지금은 만들지 않는 것 포함)는 보내지 않는다.
            { analysisType: 'options', result: { signal: 'bullish' }, analyzedAt: null },
        ]);
        const { analysis } = await (await get()).json();
        const none = { events: [], upcoming: [], market: null, details: [] };
        expect(analysis).toEqual([
            {
                ...none,
                type: 'technical',
                signal: 'bullish',
                summary: '상승 추세 유지',
                analyzedAt: '2026-12-22T15:00:00Z',
                // 찾은 패턴, 캔들, 전략의 해석: 굵게 표시는 지우고 긴 글은 자른다.
                details: [
                    {
                        kind: 'pattern',
                        name: '이중 바닥',
                        trend: 'bullish',
                        summary: '넥라인 돌파',
                    },
                    { kind: 'candle', name: '망치형', trend: null, summary: '반전 조짐' },
                    {
                        kind: 'candle',
                        name: '쓰리 아웃사이드 업',
                        trend: null,
                        summary: '상승 전환',
                    },
                    { kind: 'candle', name: '망치형', trend: null, summary: '반등' },
                    {
                        kind: 'strategy',
                        name: '엘리어트 파동',
                        trend: 'bearish',
                        summary: 'x'.repeat(600),
                    },
                ],
            },
            { ...none, type: 'news', signal: 'neutral', summary: null, analyzedAt: null },
            { ...none, type: 'fundamental', signal: null, summary: null, analyzedAt: null },
        ]);
    });

    describe('오래된 분석은 쓰지 않는다', () => {
        const DAY_MS = 86_400_000;
        const stored = (analysisType: string, days: number, timeframe = '1Day') => ({
            analysisType,
            timeframe,
            result: { trend: 'bullish', keyLevels: { support: [{ price: 140 }], resistance: [] } },
            analyzedAt: new Date(Date.now() - days * DAY_MS),
        });
        const chart = async (timeframe: string) =>
            (
                await GET(
                    new Request(`http://localhost/api/chart?symbol=aapl&timeframe=${timeframe}`),
                )
            ).json();

        it.each([
            ['technical', '1Hour', 13, true],
            ['technical', '1Hour', 16, false],
            ['technical', '1Day', 40, true],
            ['technical', '1Day', 85, false],
            ['news', '1Day', 6, true],
            ['news', '1Day', 8, false],
            ['fundamental', '1Day', 40, true],
            ['fundamental', '1Day', 85, false],
        ])('%s(%s) %i일 전: %s', async (type, timeframe, days, used) => {
            m.analysis.mockResolvedValue([stored(type, days, timeframe)]);
            const body = await chart(timeframe);
            expect(body.analysis.map((a: { type: string }) => a.type)).toEqual(used ? [type] : []);
            if (type !== 'technical') return;
            // 요약만이 아니라 그 가격선도 그리지 않는다. 대신 core의 기본 가격대를 긋는다.
            const ai = body.drawings.levels.filter(
                (l: { layer: string }) => l.layer === '지지 / 저항',
            );
            expect(ai).toHaveLength(used ? 1 : 0);
            expect(body.drawings.analyzedAt === null).toBe(!used);
            expect(body.drawings.levels.length).toBeGreaterThan(0);
        });

        it.each([
            [
                '분할 앞의 것은 쓰지 않는다. 옛 기준의 지지선이 1/10 가격의 차트에 그려진다',
                5,
                false,
            ],
            ['분할 뒤의 것은 쓴다', 15, true],
        ])('주식 분할: %s', async (_name, daysAgo, used) => {
            m.splitAt.mockResolvedValue(new Date(Date.now() - daysAgo * DAY_MS));
            m.analysis.mockResolvedValue([stored('technical', 10), stored('news', 6)]);
            const body = await chart('1Day');
            // 뉴스 요약은 가격의 기준과 무관하다.
            expect(body.analysis.map((a: { type: string }) => a.type)).toEqual(
                used ? ['technical', 'news'] : ['news'],
            );
            // 못 읽었으면 분석을 버리지 않는다.
            m.splitAt.mockRejectedValue(new Error('db down'));
            expect((await chart('1Day')).analysis).toHaveLength(2);
        });

        it('5분봉: 화면의 첫 봉보다 앞선 분석은 쓰지 않는다', async () => {
            const now = Date.now() / 1000;
            const minutes = series(200).map((b, i) => ({ ...b, time: now - (200 - i) * 300 }));
            m.getBars.mockResolvedValue(minutes);
            // 130봉 = 10시간 50분.
            m.analysis.mockResolvedValue([stored('technical', 10 / 24, '5Min')]);
            expect((await chart('5Min')).analysis).toHaveLength(1);
            m.analysis.mockResolvedValue([stored('technical', 11 / 24, '5Min')]);
            expect((await chart('5Min')).analysis).toEqual([]);
        });
    });

    it('뉴스 분석은 주가를 움직이는 것, 주요 소식, 예정된 일을 준다. 모양이 다르면 그 칸만 비운다', async () => {
        m.analysis.mockResolvedValue([
            {
                analysisType: 'news',
                result: {
                    overallSentiment: 'bullish',
                    currentDriverKo: '신제품 수요가 주가를 끌어올렸다.',
                    keyEventsKo: ['신제품 발표', '', 7, 'a', 'b', 'c', 'd', 'e'],
                    upcomingEventsKo: '다음 주 실적',
                },
                analyzedAt: '2026-12-22T15:00:00Z',
            },
        ]);
        expect((await (await get()).json()).analysis).toEqual([
            {
                type: 'news',
                signal: 'bullish',
                summary: '신제품 수요가 주가를 끌어올렸다.',
                events: ['신제품 발표', 'a', 'b', 'c', 'd'],
                upcoming: [],
                market: null,
                details: [],
                analyzedAt: '2026-12-22T15:00:00Z',
            },
        ]);
    });

    it.each([
        ['추세 — 하락, 지지·저항 확인', '추세, 하락, 지지, 저항 확인'],
        ['목표 $130–$140, 5—6월', '목표 $130 ~ $140, 5 ~ 6월'],
        ['· 첫째\n— 둘째\n셋째', '첫째\n둘째\n셋째'],
        ['**강세** 전환', '강세 전환'],
        ['-3.5% 하락, 하이-로우', '-3.5% 하락, 하이-로우'],
        // 숫자 바로 앞의 짧은 줄표는 음수다. 지우면 손실이 이익으로 읽힌다.
        ['실적 발표 후 –3.5% 하락, 순이익 –$2억', '실적 발표 후 -3.5% 하락, 순이익 -$2억'],
        ['–3.5%로 마감', '-3.5%로 마감'],
        ['S&P 500 –1.2%, 나스닥(–2%)', 'S&P 500 -1.2%, 나스닥(-2%)'],
        ['3%–5% 조정, 190 – 195달러', '3% ~ 5% 조정, 190 ~ 195달러'],
    ])('AI가 쓴 글의 줄표, 가운뎃점, 굵게 표시를 걷어낸다: %j', async (written, shown) => {
        m.analysis.mockResolvedValue([
            {
                analysisType: 'news',
                result: { currentDriverKo: written, keyEventsKo: [written] },
                analyzedAt: null,
            },
        ]);
        expect((await (await get()).json()).analysis[0]).toMatchObject({
            summary: shown,
            events: [shown],
        });
    });

    it.each([
        [
            '온전한 값',
            {
                label: 'S&P 500 (SPY)',
                trend: 'bullish',
                relative: [
                    { sessions: 20, symbolPct: 3.1, benchmarkPct: 1.2 },
                    { sessions: 60, symbolPct: null, benchmarkPct: 4 },
                ],
            },
            {
                label: 'S&P 500 (SPY)',
                trend: 'bullish',
                relative: [{ sessions: 20, symbolPct: 3.1, benchmarkPct: 1.2 }],
            },
        ],
        [
            '추세를 못 잰 지수',
            { label: 'SPY', trend: null, relative: [null] },
            { label: 'SPY', trend: null, relative: [] },
        ],
        ['이름 없음', { relative: [] }, null],
        ['목록이 아님', { label: 'SPY', relative: 'x' }, null],
        ['글자', 'SPY', null],
    ])(
        '시장 대비 등락(siglens-core가 계산해 붙인 값): %s',
        async (_name, marketBackdrop, expected) => {
            m.analysis.mockResolvedValue([
                {
                    analysisType: 'technical',
                    timeframe: '1Day',
                    result: { trend: 'bullish', marketBackdrop },
                    analyzedAt: null,
                },
            ]);
            expect((await (await get()).json()).analysis[0].market).toEqual(expected);
        },
    );

    it.each([
        ['조회가 던짐', () => m.getBars.mockRejectedValue(new Error('FMP 429')), 'FMP 429'],
        ['문자열을 던짐', () => m.getBars.mockRejectedValue('boom'), 'boom'],
        ['빈 계열', () => m.getBars.mockResolvedValue([]), '봉이 없습니다'],
        ['배열이 아님', () => m.getBars.mockResolvedValue(null), '봉이 없습니다'],
    ])('worst: 일봉 %s → 502', async (_name, arrange, text) => {
        arrange();
        const res = await get();
        expect(res.status).toBe(502);
        expect((await res.json()).error).toContain(text);
    });

    describe('작도', () => {
        const bars = series(260);
        const at = (i: number) => bars[i]!.time;
        const technical = (over: object = {}) => ({
            analysisType: 'technical',
            timeframe: '1Day',
            analyzedAt: new Date('2026-12-21T20:45:00Z'),
            result: {
                chartOverlays: [
                    {
                        segments: [
                            {
                                from: { time: at(200), price: 140 },
                                to: { time: at(250), price: 150 },
                                style: 'solid',
                                pane: 'price',
                            },
                            // 보이는 130봉보다 앞에서 시작하는 선은 그릴 수 없다.
                            {
                                from: { time: at(10), price: 102 },
                                to: { time: at(250), price: 150 },
                                style: 'solid',
                                pane: 'price',
                            },
                        ],
                    },
                ],
                keyLevels: { support: [{ price: 140 }], resistance: [] },
                actionRecommendation: { stopLoss: 135 },
            },
            ...over,
        });

        it('최신 일봉 기술적 분석의 선, 가격선을 싣는다. 분석 시각과 함께', async () => {
            m.analysis.mockResolvedValue([technical(), technical({ result: {} })]);
            const { drawings } = await (await get()).json();
            expect(drawings.lines).toEqual([
                {
                    from: { time: at(200), value: 140 },
                    to: { time: at(250), value: 150 },
                    dashed: false,
                    group: 0,
                    layer: '기타 작도',
                },
            ]);
            // AI가 지지를 냈으므로 core의 기본 가격대는 긋지 않는다.
            expect(drawings.levels).toEqual([
                { price: 140, label: '지지', kind: 'support', layer: '지지 / 저항' },
                { price: 135, label: 'AI 손절', kind: 'stop', layer: '진입 / 손절 / 목표' },
            ]);
            expect(drawings.analyzedAt).toBe('2026-12-21T20:45:00.000Z');
        });

        it('가격 목록: AI가 지지나 저항을 냈으면 그것과 진입, 손절, 목표만. 패턴의 가격은 빼고 근거를 붙인다', async () => {
            m.analysis.mockResolvedValue([
                technical({
                    result: {
                        chartOverlays: [
                            { kind: 'fibonacci', levels: [{ price: 141, label: '50%' }] },
                        ],
                        keyLevels: { support: [{ price: 140, reason: '매물대 하단이에요.' }] },
                        actionRecommendation: { entryPrices: [145], stopLoss: 135 },
                    },
                }),
            ]);
            const body = await (await get()).json();
            const brief = (body.levels as Array<Record<string, unknown>>).map((l) => [
                l.kind,
                l.price,
                l.note,
            ]);
            expect(brief).toEqual([
                ['support', 140, '매물대 하단'],
                ['entry', 145, undefined],
                ['stop', 135, undefined],
            ]);
            expect(body.drawings.levels.some((l: { kind: string }) => l.kind === 'pattern')).toBe(
                true,
            );
        });

        it('가격 목록: AI가 지지와 저항을 내지 않았으면 core의 것을 쪽마다 셋까지, 출처와 함께', async () => {
            m.getBars.mockResolvedValue(series(260, 3));
            m.analysis.mockResolvedValue([
                technical({ result: { actionRecommendation: { takeProfitPrices: [160] } } }),
            ]);
            const { levels, basic, drawings } = await (await get()).json();
            const of = (kind: string) =>
                (levels as Array<{ kind: string; price: number; note: string }>).filter(
                    (l) => l.kind === kind,
                );
            expect(of('target').map((l) => l.price)).toEqual([160]);
            for (const kind of ['support', 'resistance'] as const) {
                expect(of(kind).map((l) => l.note)).toEqual(
                    basic.levels[kind].map((l: { label: string }) => l.label),
                );
            }
            expect(of('support').length).toBe(3);
            // 차트에는 둘까지만 긋는다.
            expect(
                drawings.levels.filter((l: { kind: string }) => l.kind === 'support'),
            ).toHaveLength(2);
        });

        it('worst: 작도 계산이 던져도 기본 지지와 저항의 목록은 남는다', async () => {
            m.patternsFail = true;
            m.getBars.mockResolvedValue(series(260, 3));
            const { levels, drawings } = await (await get()).json();
            expect(drawings.levels).toEqual([]);
            expect(levels.length).toBeGreaterThan(0);
        });

        it('다른 시간축의 분석은 쓰지 않는다. 그 선과 가격은 이 차트의 것이 아니다', async () => {
            m.analysis.mockResolvedValue([technical({ timeframe: '1Hour' })]);
            const { drawings } = await (await get()).json();
            expect(drawings).toMatchObject({ lines: [], analyzedAt: null });
            expect(drawings.levels.some((l: { price: number }) => l.price === 140)).toBe(false);
        });

        it('AI 분석이 없으면 core의 참고 가격대를 긋는다: 지지는 가격 아래, 저항은 위, 둘씩까지. 캔들과 신호 표식은 제 묶음', async () => {
            m.getBars.mockResolvedValue(series(260, 3));
            const body = await (await get()).json();
            const last = body.bars.at(-1).close;
            const levels = body.drawings.levels as Array<{
                price: number;
                label: string;
                kind: string;
                layer: string;
            }>;
            expect(levels.length).toBeGreaterThan(0);
            expect(levels.length).toBeLessThanOrEqual(4);
            for (const l of levels) {
                expect(l.layer).toBe('기본 지지 / 저항');
                expect(l.label).toMatch(/^(지지|저항)$/);
                if (l.kind === 'support') expect(l.price).toBeLessThan(last);
                else expect(l.price).toBeGreaterThan(last);
            }
            for (const mk of body.drawings.markers as Array<{ layer: string }>) {
                expect(['캔들 패턴', '신호']).toContain(mk.layer);
            }
        });

        it('기본 분석의 크로스 표식을 보이는 봉에만 얹는다', async () => {
            // 길게 내리다 급하게 오른다: 20/50 골든크로스가 마지막 구간에서 난다.
            const closes = [
                ...Array.from({ length: 200 }, (_, i) => 200 - i * 0.4),
                ...Array.from({ length: 60 }, (_, i) => 120 + i * 2.5),
            ];
            const cross = closes.map((close, i) => ({
                time: 1_700_000_000 + i * DAY,
                open: close,
                high: close + 1,
                low: close - 1,
                close,
                volume: 1000,
            }));
            m.getBars.mockResolvedValue(cross);
            const body = await (await get()).json();
            const golden = body.basic.signals.filter(
                (s: { type: string }) => s.type === 'golden_cross',
            );
            const marks = body.drawings.markers.filter(
                (x: { label: string }) => x.label === '골든',
            );
            const visible = new Set(body.bars.map((b: { time: number }) => b.time));
            expect(marks).toEqual(
                golden
                    .filter((s: { time: number }) => visible.has(s.time))
                    .map((s: { time: number }) => ({
                        time: s.time,
                        label: '골든',
                        position: 'below',
                        tone: 'bullish',
                        layer: '신호',
                    })),
            );
        });

        it('캔들 패턴 표식은 저장된 분석이 없어도 붙는다 (보이는 봉, 시간순)', async () => {
            // 장악형은 내리던 종목에서만 뜻이 있다(core가 앞선 추세를 본다): 마지막 열두 봉을 내려 둔다.
            const withPattern = series(260).map((b, i) => {
                if (i < 248) return b;
                const close = 165 - (i - 248);
                return { ...b, open: close + 1, high: close + 1.2, low: close - 0.2, close };
            });
            const last = withPattern.length - 1;
            withPattern[last - 1] = {
                ...withPattern[last - 1]!,
                open: 152,
                high: 152.2,
                low: 150.8,
                close: 151,
            };
            withPattern[last] = {
                ...withPattern[last]!,
                open: 150.5,
                high: 154.2,
                low: 150.3,
                close: 154,
            };
            m.getBars.mockResolvedValue(withPattern);
            const { drawings, bars: visible } = await (await get()).json();
            expect(drawings.markers.length).toBeGreaterThan(0);
            const visibleTimes = new Set(visible.map((b: { time: number }) => b.time));
            const markerTimes = drawings.markers.map((x: { time: number }) => x.time);
            expect(markerTimes.every((x: number) => visibleTimes.has(x))).toBe(true);
            expect(markerTimes).toEqual([...markerTimes].sort((a, b) => a - b));
        });

        it('worst: 작도 계산이 던져도 차트는 나간다. 작도만 비운다', async () => {
            m.patternsFail = true;
            m.analysis.mockResolvedValue([technical()]);
            const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
            const res = await get();
            expect(res.status).toBe(200);
            const body = await res.json();
            expect(body.bars).toHaveLength(130);
            expect(body.drawings).toEqual({
                markers: [],
                lines: [],
                levels: [],
                patterns: [],
                analyzedAt: null,
            });
            warn.mockRestore();
        });
    });

    it('worst: 부가 정보(AI 분석, 규칙 설정) 조회가 실패해도 차트는 준다', async () => {
        m.analysis.mockRejectedValue(new Error('db down'));
        m.params.mockRejectedValue(new Error('db down'));
        const res = await get();
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.bars).toHaveLength(130);
        expect(body.analysis).toEqual([]);
        expect(body.rule).toBeNull();
    });
});
