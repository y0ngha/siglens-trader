import { describe, expect, it } from 'vitest';
import type { ChartData, FlowRun } from '@/lib/api';
import { FLOW_BARS, maName, readGroups, readHorizons, readIndicators } from '../readings';

type Basic = NonNullable<ChartData['basic']>;
type Source = Parameters<typeof readIndicators>[0];

/** `['above', 3]` 묶음을 구간으로. 마지막이 지금이다. */
const runs = (...parts: Array<[string, number, true?]>): FlowRun[] =>
    parts.map(([state, bars, atLeast]) => ({ state, bars, ...(atLeast && { atLeast }) }));

const basic = (over: Partial<Basic> = {}): Basic => ({
    trend: 'uptrend',
    ma: { '5': 99, '20': 101, '60': 100, '120': null },
    maStack: 'bullish',
    structure: { swingStructure: 'HH_HL', regime: 'trending', adx: 41.5 },
    volume: { ratio: 1.2, mfi: 60, cmf: 0.1 },
    signals: [],
    ...over,
});
const source = (over: Partial<Source> = {}): Source => ({
    timeframe: '1Day',
    basic: basic(),
    indicators: { rsi14: 50, macdHistogram: 0.5, bollingerUpper: 110, bollingerLower: 90 },
    flows: {
        ma: {
            '5': runs(['below', 4], ['above', 3]),
            '20': runs(['above', 9], ['below', 2]),
            '60': runs(['above', 9], ['at', 1]),
            '120': [],
        },
        trend: runs(['sideways', 8], ['uptrend', 12]),
        maStack: runs(['mixed', 5], ['bullish', 20]),
        macd: runs(['below', 7], ['above', 6]),
        rsi: runs(['overbought', 2], ['neutral', 11]),
        bollinger: runs(['above_upper', 1], ['upper_half', 4]),
        cmf: runs(['below', 12], ['above', 5]),
        mfi: runs(['outflow', 3], ['inflow', 7]),
    },
    ...over,
});
/** 이름 → [상태, 색, 숫자]. */
const table = (over: Partial<Source> = {}) =>
    Object.fromEntries(
        readIndicators(source(over))
            .flatMap((group) => group.items)
            .map((r) => [r.name, [r.state, r.tone, r.value]]),
    );
/** 한 지표만 바꿔 읽는다. */
const one = (key: Exclude<keyof Source['flows'], 'ma'>, name: string, flow: FlowRun[]) =>
    readIndicators(source({ flows: { ...source().flows, [key]: flow } }))
        .flatMap((group) => group.items)
        .find((r) => r.name === name)!;

describe('readHorizons: 가격이 이동평균 위면 강세, 아래면 약세', () => {
    it('기간 넷을 단기부터, 며칠째인지와 그 앞의 상태까지 읽는다', () => {
        const rows = readHorizons(source());
        expect(rows.map((r) => [r.name, r.state, r.tone, r.value])).toEqual([
            ['단기', '강세', 'up', '5일선 99.00'],
            ['중기', '약세', 'down', '20일선 101.00'],
            // 값이 같으면 어느 쪽도 아니다.
            ['중장기', '중립', 'flat', '60일선 100.00'],
            // 봉이 모자라면 모른다.
            ['장기', '-', 'flat', undefined],
        ]);
        expect(rows[0].flow).toMatchObject({ lasted: '3일째', before: '약세 4일' });
        expect(rows[3].flow).toBeUndefined();
    });

    it('edge: 서버가 기간을 빠뜨리거나 기본 분석이 없어도 던지지 않는다', () => {
        const rows = readHorizons(
            source({ basic: null, flows: { ...source().flows, ma: { '5': runs(['above', 1]) } } }),
        );
        expect(rows.map((r) => [r.state, r.value])).toEqual([
            ['강세', undefined],
            ['-', undefined],
            ['-', undefined],
            ['-', undefined],
        ]);
    });

    it('이동평균의 이름은 시간축을 따른다', () => {
        expect([maName('20', '1Day'), maName('20', '1Week'), maName('20', '1Hour')]).toEqual([
            '20일선',
            '20주선',
            'MA20',
        ]);
    });
});

