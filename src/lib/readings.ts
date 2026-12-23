import type { ChartData, ChartTimeframe, FlowRun } from '@/lib/api';

/**
 * 지표를 말로 읽는다: 화면은 `state`(강세, 과매수, 매집 중 등)를 크게, `value`(숫자)를 작게 보여주고, 그 상태가 며칠째인지와
 * 앞 상태를 같이 적는다.
 *
 * 상태의 판정은 모두 서버의 siglens-core가 한다. 여기서는 이름만 붙인다.
 */
export type Tone = 'up' | 'down' | 'hot' | 'flat';
export interface Reading {
    name: string;
    state: string;
    /** `hot`은 방향이 아니라 한쪽으로 치우쳤다는 뜻이다(과매수, 과매도, 밴드 밖). */
    tone: Tone;
    value?: string;
    /** 이력을 세지 않는 판독(고점과 저점, 거래량)은 없다. */
    flow?: Flow;
}
export interface Flow {
    /** 지금 상태가 이어진 길이: "3일째". */
    lasted: string;
    /** 바로 앞의 상태: "매집 12일". 없으면(받아 온 봉이 모두 지금 상태다) null. */
    before: string | null;
    /** 최근 `FLOW_BARS`봉의 상태를 오래된 것부터. 봉이 모자라면 앞이 빈다(`tone: null`). */
    strip: Array<{ tone: Tone | null; bars: number }>;
    /** 띠를 글로: "강세 20일, 약세 5일". */
    story: string;
}

/** 띠로 그리는 봉 수(일봉이면 약 석 달). 서버가 이만큼은 보낸다. */
export const FLOW_BARS = 60;

interface Word {
    state: string;
    tone: Tone;
    /** 지난 구간을 말할 때 쓴다("이전 매집 12일"). 없으면 `state`. */
    past?: string;
}
type Words = Record<string, Word>;
const flat = (state: string): Word => ({ state, tone: 'flat' });
const up = (state: string, past?: string): Word => ({ state, tone: 'up', past });
const down = (state: string, past?: string): Word => ({ state, tone: 'down', past });
const hot = (state: string): Word => ({ state, tone: 'hot' });

const NEUTRAL = flat('중립');
const MIXED = flat('혼조');
const SIDE: Words = { above: up('강세'), below: down('약세'), at: NEUTRAL };
const TREND: Words = { uptrend: up('상승'), downtrend: down('하락'), sideways: flat('횡보') };
const STACK: Words = { bullish: up('정배열'), bearish: down('역배열'), mixed: MIXED };
const ZONE: Words = { overbought: hot('과매수'), oversold: hot('과매도'), neutral: NEUTRAL };
const BAND: Words = {
    above_upper: hot('상단 돌파'),
    upper_half: flat('중심선 위'),
    lower_half: flat('중심선 아래'),
    below_lower: hot('하단 이탈'),
};
const CMF: Words = {
    above: up('매집 중', '매집'),
    below: down('분산 중', '분산'),
    at: NEUTRAL,
};
const MFI: Words = {
    overbought: ZONE.overbought,
    oversold: ZONE.oversold,
    inflow: up('유입 중', '유입'),
    outflow: down('유출 중', '유출'),
    balanced: NEUTRAL,
};
const SWING: Words = {
    HH_HL: up('높아지는 중'),
    LH_LL: down('낮아지는 중'),
    mixed: MIXED,
};

const unitOf = (timeframe: ChartTimeframe) =>
    timeframe === '1Day' ? '일' : timeframe === '1Week' ? '주' : '봉';

/** 상태가 이어진 구간들을 읽는다. 비었으면(봉이 모자라다) 모른다고 한다. */
function read(
    runs: FlowRun[],
    words: Words,
    timeframe: ChartTimeframe,
): Pick<Reading, 'state' | 'tone' | 'flow'> {
    const now = runs.at(-1);
    if (!now) return { state: '-', tone: 'flat' };
    // 서버가 새 상태를 보내도 화면이 죽지 않는다.
    const wordOf = (run: FlowRun) => words[run.state] ?? flat(run.state);
    const unit = unitOf(timeframe);
    const told = (run: FlowRun) => {
        const word = wordOf(run);
        return `${word.past ?? word.state} ${run.bars}${unit}${run.atLeast ? ' 이상' : ''}`;
    };
    const strip: Flow['strip'] = [];
    let room = FLOW_BARS;
    for (let i = runs.length - 1; i >= 0 && room > 0; i--) {
        const bars = Math.min(runs[i].bars, room);
        strip.unshift({ tone: wordOf(runs[i]).tone, bars });
        room -= bars;
    }
    if (room > 0) strip.unshift({ tone: null, bars: room });
    const { state, tone } = wordOf(now);
    const before = runs.at(-2);
    return {
        state,
        tone,
        flow: {
            lasted: `${now.bars}${unit}${now.atLeast ? ' 이상' : '째'}`,
            before: before ? told(before) : null,
            strip,
            story: runs.map(told).join(', '),
        },
    };
}

