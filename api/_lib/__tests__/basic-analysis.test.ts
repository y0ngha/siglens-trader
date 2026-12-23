import { calculateIndicators, type Bar } from '@y0ngha/siglens-core';
import { describe, expect, it } from 'vitest';
import {
    basicAnalysis,
    FLOW_BARS,
    indicatorFlows,
    levelName,
    signalMarkers,
    SIGNAL_LABELS,
    type BasicSignal,
} from '../basic-analysis';

const DAY = 86_400;
const bars = (closes: number[]): Bar[] =>
    closes.map((close, i) => ({
        time: 1_700_000_000 + i * DAY,
        open: close - 0.5,
        high: close + 1,
        low: close - 1,
        close,
        volume: 1000 + (i % 7) * 100,
    }));
/** 물결치며 오르거나 내리는 종가. 고점과 저점이 생겨야 core가 구조를 읽는다. */
const wave = (n: number, slope: number, base = 100) =>
    Array.from({ length: n }, (_, i) => base + i * slope + Math.sin(i / 5) * 4);
const read = (closes: number[], timeframe: '1Day' | '1Hour' = '1Day') => {
    const b = bars(closes);
    return { b, result: basicAnalysis(b, calculateIndicators(b), timeframe) };
};

describe('basicAnalysis (계산은 전부 siglens-core)', () => {
    it('오르는 종목: 상승 추세, 정배열, 고점과 저점이 높아지는 추세장', () => {
        const { result } = read(wave(260, 0.5));
        expect(result.trend).toBe('uptrend');
        expect(result.maStack).toBe('bullish');
        expect(result.structure).toMatchObject({ swingStructure: 'HH_HL', regime: 'trending' });
        expect(result.structure.adx).toBeGreaterThan(25);
        expect(Object.keys(result.ma)).toEqual(['5', '20', '60', '120']);
        expect(result.ma['5']!).toBeGreaterThan(result.ma['120']!);
    });

    it('이동평균은 core 지표의 마지막 값 그대로다', () => {
        const closes = wave(260, 0.5);
        const { b, result } = read(closes);
        const indicators = calculateIndicators(b);
        for (const period of [5, 20, 60, 120]) {
            expect(result.ma[String(period)]).toBe(indicators.ma[period]!.at(-1));
        }
        expect(result.volume).toMatchObject({
            mfi: indicators.mfi.at(-1),
            cmf: indicators.cmf.at(-1),
        });
        expect(result.volume.mfi).toBeGreaterThanOrEqual(0);
        expect(result.volume.mfi).toBeLessThanOrEqual(100);
    });

    it('가까운 지지는 지금 가격 아래, 저항은 위: 각 3개까지, 가까운 순', () => {
        const closes = wave(260, -0.3, 200);
        const { result } = read(closes);
        const price = closes.at(-1)!;
        const { support, resistance } = result.levels;
        expect(support.length).toBeGreaterThan(0);
        expect(support.length).toBeLessThanOrEqual(3);
        expect(resistance.length).toBeLessThanOrEqual(3);
        for (const l of support) expect(l.price).toBeLessThan(price);
        for (const l of resistance) expect(l.price).toBeGreaterThan(price);
        expect(support.map((l) => l.price)).toEqual(
            [...support.map((l) => l.price)].sort((a, b) => b - a),
        );
        expect(resistance.map((l) => l.price)).toEqual(
            [...resistance.map((l) => l.price)].sort((a, b) => a - b),
        );
        for (const l of [...support, ...resistance]) expect(l.label).not.toBe('');
    });

    it('시간축을 core에 넘긴다: 같은 봉이라도 구간이 달라질 수 있고, 결과의 모양은 같다', () => {
        const hour = read(wave(260, 0.5), '1Hour').result;
        expect(['HH_HL', 'LH_LL', 'mixed']).toContain(hour.structure.swingStructure);
        expect(['trending', 'ranging']).toContain(hour.structure.regime);
    });

    it('이동평균 배열: 기간순으로 엄격히 줄면 정배열, 늘면 역배열, 그 밖은 혼조', () => {
        const falling0 = Array.from({ length: 260 }, (_, i) => 300 - i * 0.5);
        expect(read(falling0).result.maStack).toBe('bearish');
        // 길게 내리다 막판 사흘만 튀면 5, 20일선은 올라가지만 60일선은 아직 120일선 아래다.
        const falling = Array.from({ length: 257 }, (_, i) => 300 - i * 0.5);
        expect(read([...falling, 400, 400, 400]).result.maStack).toBe('mixed');
        // 값이 같으면(움직이지 않은 종목) 어느 쪽도 아니다.
        expect(read(Array.from({ length: 260 }, () => 100)).result.maStack).toBe('mixed');
    });

    describe('거래량 비율: 마지막으로 끝난 봉 ÷ 그 앞 20봉 평균', () => {
        const DEC_22 = Date.UTC(2026, 11, 22) / 1000;
        /** 12-22(화) 10:00 ET: 정규장 중. */
        const OPEN = new Date('2026-12-22T15:00:00Z');
        /** 12-22(화) 18:00 ET: 장 마감 뒤. */
        const CLOSED = new Date('2026-12-22T23:00:00Z');
        const series = (lastTime: number, volumes: number[]): Bar[] =>
            volumes.map((volume, i) => ({
                time: lastTime - (volumes.length - 1 - i) * DAY,
                open: 100,
                high: 101,
                low: 99,
                close: 100 + i * 0.1,
                volume,
            }));
        const volumes = Array.from({ length: 260 }, () => 1000);
        volumes[258] = 3000; // 어제
        volumes[259] = 200; // 오늘(장중이면 아직 덜 찼다)
        const ratio = (b: Bar[], timeframe: '1Day' | '5Min', now: Date) =>
            basicAnalysis(b, calculateIndicators(b), timeframe, now).volume.ratio;

        it('일봉, 장중, 마지막 봉이 오늘: 오늘 봉은 건너뛰고 어제 봉으로 본다', () => {
            expect(ratio(series(DEC_22, volumes), '1Day', OPEN)).toBeCloseTo(3, 6);
        });
        it('일봉, 장 마감 뒤: 오늘 봉이 끝났으니 오늘 봉으로 본다', () => {
            // 앞 20봉 평균 = (19 × 1000 + 3000) / 20 = 1100.
            expect(ratio(series(DEC_22, volumes), '1Day', CLOSED)).toBeCloseTo(200 / 1100, 6);
        });
        it('일봉, 장중이어도 마지막 봉이 어제 것이면 그 봉으로 본다', () => {
            expect(ratio(series(DEC_22 - DAY, volumes), '1Day', OPEN)).toBeCloseTo(200 / 1100, 6);
        });
        it('분봉은 제 길이가 지나면 끝난 봉이다. 시간축을 core에 그대로 넘긴다', () => {
            const opened = OPEN.getTime() / 1000;
            const later = (seconds: number) => new Date((opened + seconds) * 1000);
            expect(ratio(series(opened, volumes), '5Min', later(299))).toBeCloseTo(3, 6);
            expect(ratio(series(opened, volumes), '5Min', later(300))).toBeCloseTo(200 / 1100, 6);
        });
        it('edge: 봉이 21개 미만이거나 평균이 0이면 null', () => {
            expect(ratio(series(DEC_22, volumes.slice(0, 20)), '1Day', CLOSED)).toBeNull();
            expect(
                ratio(
                    series(
                        DEC_22,
                        volumes.map(() => 0),
                    ),
                    '1Day',
                    CLOSED,
                ),
            ).toBeNull();
            expect(ratio([], '1Day', OPEN)).toBeNull();
        });
    });

    it('신호: core가 찾은 것에 이름과 봉 시각을 붙여 최신순으로 낸다', () => {
        // 길게 내리다 급하게 오르면 교차 신호가 난다.
        const closes = [
            ...Array.from({ length: 200 }, (_, i) => 200 - i * 0.4),
            ...Array.from({ length: 60 }, (_, i) => 120 + i * 2.5),
        ];
        const { b, result } = read(closes);
        expect(result.signals.length).toBeGreaterThan(0);
        for (const s of result.signals) {
            expect(s.label).toBe(SIGNAL_LABELS[s.type]);
            expect(b.some((bar) => bar.time === s.time)).toBe(true);
            expect(['bullish', 'bearish']).toContain(s.direction);
            expect(['confirmed', 'expected']).toContain(s.phase);
        }
        expect(result.signals.map((s) => s.time)).toEqual(
            [...result.signals.map((s) => s.time)].sort((a, b2) => b2 - a),
        );
    });

    it('edge: 봉이 적으면 있는 것만 준다(장기 이동평균, ADX, 거래량 지표는 null)', () => {
        const short = read(wave(30, 0.5)).result;
        expect(short.ma['120']).toBeNull();
        expect(short.ma['5']).not.toBeNull();
        const tiny = read(wave(3, 0.5)).result;
        expect(tiny.ma).toEqual({ '5': null, '20': null, '60': null, '120': null });
        expect(tiny.structure.adx).toBeNull();
        expect(tiny.volume).toEqual({ ratio: null, mfi: null, cmf: null });
        expect(tiny.maStack).toBeNull();
        // 값이 둘뿐이어도(5, 20일선) 그 둘의 순서는 읽는다.
        expect(short.maStack).toBe('bullish');
        expect(tiny.signals).toEqual([]);
    });

    it('worst: 봉이 없어도 던지지 않는다. 가격대와 신호는 비고 추세는 횡보', () => {
        const empty = basicAnalysis([], calculateIndicators([]), '1Day');
        expect(empty.trend).toBe('sideways');
        expect(empty.levels).toEqual({ support: [], resistance: [] });
        expect(empty.signals).toEqual([]);
    });

    it('이름표는 줄표와 가운뎃점 없이 쓴다', () => {
        for (const label of Object.values(SIGNAL_LABELS)) expect(label).not.toMatch(/[—·]/);
    });
});