describe('흐름: 며칠째이고 그 앞은 어땠는가', () => {
    const cmf = (...parts: Parameters<typeof runs>) =>
        one('cmf', '매집, 분산', runs(...parts)).flow!;

    it('지금은 "매집 중", 지난 것은 "분산"이라고 적는다', () => {
        const reading = one('cmf', '매집, 분산', runs(['below', 12], ['above', 5]));
        expect(reading.state).toBe('매집 중');
        expect(reading.flow).toMatchObject({ lasted: '5일째', before: '분산 12일' });
        expect(reading.flow!.story).toBe('분산 12일, 매집 5일');
    });

    it('단위는 시간축을 따른다', () => {
        const lasted = (timeframe: Source['timeframe']) =>
            readHorizons(source({ timeframe }))[0].flow!.lasted;
        expect([lasted('1Day'), lasted('1Week'), lasted('5Min')]).toEqual([
            '3일째',
            '3주째',
            '3봉째',
        ]);
    });

    it('받아 온 봉보다 먼저 시작한 구간은 "이상"이다. 앞 상태가 없으면 비운다', () => {
        expect(cmf(['above', 200, true])).toMatchObject({ lasted: '200일 이상', before: null });
        expect(cmf(['below', 90, true], ['above', 2]).before).toBe('분산 90일 이상');
    });

    it('띠는 늘 같은 폭이다: 오래된 구간은 자르고, 모자라면 앞을 비운다', () => {
        expect(cmf(['below', 90], ['above', 20]).strip).toEqual([
            { tone: 'down', bars: 40 },
            { tone: 'up', bars: 20 },
        ]);
        expect(cmf(['below', 10], ['above', 5]).strip).toEqual([
            { tone: null, bars: FLOW_BARS - 15 },
            { tone: 'down', bars: 10 },
            { tone: 'up', bars: 5 },
        ]);
        expect(cmf(['below', 3], ['above', 80]).strip).toEqual([{ tone: 'up', bars: FLOW_BARS }]);
    });
});

