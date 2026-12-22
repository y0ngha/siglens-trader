import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
    auth: vi.fn(),
    getBars: vi.fn(),
    analysis: vi.fn(),
    params: vi.fn(),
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
}));
vi.mock('../../lib/data/fmp-market-data-provider', () => ({
    getMarketDataProvider: () => ({ getBars: (...a: unknown[]) => m.getBars(...a) }),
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
    m.patternsFail = false;
    m.auth.mockResolvedValue(true);
    m.getBars.mockResolvedValue(series(260));
    m.analysis.mockResolvedValue([]);
    m.params.mockResolvedValue({ rsiEntry: 10 });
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

    it('siglens-core 지표의 마지막 값을 싣는다 (계속 오른 종목: RSI 100, 밴드가 가격을 감싼다)', async () => {
        const { indicators, bars } = await (await get()).json();
        expect(indicators.rsi14).toBe(100);
        expect(indicators.macdHistogram).toEqual(expect.any(Number));
        expect(indicators.bollingerUpper).toBeGreaterThan(indicators.bollingerLower);
        expect(indicators.bollingerUpper).toBeGreaterThan(bars.at(-1).close - 5);
    });

    it('봇 규칙의 판독: 200일선 위에서 RSI(2)가 진입 기준 아래면 신호 구간', async () => {
        m.getBars.mockResolvedValue(series(260, 3));
        const { rule } = await (await get()).json();
        expect(rule).toMatchObject({ aboveTrend: true, rsiEntry: 10, entrySignal: true });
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

    it('저장된 AI 분석은 유형마다 최신 한 건: 신호와 요약만 추린다', async () => {
        m.analysis.mockResolvedValue([
            {
                analysisType: 'technical',
                result: { trend: 'bullish', summary: '상승 추세 유지', huge: 'x'.repeat(100) },
                analyzedAt: '2026-12-22T15:00:00Z',
            },
            { analysisType: 'technical', result: { trend: 'bearish' }, analyzedAt: '2026-12-01' },
            {
                analysisType: 'news',
                result: JSON.stringify({ overallSentiment: 'neutral' }),
                analyzedAt: null,
            },
            { analysisType: 'fundamental', result: 'not json', analyzedAt: null },
            { analysisType: 'entry_review', result: null, analyzedAt: null },
        ]);
        const { analysis } = await (await get()).json();
        expect(analysis).toEqual([
            {
                type: 'technical',
                signal: 'bullish',
                summary: '상승 추세 유지',
                analyzedAt: '2026-12-22T15:00:00Z',
            },
            { type: 'news', signal: 'neutral', summary: null, analyzedAt: null },
            { type: 'fundamental', signal: null, summary: null, analyzedAt: null },
            { type: 'entry_review', signal: null, summary: null, analyzedAt: null },
        ]);
    });

    it.each([
        ['조회가 던짐', () => m.getBars.mockRejectedValue(new Error('FMP 429')), 'FMP 429'],
        ['문자열을 던짐', () => m.getBars.mockRejectedValue('boom'), 'boom'],
        ['빈 계열', () => m.getBars.mockResolvedValue([]), '일봉이 없습니다'],
        ['배열이 아님', () => m.getBars.mockResolvedValue(null), '일봉이 없습니다'],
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
                },
            ]);
            expect(drawings.levels).toEqual([
                { price: 140, label: '지지', kind: 'support' },
                { price: 135, label: '손절', kind: 'stop' },
            ]);
            expect(drawings.analyzedAt).toBe('2026-12-21T20:45:00.000Z');
        });

        it('다른 시간축의 분석은 쓰지 않는다. 그 선과 가격은 이 차트의 것이 아니다', async () => {
            m.analysis.mockResolvedValue([technical({ timeframe: '1Hour' })]);
            const { drawings } = await (await get()).json();
            expect(drawings).toMatchObject({ lines: [], levels: [], analyzedAt: null });
        });

        it('캔들 패턴 표식은 저장된 분석이 없어도 붙는다 (보이는 봉, 시간순)', async () => {
            const withPattern = series(260);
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