describe('시간외 봉이 섞인 분석: 거래량은 정규장 봉으로 본다', () => {
    const regular = bars(wave(260, 0.2));
    // 뒤에 거래량이 거의 없는 시간외 봉이 붙었고, 가격은 크게 내렸다.
    const wide = [
        ...regular,
        ...[1, 2, 3].map((i) => ({
            ...regular.at(-1)!,
            time: regular.at(-1)!.time + i * DAY,
            close: 90,
            low: 89,
            volume: 1,
        })),
    ];
    const of = (b: Bar[]) => ({ bars: b, indicators: calculateIndicators(b) });
    const now = new Date((wide.at(-1)!.time + 30 * DAY) * 1000);

    it('거래량 비율, 매집, 자금 흐름만 정규장 것이다. 추세와 이동평균은 시간외 가격까지 본다', () => {
        const only = basicAnalysis(regular, of(regular).indicators, '1Hour', now);
        const all = basicAnalysis(wide, of(wide).indicators, '1Hour', now, of(regular));
        expect(all.volume).toEqual(only.volume);
        expect(all.ma['5']).not.toBe(only.ma['5']);
        // 따로 넘기지 않으면 얇은 시간외 봉이 거래량 급감으로 읽힌다.
        expect(basicAnalysis(wide, of(wide).indicators, '1Hour', now).volume.ratio).toBeLessThan(
            0.01,
        );
    });

    it('거래량으로 내는 신호도 그 봉에서 찾는다. 판독은 "분산 중"인데 목록에 "매집 전환"이 있으면 안 된다', () => {
        const volumeTypes = /^(cmf|mfi)_/;
        const typesOf = (r: ReturnType<typeof basicAnalysis>, volume: boolean) =>
            r.signals.filter((s) => volumeTypes.test(s.type) === volume);
        // 시간외의 얇은 봉 셋이 CMF를 뒤집게 만든다: 종가가 저가에 붙고 거래량이 크다.
        const flipped = wide.map((b, i) =>
            i >= regular.length ? { ...b, high: 120, low: 90, close: 90, volume: 900_000 } : b,
        );
        const only = basicAnalysis(regular, of(regular).indicators, '1Hour', now);
        const mixed = basicAnalysis(flipped, of(flipped).indicators, '1Hour', now);
        const all = basicAnalysis(flipped, of(flipped).indicators, '1Hour', now, of(regular));
        expect(typesOf(mixed, true)).not.toEqual(typesOf(only, true));
        expect(typesOf(all, true)).toEqual(typesOf(only, true));
        expect(typesOf(all, false)).toEqual(typesOf(mixed, false));
        const times = all.signals.map((s) => s.time);
        expect(times).toEqual([...times].sort((a, b) => b - a));
    });

    it('며칠째인지도 그렇게 센다', () => {
        const only = indicatorFlows(regular, of(regular).indicators);
        const all = indicatorFlows(wide, of(wide).indicators, of(regular));
        expect([all.cmf, all.mfi]).toEqual([only.cmf, only.mfi]);
        expect(all.ma['5'].at(-1)).toEqual({ state: 'below', bars: 3 });
        // 띠를 채울 만큼과, 적어도 지금과 바로 앞의 구간을 준다.
        for (const runs of [only.trend, only.macd, only.rsi]) {
            const covered = runs.reduce((sum, r) => sum + r.bars, 0);
            expect(covered >= FLOW_BARS || runs[0]!.atLeast).toBe(true);
        }
    });
});