describe('readIndicators: 지표를 말로', () => {
    it('재는 것끼리 묶고 묶음마다 이름이 있다. 서버가 계산에 실패한 묶음은 뺀다', () => {
        const names = (over?: Partial<Source>) => readGroups(source(over)).map((g) => g.name);
        expect(names()).toEqual(['이동평균', '추세', '모멘텀', '수급']);
        expect(names({ basic: null })).toEqual(['이동평균', '모멘텀']);
    });

    it('오르는 종목', () => {
        expect(table()).toEqual({
            방향: ['상승', 'up', 'ADX 42'],
            '이평 배열': ['정배열', 'up', undefined],
            '고점, 저점': ['높아지는 중', 'up', undefined],
            MACD: ['강세', 'up', '0.50'],
            RSI: ['중립', 'flat', '50.0'],
            볼린저: ['중심선 위', 'flat', '90.00 ~ 110.00'],
            '매집, 분산': ['매집 중', 'up', 'CMF 0.10'],
            '자금 흐름': ['유입 중', 'up', 'MFI 60.0'],
            거래량: ['많음', 'flat', '끝난 봉, 평균의 1.2배'],
        });
    });

    it.each([
        ['방향', 'trend', 'downtrend', '하락', 'down'],
        ['이평 배열', 'maStack', 'bearish', '역배열', 'down'],
        ['이평 배열', 'maStack', 'mixed', '혼조', 'flat'],
        ['MACD', 'macd', 'below', '약세', 'down'],
        ['RSI', 'rsi', 'overbought', '과매수', 'hot'],
        ['RSI', 'rsi', 'oversold', '과매도', 'hot'],
        ['볼린저', 'bollinger', 'above_upper', '상단 돌파', 'hot'],
        ['볼린저', 'bollinger', 'lower_half', '중심선 아래', 'flat'],
        ['볼린저', 'bollinger', 'below_lower', '하단 이탈', 'hot'],
        ['매집, 분산', 'cmf', 'below', '분산 중', 'down'],
        ['매집, 분산', 'cmf', 'at', '중립', 'flat'],
        ['자금 흐름', 'mfi', 'outflow', '유출 중', 'down'],
        ['자금 흐름', 'mfi', 'overbought', '과매수', 'hot'],
        ['자금 흐름', 'mfi', 'balanced', '중립', 'flat'],
    ] as const)('%s: 서버(siglens-core)의 %s %s → %s', (name, key, state, word, tone) => {
        expect(one(key, name, runs([state, 1]))).toMatchObject({ state: word, tone });
    });

    it('고점과 저점은 구조에서 읽는다', () => {
        const swing = (swingStructure: 'LH_LL' | 'mixed') =>
            table({
                basic: basic({ structure: { swingStructure, regime: 'trending', adx: 20 } }),
            })['고점, 저점'];
        expect(swing('LH_LL')).toEqual(['낮아지는 중', 'down', undefined]);
        expect(swing('mixed')).toEqual(['혼조', 'flat', undefined]);
    });

    it('방향이 없을 때: 조용하면 횡보, 크게 움직이는 중이면 혼조', () => {
        const flows = { ...source().flows, trend: runs(['uptrend', 9], ['sideways', 3]) };
        const trend = (regime: 'ranging' | 'trending') => {
            const [first] = readIndicators(
                source({
                    flows,
                    basic: basic({
                        trend: 'sideways',
                        structure: { swingStructure: 'mixed', regime, adx: 33 },
                    }),
                }),
            );
            const { state, flow } = first!.items[0]!;
            return [state, flow!.lasted, flow!.before];
        };
        expect(trend('ranging')).toEqual(['횡보', '3일째', '상승 9일']);
        // 며칠째인지는 횡보와 함께 센 것이라, 혼조에는 적지 않는다.
        expect(trend('trending')).toEqual(['혼조', '', '상승 9일']);
    });

    it('거래량은 적은 숫자 그대로 말한다: 1.0배로 보이면 보통이다', () => {
        const volume = (ratio: number | null) =>
            table({ basic: basic({ volume: { ratio, mfi: 50, cmf: 0 } }) }).거래량;
        expect(volume(1.04)).toEqual(['보통', 'flat', '끝난 봉, 평균의 1.0배']);
        expect(volume(0.4)).toEqual(['적음', 'flat', '끝난 봉, 평균의 0.4배']);
        expect(volume(null)).toEqual(['-', 'flat', undefined]);
    });

    it('edge: 싼 종목의 작은 MACD도 값이 보인다', () => {
        const macd = (macdHistogram: number) =>
            table({ indicators: { ...source().indicators, macdHistogram } }).MACD[2];
        expect([macd(0.0004), macd(-0.0004), macd(0)]).toEqual(['0.0004', '-0.0004', '0.0000']);
    });

    it('worst: 값을 모르면 "-"이고 숫자를 적지 않는다', () => {
        const unknown = table({
            indicators: {
                rsi14: null,
                macdHistogram: null,
                bollingerUpper: null,
                bollingerLower: 90,
            },
            flows: {
                ma: {},
                trend: [],
                maStack: [],
                macd: [],
                rsi: [],
                bollinger: [],
                cmf: [],
                mfi: [],
            },
            basic: basic({
                structure: { swingStructure: 'mixed', regime: 'ranging', adx: null },
                volume: { ratio: null, mfi: null, cmf: null },
            }),
        });
        for (const name of ['방향', '이평 배열', 'MACD', 'RSI', '볼린저', '매집, 분산', '거래량']) {
            expect(unknown[name]).toEqual(['-', 'flat', undefined]);
        }
    });

    it('worst: 기본 분석이 없으면(서버의 계산 실패) 지표만 읽는다', () => {
        expect(Object.keys(table({ basic: null }))).toEqual(['MACD', 'RSI', '볼린저']);
    });

    it('worst: 서버가 처음 보는 상태를 보내도 던지지 않는다', () => {
        expect(one('rsi', 'RSI', runs(['unknown', 2]))).toMatchObject({
            state: 'unknown',
            tone: 'flat',
        });
    });

    it('줄표와 가운뎃점을 쓰지 않는다', () => {
        const shown = JSON.stringify([readHorizons(source()), readIndicators(source())]);
        expect(shown).not.toMatch(/[—·]/);
    });
});
