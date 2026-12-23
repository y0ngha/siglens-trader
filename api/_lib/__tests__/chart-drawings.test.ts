import { describe, expect, it } from 'vitest';
import { filterAnalysisResult, type AnalysisResponse } from '@y0ngha/siglens-core';
import {
    analysisDrawings as withLayers,
    candlePatternMarkers,
    LAYER_KEY_LEVELS,
    LAYER_TRADE_PLAN,
} from '../chart-drawings';
import { ANALYSIS_TIER } from '../../../lib/analysis/types';

const DAY = 86_400;
const T0 = 1_700_000_000;
const t = (i: number) => T0 + i * DAY;
const times = new Set(Array.from({ length: 30 }, (_, i) => t(i)));
/** 선과 가격 자체를 보는 테스트는 묶음 이름(`layer`)을 떼고 본다. 묶음은 아래 '켜고 끄는 묶음'이 따로 본다. */
const plain = <T extends { layer?: string }>(rows: T[]) =>
    rows.map(({ layer: _layer, ...rest }) => rest);
const analysisDrawings = (...args: Parameters<typeof withLayers>) => {
    const d = withLayers(...args);
    return { ...d, markers: plain(d.markers), lines: plain(d.lines), levels: plain(d.levels) };
};

describe('candlePatternMarkers (siglens-core 캔들 패턴)', () => {
    /** 내리던 종목의 마지막 두 봉: 작은 음봉을 큰 양봉이 감싼다(상승 장악형). */
    function engulfing() {
        const bars = Array.from({ length: 30 }, (_, i) => {
            const close = 130 - i;
            return {
                time: t(i),
                open: close + 1,
                high: close + 1.2,
                low: close - 0.2,
                close,
                volume: 1000,
            };
        });
        bars[28] = { time: t(28), open: 102, high: 102.2, low: 100.8, close: 101, volume: 1000 };
        bars[29] = { time: t(29), open: 100.5, high: 104.2, low: 100.3, close: 104, volume: 3000 };
        return bars;
    }

    it('최근 봉의 패턴을 그 봉의 시각, 이름, 방향으로 돌려준다. 상승 패턴은 봉 아래', () => {
        const markers = candlePatternMarkers(engulfing());
        expect(markers.length).toBeGreaterThan(0);
        expect(markers.length).toBeLessThanOrEqual(2); // 다봉 하나 + 단봉 하나까지
        for (const m of markers) {
            expect(m.time).toBeGreaterThanOrEqual(t(15)); // 탐지 창은 최근 15봉
            expect(m.label).not.toBe('');
            expect(m.position).toBe(m.tone === 'bullish' ? 'below' : 'above');
        }
        expect(markers.some((m) => m.tone === 'bullish' && m.time === t(29))).toBe(true);
    });

    it('edge: 봉이 없으면 표식도 없다', () => {
        expect(candlePatternMarkers([])).toEqual([]);
    });
});