describe('levelName: core의 영어 이름을 화면 말로', () => {
    it.each([
        ['POC', '최대 매물대'],
        ['VAH', '매물대 상단'],
        ['VAL', '매물대 하단'],
        ['Swing high', '전고점'],
        ['Swing low', '전저점'],
        ['Fib 61.8%', '피보나치 61.8%'],
        ['Fib ext 127.2%', '피보나치 확장 127.2%'],
        ['Fib ABC ext 100%', '피보나치 파동 확장 100%'],
        ['Round 125', '라운드 피겨'],
        ['Pivot PP', '피벗 중심'],
        ['Pivot R1', '피벗 R1'],
        ['Camarilla S3', '카마릴라 S3'],
        ['BB upper', '볼린저 상단'],
        ['BB lower', '볼린저 하단'],
        ['Keltner upper', '켈트너 상단'],
        ['Keltner lower', '켈트너 하단'],
        ['Donchian high', '돈치안 상단'],
        ['Donchian low', '돈치안 하단'],
        ['Kumo A', '일목 선행스팬 1'],
        ['Kumo B', '일목 선행스팬 2'],
        ['Supertrend', '슈퍼트렌드'],
        ['AVWAP (swing high)', '고점 기준 VWAP'],
        ['AVWAP (swing low)', '저점 기준 VWAP'],
        // 한국에서도 그대로 쓰는 이름과 모르는 이름은 그대로 둔다.
        ['MA200', 'MA200'],
        ['EMA20', 'EMA20'],
        ['VWAP', 'VWAP'],
        ['Something new', 'Something new'],
    ])('%s → %s', (from, to) => expect(levelName(from)).toBe(to));

    it('실제 종목의 가격대에는 영어 이름이 남지 않는다', () => {
        const names = [wave(260, 0.5), wave(260, -0.3, 200), wave(260, 0, 120)].flatMap(
            (closes) => {
                const { support, resistance } = read(closes).result.levels;
                return [...support, ...resistance].map((l) => l.label);
            },
        );
        expect(names.length).toBeGreaterThan(6);
        for (const name of names) expect(name).toMatch(/^(E?MA\d+|VWAP)$|[가-힣]/);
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
