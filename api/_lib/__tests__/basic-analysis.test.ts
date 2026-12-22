import { calculateIndicators, type Bar, type IndicatorResult } from '@y0ngha/siglens-core';
import { describe, expect, it } from 'vitest';
import { basicAnalysis, signalMarkers, SIGNAL_LABELS, type BasicSignal } from '../basic-analysis';

const DAY = 86_400;
// 2026-12-21(월) 00:00 UTC부터 하루씩. 마지막 봉의 날짜를 테스트가 고른다.
const bars = (closes: number[], lastTime: number, volumes?: number[]): Bar[] =>
    closes.map((close, i) => ({
        time: lastTime - (closes.length - 1 - i) * DAY,
        open: close,
        high: close + 1,
        low: close - 1,
        close,
        volume: volumes?.[i] ?? 1000,
    }));
const DEC_22 = Date.UTC(2026, 11, 22) / 1000;
/** 12-22(화) 10:00 ET: 정규장 중. */
const OPEN = new Date('2026-12-22T15:00:00Z');
/** 12-22(화) 18:00 ET: 장 마감 뒤. */
const CLOSED = new Date('2026-12-22T23:00:00Z');
const rising = Array.from({ length: 260 }, (_, i) => 100 + i * 0.5);
const falling = Array.from({ length: 260 }, (_, i) => 300 - i * 0.5);

describe('basicAnalysis', () => {
    it('오르기만 한 봉: 상승 추세, 정배열, 이동평균 넷의 마지막 값', () => {
        const b = bars(rising, DEC_22);
        const result = basicAnalysis(b, calculateIndicators(b), true, CLOSED);
        expect(result.trend).toBe('uptrend');
        expect(result.maAlignment).toBe('bullish');
        expect(Object.keys(result.ma)).toEqual(['5', '20', '60', '120']);
        // 5일선 = 마지막 다섯 종가의 평균.
        expect(result.ma['5']).toBeCloseTo((rising.at(-1)! + rising.at(-5)!) / 2, 6);
        expect(result.ma['5']!).toBeGreaterThan(result.ma['120']!);
    });

    it('내리기만 한 봉은 역배열, 섞이면 혼조, 봉이 모자라면 배열을 말하지 않는다', () => {
        const down = bars(falling, DEC_22);
        expect(basicAnalysis(down, calculateIndicators(down), true, CLOSED).maAlignment).toBe(
            'bearish',
        );
        // 길게 내리다 막판 사흘만 튀면 5, 20일선은 올라가지만 60일선은 아직 120일선 아래다.
        const mixedCloses = [...falling.slice(0, 257), 400, 400, 400];
        const mixed = bars(mixedCloses, DEC_22);
        expect(basicAnalysis(mixed, calculateIndicators(mixed), true, CLOSED).maAlignment).toBe(
            'mixed',
        );
        const short = bars(rising.slice(0, 30), DEC_22);
        const r = basicAnalysis(short, calculateIndicators(short), true, CLOSED);
        expect(r.maAlignment).toBeNull();
        expect(r.ma['120']).toBeNull();
        expect(r.ma['5']).not.toBeNull();
    });

    describe('거래량: 마지막으로 끝난 봉 ÷ 그 앞 20봉 평균', () => {
        const volumes = Array.from({ length: 260 }, () => 1000);
        volumes[258] = 3000; // 어제
        volumes[259] = 200; // 오늘(장중이면 아직 덜 찼다)
        const b = bars(rising, DEC_22, volumes);
        const ind = calculateIndicators(b);

        it('일봉, 장중, 마지막 봉이 오늘: 오늘 봉은 건너뛰고 어제 봉으로 본다', () => {
            expect(basicAnalysis(b, ind, true, OPEN).volumeRatio).toBeCloseTo(3, 6);
        });
        it('일봉, 장 마감 뒤: 오늘 봉이 끝났으니 오늘 봉으로 본다', () => {
            // 앞 20봉 평균 = (19 × 1000 + 3000) / 20 = 1100.
            expect(basicAnalysis(b, ind, true, CLOSED).volumeRatio).toBeCloseTo(200 / 1100, 6);
        });
        it('일봉, 장중이어도 마지막 봉이 어제 것이면 그 봉으로 본다', () => {
            const yesterday = bars(rising, DEC_22 - DAY, volumes);
            expect(
                basicAnalysis(yesterday, calculateIndicators(yesterday), true, OPEN).volumeRatio,
            ).toBeCloseTo(200 / 1100, 6);
        });
        it('분봉은 장중이면 마지막 봉이 늘 차는 중이다', () => {
            expect(basicAnalysis(b, ind, false, OPEN).volumeRatio).toBeCloseTo(3, 6);
            expect(basicAnalysis(b, ind, false, CLOSED).volumeRatio).toBeCloseTo(200 / 1100, 6);
        });
        it('edge: 봉이 21개 미만이거나 평균이 0이면 null', () => {
            const few = bars(rising.slice(0, 20), DEC_22);
            expect(
                basicAnalysis(few, calculateIndicators(few), true, CLOSED).volumeRatio,
            ).toBeNull();
            const silent = bars(
                rising,
                DEC_22,
                rising.map(() => 0),
            );
            expect(
                basicAnalysis(silent, calculateIndicators(silent), true, CLOSED).volumeRatio,
            ).toBeNull();
            expect(basicAnalysis([], calculateIndicators([]), true, OPEN).volumeRatio).toBeNull();
        });
    });

    it('신호: core가 찾은 것에 이름과 봉 시각을 붙여 최신순으로 낸다', () => {
        // 길게 내리다 급하게 오르면 교차 신호가 난다.
        const closes = [
            ...Array.from({ length: 200 }, (_, i) => 200 - i * 0.4),
            ...Array.from({ length: 60 }, (_, i) => 120 + i * 2.5),
        ];
        const b = bars(closes, DEC_22);
        const { signals } = basicAnalysis(b, calculateIndicators(b), true, CLOSED);
        expect(signals.length).toBeGreaterThan(0);
        for (const s of signals) {
            expect(s.label).toBe(SIGNAL_LABELS[s.type]);
            expect(b.some((bar) => bar.time === s.time)).toBe(true);
            expect(['bullish', 'bearish']).toContain(s.direction);
            expect(['confirmed', 'expected']).toContain(s.phase);
        }
        expect(signals.map((s) => s.time)).toEqual(
            [...signals.map((s) => s.time)].sort((a, b2) => b2 - a),
        );
    });

    it('edge: 지표에 이동평균이 없으면 값은 null이다', () => {
        const b = bars(rising, DEC_22);
        const ind = { ...calculateIndicators(b), ma: {} } as IndicatorResult;
        const r = basicAnalysis(b, ind, true, CLOSED);
        expect(r.ma).toEqual({ '5': null, '20': null, '60': null, '120': null });
        expect(r.maAlignment).toBeNull();
    });

    it('이름표는 줄표와 가운뎃점 없이 쓴다', () => {
        for (const label of Object.values(SIGNAL_LABELS)) expect(label).not.toMatch(/[—·]/);
    });
});