describe('analysisDrawings (저장된 AI 기술적 분석 → 선, 가격선)', () => {
    const overlay = {
        id: 'pattern:double_bottom:1',
        kind: 'pattern',
        skill: 'double_bottom',
        sourceRef: 'p1',
        variant: 'primary',
        segments: [
            {
                from: { time: t(3), price: 100 },
                to: { time: t(9), price: 110 },
                role: 'pattern',
                style: 'solid',
                pane: 'price',
            },
            {
                from: { time: t(9), price: 110 },
                to: { time: t(15), price: 101 },
                role: 'pattern',
                style: 'dashed',
                pane: 'price',
            },
        ],
        levels: [{ price: 110, fromTime: t(9), label: '넥라인' }],
        labels: [
            { at: { time: t(3), price: 100 }, text: 'B1', position: 'below' },
            { at: { time: t(9), price: 110 }, text: 'N', position: 'above' },
        ],
    };

    it('작도의 선분, 가격선, 글자를 꺼낸다. 같은 작도의 선은 같은 group', () => {
        const d = analysisDrawings(
            { chartOverlays: [overlay, { ...overlay, levels: [], labels: [] }] },
            times,
        );
        expect(d.lines).toEqual([
            {
                from: { time: t(3), value: 100 },
                to: { time: t(9), value: 110 },
                dashed: false,
                group: 0,
            },
            {
                from: { time: t(9), value: 110 },
                to: { time: t(15), value: 101 },
                dashed: true,
                group: 0,
            },
            {
                from: { time: t(3), value: 100 },
                to: { time: t(9), value: 110 },
                dashed: false,
                group: 1,
            },
            {
                from: { time: t(9), value: 110 },
                to: { time: t(15), value: 101 },
                dashed: true,
                group: 1,
            },
        ]);
        expect(d.levels).toEqual([{ price: 110, label: '넥라인', kind: 'pattern' }]);
        expect(d.markers).toEqual([
            { time: t(3), label: 'B1', position: 'below', tone: 'neutral' },
            { time: t(9), label: 'N', position: 'above', tone: 'neutral' },
        ]);
    });

    it('지지, 저항(종류별 3개까지)과 진입, 손절, 목표 가격선', () => {
        const d = analysisDrawings(
            {
                keyLevels: {
                    support: [{ price: 95 }, { price: 92 }, { price: 90 }, { price: 85 }],
                    resistance: [{ price: 120, reason: '전고점' }],
                },
                actionRecommendation: {
                    entryPrices: [98, 100],
                    stopLoss: 93,
                    takeProfitPrices: [115],
                },
            },
            times,
        );
        expect(d.levels).toEqual([
            { price: 95, label: '지지', kind: 'support' },
            { price: 92, label: '지지', kind: 'support' },
            { price: 90, label: '지지', kind: 'support' },
            { price: 120, label: '저항', kind: 'resistance', note: '전고점' },
            { price: 98, label: 'AI 진입', kind: 'entry' },
            { price: 100, label: 'AI 진입', kind: 'entry' },
            { price: 93, label: 'AI 손절', kind: 'stop' },
            { price: 115, label: 'AI 목표', kind: 'target' },
        ]);
        expect(d.lines).toEqual([]);
    });

    it.each([
        ['피봇 S3 지지선 부근이에요.', '피봇 S3 지지선 부근'],
        ['20일선 저항 구간입니다.', '20일선 저항 구간'],
        ['전고점 — **매물대**', '전고점, 매물대'],
        // 문장의 끝이 아닌 자리의 말은 그대로 둔다.
        ['이예요 상표의 저항', '이예요 상표의 저항'],
        ['', undefined],
        [42, undefined],
    ])('지지, 저항의 근거는 이름처럼 짧게 적는다: %s', (reason, note) => {
        const d = analysisDrawings({ keyLevels: { support: [{ price: 95, reason }] } }, times);
        expect(d.levels[0]!.note).toBe(note);
    });

    it('core가 손절, 목표를 고쳤으면(reconciledLevels) 고친 값을 긋는다. AI의 틀린 값을 주문 화면에 긋지 않는다', () => {
        const d = analysisDrawings(
            {
                actionRecommendation: {
                    entryPrices: [100],
                    stopLoss: 130, // 진입가보다 높은 손절 — core가 검증에서 걸렀다
                    takeProfitPrices: [90, 115],
                    reconciledLevels: { stopLoss: 94, takeProfitPrices: [108, 115] },
                },
            },
            times,
        );
        expect(d.levels).toEqual([
            { price: 100, label: 'AI 진입', kind: 'entry' },
            { price: 94, label: 'AI 손절', kind: 'stop' },
            { price: 108, label: 'AI 목표', kind: 'target' },
            { price: 115, label: 'AI 목표', kind: 'target' },
        ]);
    });

    it('JSON 문자열로 저장된 결과도 읽는다', () => {
        const d = analysisDrawings(
            JSON.stringify({ actionRecommendation: { stopLoss: 93 } }),
            times,
        );
        expect(d.levels).toEqual([{ price: 93, label: 'AI 손절', kind: 'stop' }]);
    });

    it('worst: 틀린 선만 버린다. 차트에 없는 봉, RSI pane, 거꾸로 된 선, 숫자가 아닌 가격', () => {
        const seg = (over: object) => ({ ...overlay.segments[0], ...over });
        const d = analysisDrawings(
            {
                chartOverlays: [
                    {
                        segments: [
                            seg({}),
                            seg({ from: { time: t(99), price: 100 } }), // 보이는 구간 밖
                            seg({ pane: 'rsi' }),
                            seg({ to: { time: t(3), price: 110 } }), // 길이 0
                            seg({ to: { time: t(9), price: 'NaN' } }),
                            seg({ to: { time: t(9), price: 0 } }),
                            null,
                        ],
                        levels: [{ price: -1, label: 'x' }, { price: Number.NaN }, { price: 105 }],
                        labels: [
                            { at: { time: t(99), price: 1 }, text: '밖' },
                            { at: { time: t(3), price: 100 }, text: '' },
                        ],
                    },
                    'junk',
                ],
                keyLevels: { support: 'none', resistance: [{ price: '120' }, null] },
                actionRecommendation: {
                    entryPrices: [null, 0],
                    stopLoss: '93',
                    takeProfitPrices: 115,
                },
            },
            times,
        );
        expect(d.lines).toHaveLength(1);
        expect(d.levels).toEqual([{ price: 105, label: '', kind: 'pattern' }]);
        expect(d.markers).toEqual([]);
    });

    it.each([null, undefined, 'not json', 42, [], { chartOverlays: {} }])(
        'edge: 결과가 %j면 빈 작도',
        (result) => {
            expect(analysisDrawings(result, times)).toEqual({
                markers: [],
                lines: [],
                levels: [],
                patterns: [],
            });
        },
    );

    it('그려진 작도의 이름을 낸다: 패턴은 AI가 낸 이름, 나머지는 종류 이름, 아무것도 못 그린 작도는 뺀다', () => {
        const seg = (a: number, b: number) => ({
            pane: 'price',
            from: { time: t(a), price: 100 },
            to: { time: t(b), price: 110 },
        });
        const result = {
            patternSummaries: [
                { candidateId: 'pattern:head_and_shoulders:1', patternName: '헤드앤숄더' },
                { candidateId: 'pattern:gone:1', patternName: '화면 밖 패턴' },
            ],
            chartOverlays: [
                { id: 'pattern:head_and_shoulders:1', kind: 'pattern', segments: [seg(1, 5)] },
                // 보이는 봉 밖의 점뿐이라 그려지지 않는다.
                {
                    id: 'pattern:gone:1',
                    kind: 'pattern',
                    segments: [
                        {
                            pane: 'price',
                            from: { time: 1, price: 100 },
                            to: { time: 2, price: 110 },
                        },
                    ],
                },
                { id: 'elliott:1', kind: 'elliott', segments: [seg(2, 6)] },
                { id: 'fib:1', kind: 'fibonacci', levels: [{ price: 105, label: '50%' }] },
                { id: 'fib:2', kind: 'fibonacci', segments: [seg(3, 7)] },
                { id: 'x:1', kind: 'unknown', segments: [seg(3, 8)] },
            ],
        };
        expect(analysisDrawings(result, times, 100).patterns).toEqual([
            '헤드앤숄더',
            '엘리어트 파동',
            '피보나치',
        ]);
    });

    it('패턴 가격선은 지금 가격에 가까운 4개까지: 피보나치 11개가 가격축을 덮지 않는다', () => {
        const prices = [160.4, 153.5, 148, 142.4, 134.5, 171.5, 184.2, 200.5, 52.6, 20.3, 118.2];
        const result = {
            chartOverlays: [
                { levels: prices.slice(0, 6).map((price) => ({ price, label: `p${price}` })) },
                { levels: prices.slice(6).map((price) => ({ price, label: `p${price}` })) },
            ],
            keyLevels: { support: [{ price: 137 }], resistance: [{ price: 145 }] },
        };
        const near = analysisDrawings(result, times, 141.44).levels;
        expect(near.filter((l) => l.kind === 'pattern').map((l) => l.price)).toEqual([
            142.4, 148, 134.5, 153.5,
        ]);
        // 지지·저항은 그 수에 들지 않는다.
        expect(near.filter((l) => l.kind !== 'pattern')).toHaveLength(2);
        // 지금 가격을 모르면 AI가 낸 순서대로 4개.
        expect(
            analysisDrawings(result, times)
                .levels.filter((l) => l.kind === 'pattern')
                .map((l) => l.price),
        ).toEqual([160.4, 153.5, 148, 142.4]);
    });

    it('켜고 끄는 묶음: 작도는 제 이름으로, 이름 없는 작도는 기타로, 지지 / 저항과 매매 가격은 따로 묶는다', () => {
        const seg = (a: number, b: number) => ({
            pane: 'price',
            from: { time: t(a), price: 100 },
            to: { time: t(b), price: 110 },
        });
        const d = withLayers(
            {
                patternSummaries: [{ candidateId: 'p1', patternName: '이중 바닥' }],
                chartOverlays: [
                    {
                        id: 'p1',
                        kind: 'pattern',
                        segments: [seg(1, 5)],
                        levels: [
                            { price: 120, label: 'breakout' },
                            { price: 90, label: 'target' },
                        ],
                        labels: [{ at: { time: t(3), price: 100 }, text: 'B1' }],
                    },
                    { id: 'f1', kind: 'fibonacci', levels: [{ price: 105, label: '50%' }] },
                    { id: 'x1', kind: 'unknown', segments: [seg(2, 6)] },
                ],
                keyLevels: { support: [{ price: 95 }], resistance: [{ price: 125 }] },
                actionRecommendation: { entryPrices: [101], stopLoss: 93, takeProfitPrices: [118] },
            },
            times,
            100,
        );
        expect(d.lines.map((l) => l.layer)).toEqual(['이중 바닥', '기타 작도']);
        expect(d.markers.map((m) => m.layer)).toEqual(['이중 바닥']);
        expect(Object.fromEntries(d.levels.map((l) => [l.label, l.layer]))).toEqual({
            돌파선: '이중 바닥',
            목표가: '이중 바닥',
            '50%': '피보나치',
            지지: LAYER_KEY_LEVELS,
            저항: LAYER_KEY_LEVELS,
            'AI 진입': LAYER_TRADE_PLAN,
            'AI 손절': LAYER_TRADE_PLAN,
            'AI 목표': LAYER_TRADE_PLAN,
        });
    });

    it.each([
        ['breakout', '돌파선'],
        ['invalidation', '무효화'],
        ['wave5_cap', '5파 상한'],
        ['target', '목표가'],
        ['target 161.8%', '목표가 161.8%'],
        ['61.8%', '61.8%'],
    ])('가격선의 이름 %s → %s, 가격은 호가 단위로 맞춘다', (from, to) => {
        const d = analysisDrawings(
            {
                chartOverlays: [
                    {
                        id: 'x',
                        kind: 'elliott',
                        levels: [
                            { price: 135.47353999999999, label: from },
                            { price: 0.123456, label: from },
                        ],
                    },
                ],
            },
            times,
            100,
        );
        expect(d.levels.map((l) => [l.label, l.price])).toEqual([
            [to, 135.47],
            [to, 0.1235],
        ]);
    });

    it('패턴의 돌파선(이중 바닥, 삼중 천장, 컵앤핸들의 넥라인)은 상한 밖에서 늘 긋는다', () => {
        const result = {
            chartOverlays: [
                // 지금 가격에서 가장 먼 레벨이지만 돌파선이라 잘리지 않는다.
                { kind: 'pattern', levels: [{ price: 200, label: 'breakout' }] },
                {
                    kind: 'fibonacci',
                    levels: [141, 142, 143, 144, 145].map((price) => ({
                        price,
                        label: `f${price}`,
                    })),
                },
            ],
        };
        const { levels } = analysisDrawings(result, times, 141.44);
        expect(levels[0]).toEqual({ price: 200, label: '돌파선', kind: 'pattern' });
        // 돌파선 1 + 가까운 4개.
        expect(levels.map((l) => l.price)).toEqual([200, 141, 142, 143, 144]);
    });

    it('돌파선만 그려진 패턴도 그려진 작도로 센다', () => {
        const result = {
            chartOverlays: [
                { kind: 'pattern', id: 'c1', levels: [{ price: 150, label: 'breakout' }] },
                { kind: 'pattern', id: 'c2', levels: [{ price: 'x', label: 'breakout' }] },
            ],
            patternSummaries: [
                { candidateId: 'c1', patternName: '이중 바닥' },
                { candidateId: 'c2', patternName: '컵앤핸들' },
            ],
        };
        expect(analysisDrawings(result, times, 140).patterns).toEqual(['이중 바닥']);
    });
});

