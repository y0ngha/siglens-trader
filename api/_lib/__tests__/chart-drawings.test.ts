import { describe, expect, it } from 'vitest';
import { analysisDrawings, candlePatternMarkers } from '../chart-drawings';

const DAY = 86_400;
const T0 = 1_700_000_000;
const t = (i: number) => T0 + i * DAY;
const times = new Set(Array.from({ length: 30 }, (_, i) => t(i)));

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

    it('최근 봉의 패턴을 그 봉의 시각·이름·방향으로 돌려준다 — 상승 패턴은 봉 아래', () => {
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

describe('analysisDrawings (저장된 AI 기술적 분석 → 선·가격선)', () => {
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

    it('작도의 선분·가격선·글자를 꺼낸다 — 같은 작도의 선은 같은 group', () => {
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

    it('지지·저항(종류별 3개까지)과 진입·손절·목표 가격선', () => {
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
            { price: 120, label: '저항', kind: 'resistance' },
            { price: 98, label: '진입', kind: 'entry' },
            { price: 100, label: '진입', kind: 'entry' },
            { price: 93, label: '손절', kind: 'stop' },
            { price: 115, label: '목표', kind: 'target' },
        ]);
        expect(d.lines).toEqual([]);
    });

    it('core가 손절·목표를 고쳤으면(reconciledLevels) 고친 값을 긋는다 — AI의 틀린 값을 주문 화면에 긋지 않는다', () => {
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
            { price: 100, label: '진입', kind: 'entry' },
            { price: 94, label: '손절', kind: 'stop' },
            { price: 108, label: '목표', kind: 'target' },
            { price: 115, label: '목표', kind: 'target' },
        ]);
    });

    it('JSON 문자열로 저장된 결과도 읽는다', () => {
        const d = analysisDrawings(
            JSON.stringify({ actionRecommendation: { stopLoss: 93 } }),
            times,
        );
        expect(d.levels).toEqual([{ price: 93, label: '손절', kind: 'stop' }]);
    });

    it('worst: 틀린 선만 버린다 — 차트에 없는 봉, RSI pane, 거꾸로 된 선, 숫자가 아닌 가격', () => {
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
            expect(analysisDrawings(result, times)).toEqual({ markers: [], lines: [], levels: [] });
        },
    );
});