describe('signalMarkers', () => {
    const signal = (over: Partial<BasicSignal>): BasicSignal => ({
        type: 'golden_cross',
        label: '골든크로스(20/50)',
        direction: 'bullish',
        phase: 'confirmed',
        time: 100,
        ...over,
    });
    it('크로스와 다이버전스만 차트에 찍는다: 상승은 봉 아래, 하락은 봉 위', () => {
        expect(
            signalMarkers([
                signal({}),
                signal({ type: 'death_cross', direction: 'bearish', time: 200 }),
                signal({ type: 'rsi_bullish_divergence', phase: 'expected', time: 300 }),
                signal({ type: 'rsi_bearish_divergence', direction: 'bearish', time: 400 }),
                // 과매수, MACD 교차 등은 패널에만 적는다(차트를 덮지 않게).
                signal({ type: 'rsi_overbought', direction: 'bearish' }),
                signal({ type: 'macd_bullish_cross' }),
            ]),
        ).toEqual([
            { time: 100, label: '골든', position: 'below', tone: 'bullish' },
            { time: 200, label: '데드', position: 'above', tone: 'bearish' },
            { time: 300, label: '상승 다이버전스', position: 'below', tone: 'bullish' },
            { time: 400, label: '하락 다이버전스', position: 'above', tone: 'bearish' },
        ]);
        expect(signalMarkers([])).toEqual([]);
    });
});