const HORIZONS = [
    ['5', '단기'],
    ['20', '중기'],
    ['60', '중장기'],
    ['120', '장기'],
] as const;

/** 이동평균의 이름: 일봉은 "5일선", 주봉은 "5주선", 분봉은 "MA5". */
export const maName = (period: string, timeframe: ChartTimeframe) =>
    timeframe === '1Day'
        ? `${period}일선`
        : timeframe === '1Week'
          ? `${period}주선`
          : `MA${period}`;

type Source = Pick<ChartData, 'basic' | 'indicators' | 'flows' | 'timeframe'>;

/** 기간마다 가격이 이동평균 위면 강세, 아래면 약세. */
export function readHorizons({ basic, flows, timeframe }: Source): Reading[] {
    return HORIZONS.map(([period, name]) => {
        const average = basic?.ma[period];
        return {
            name,
            ...read(flows.ma[period] ?? [], SIDE, timeframe),
            value:
                average == null ? undefined : `${maName(period, timeframe)} ${average.toFixed(2)}`,
        };
    });
}

function readVolume(ratio: number | null): Word {
    if (ratio == null) return flat('-');
    const shown = Number(ratio.toFixed(1));
    return flat(shown > 1 ? '많음' : shown < 1 ? '적음' : '보통');
}

export interface ReadingGroup {
    name: string;
    items: Reading[];
}

/** 기본 분석의 판독을 재는 것끼리 묶는다. `basic`이 없으면(서버가 계산에 실패) 지표만 읽는다. */
export const readGroups = (source: Source): ReadingGroup[] => [
    { name: '이동평균', items: readHorizons(source) },
    ...readIndicators(source),
];

export function readIndicators({ basic, indicators, flows, timeframe }: Source): ReadingGroup[] {
    const { rsi14, macdHistogram: macd, bollingerUpper, bollingerLower } = indicators;
    const oscillators: ReadingGroup = {
        name: '모멘텀',
        items: [
            {
                name: 'MACD',
                ...read(flows.macd, SIDE, timeframe),
                // 싼 종목의 MACD는 두 자리로 자르면 0만 남는다.
                value: macd?.toFixed(Math.abs(macd) < 0.01 ? 4 : 2),
            },
            { name: 'RSI', ...read(flows.rsi, ZONE, timeframe), value: rsi14?.toFixed(1) },
            {
                name: '볼린저',
                ...read(flows.bollinger, BAND, timeframe),
                value:
                    bollingerUpper == null || bollingerLower == null
                        ? undefined
                        : `${bollingerLower.toFixed(2)} ~ ${bollingerUpper.toFixed(2)}`,
            },
        ],
    };
    if (!basic) return [oscillators];
    const { structure, volume } = basic;
    const trend = read(flows.trend, TREND, timeframe);
    // 방향은 없는데 크게 움직이는 중이면(ADX가 높다) 횡보가 아니다. 며칠째인지는 횡보와 함께 센 것이라 적지 않는다.
    const churning = basic.trend === 'sideways' && structure.regime !== 'ranging';
    return [
        {
            name: '추세',
            items: [
                {
                    name: '방향',
                    ...trend,
                    ...(churning && {
                        ...MIXED,
                        flow: trend.flow && { ...trend.flow, lasted: '' },
                    }),
                    value: structure.adx == null ? undefined : `ADX ${structure.adx.toFixed(0)}`,
                },
                { name: '이평 배열', ...read(flows.maStack, STACK, timeframe) },
                { name: '고점, 저점', ...SWING[structure.swingStructure] },
            ],
        },
        oscillators,
        {
            name: '수급',
            items: [
                {
                    name: '매집, 분산',
                    ...read(flows.cmf, CMF, timeframe),
                    value: volume.cmf == null ? undefined : `CMF ${volume.cmf.toFixed(2)}`,
                },
                {
                    name: '자금 흐름',
                    ...read(flows.mfi, MFI, timeframe),
                    value: volume.mfi == null ? undefined : `MFI ${volume.mfi.toFixed(1)}`,
                },
                {
                    name: '거래량',
                    ...readVolume(volume.ratio),
                    // 진행 중인 봉은 거래량이 다 차지 않아 견줄 수 없다. 장중의 일봉이면 어제 것이다.
                    value:
                        volume.ratio == null
                            ? undefined
                            : `끝난 봉, 평균의 ${volume.ratio.toFixed(1)}배`,
                },
            ],
        },
    ];
}