/**
 * "회원으로 연결" — siglens-core는 등급(`Tier`)에 따라 분석 결과의 가격 정보를 걸러 낸다. 비회원(`free`)에게는
 * 지지·저항·진입·손절·목표가 잠기고, 회원(`member`)부터 열린다. 차트의 AI 작도는 그 가격들로 그리므로,
 * 이 앱이 분석을 내는 등급(`ANALYSIS_TIER`)이 회원 등급의 정보를 모두 받아야 작도가 선다.
 */
describe('AI 작도는 회원 등급의 분석에서 나온다 (siglens-core 등급 필터)', () => {
    const analysis = {
        summary: '요약',
        trend: 'bearish',
        riskLevel: 'high',
        indicatorResults: [],
        patternSummaries: [],
        strategyResults: [],
        candlePatterns: [],
        trendlines: [],
        chartOverlays: [
            {
                segments: [
                    {
                        pane: 'price',
                        from: { time: t(1), price: 120 },
                        to: { time: t(9), price: 110 },
                    },
                ],
                levels: [{ price: 118, label: 'breakout' }],
            },
        ],
        keyLevels: {
            support: [{ price: 101, reason: '' }],
            resistance: [{ price: 125, reason: '' }],
        },
        priceTargets: {},
        actionRecommendation: {
            entryPrices: [108],
            stopLoss: 99,
            takeProfitPrices: [130],
        },
    } as unknown as AnalysisResponse;
    const kinds = (tier: Parameters<typeof filterAnalysisResult>[1]) =>
        analysisDrawings(filterAnalysisResult(analysis, tier).result, times, 110)
            .levels.map((l) => l.kind)
            .sort();

    it('이 앱의 분석 등급은 회원 등급이 받는 것을 하나도 잃지 않는다', () => {
        expect(filterAnalysisResult(analysis, ANALYSIS_TIER).lockedInfoDepth).toEqual(
            filterAnalysisResult(analysis, 'member').lockedInfoDepth,
        );
        expect(filterAnalysisResult(analysis, ANALYSIS_TIER).lockedInfoDepth).toEqual([]);
        expect(kinds(ANALYSIS_TIER)).toEqual(kinds('member'));
        expect(kinds(ANALYSIS_TIER)).toEqual([
            'entry',
            'pattern',
            'resistance',
            'stop',
            'support',
            'target',
        ]);
    });

    it('비회원 등급이면 지지, 저항, 진입, 손절, 목표가 그려지지 않는다. 등급을 내리면 작도가 사라진다', () => {
        const locked = filterAnalysisResult(analysis, 'free').lockedInfoDepth;
        expect(locked).toEqual(expect.arrayContaining(['entry', 'stoploss', 'target']));
        expect(kinds('free')).toEqual(['pattern']);
    });
});
