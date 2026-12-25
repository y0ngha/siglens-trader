import { describe, expect, it } from 'vitest';
import {
    isWithin,
    lastRegularSession,
    sessionAt,
    tradingDayEnd,
    type SessionWindow,
} from '../market-session';

const iso = (ms: number) => new Date(ms).toISOString();
const at = (utc: string) => {
    const session = sessionAt(new Date(utc));
    return 'start' in session
        ? [session.kind, iso(session.start), iso(session.end)]
        : [session.kind];
};

describe('sessionAt', () => {
    // 2026-12-22는 화요일, ET는 UTC-5.
    it.each([
        ['프리장 시작 직전은 데이장', '2026-12-22T08:59:00Z', 'day'],
        ['프리장 시작', '2026-12-22T09:00:00Z', 'pre'],
        ['개장 직전', '2026-12-22T14:29:00Z', 'pre'],
        ['개장', '2026-12-22T14:30:00Z', 'regular'],
        ['마감 직전', '2026-12-22T20:59:00Z', 'regular'],
        ['마감', '2026-12-22T21:00:00Z', 'after'],
        ['애프터장의 끝 직전', '2026-12-23T00:59:00Z', 'after'],
        ['애프터장이 끝나면 다음 날의 데이장', '2026-12-23T01:00:00Z', 'day'],
    ])('%s', (_name, utc, kind) => {
        expect(at(utc)[0]).toBe(kind);
    });

    it('장마다 시작과 끝을 안다. 데이장은 자정을 넘겨도 같은 장이다', () => {
        expect(at('2026-12-22T12:00:00Z')).toEqual([
            'pre',
            '2026-12-22T09:00:00.000Z',
            '2026-12-22T14:30:00.000Z',
        ]);
        expect(at('2026-12-22T22:00:00Z')).toEqual([
            'after',
            '2026-12-22T21:00:00.000Z',
            '2026-12-23T01:00:00.000Z',
        ]);
        const day = ['day', '2026-12-23T01:00:00.000Z', '2026-12-23T09:00:00.000Z'];
        expect(at('2026-12-23T01:30:00Z')).toEqual(day);
        expect(at('2026-12-23T06:00:00Z')).toEqual(day);
    });

    it('일요일 밤은 열고 금요일 밤과 토요일은 열지 않는다', () => {
        expect(at('2026-12-21T02:00:00Z')[0]).toBe('day'); // 일요일 21:00 ET
        expect(at('2026-12-19T02:00:00Z')).toEqual(['closed']); // 금요일 21:00 ET
        expect(at('2026-12-19T15:00:00Z')).toEqual(['closed']); // 토요일 낮
    });

    it('휴장일과 그 전날 밤은 닫혀 있다. 조기 마감일의 애프터장은 17:00까지다', () => {
        // 12-24는 13:00 마감, 12-25는 휴장.
        expect(at('2026-12-24T17:59:00Z')[0]).toBe('regular');
        expect(at('2026-12-24T18:00:00Z')).toEqual([
            'after',
            '2026-12-24T18:00:00.000Z',
            '2026-12-24T22:00:00.000Z',
        ]);
        expect(at('2026-12-24T22:00:00Z')).toEqual(['closed']);
        expect(at('2026-12-25T02:00:00Z')).toEqual(['closed']); // 24일 21:00 ET
        expect(at('2026-12-25T15:00:00Z')).toEqual(['closed']);
    });

    it('서머타임이 바뀌는 일요일 밤에도 데이장은 여덟 시간이다', () => {
        // 2026-03-08에 시작(그날은 23시간), 2026-11-01에 끝(25시간).
        expect(at('2026-03-09T00:30:00Z')).toEqual([
            'day',
            '2026-03-09T00:00:00.000Z',
            '2026-03-09T08:00:00.000Z',
        ]);
        expect(at('2026-11-02T01:30:00Z')).toEqual([
            'day',
            '2026-11-02T01:00:00.000Z',
            '2026-11-02T09:00:00.000Z',
        ]);
    });
});

describe('tradingDayEnd: 당일 주문이 끝나는 시각(20:00 ET)', () => {
    it.each([
        ['장중', '2026-12-22T16:00:00Z', '2026-12-23T01:00:00.000Z'],
        ['애프터장 끝 직전', '2026-12-23T00:59:59Z', '2026-12-23T01:00:00.000Z'],
        ['20:00부터는 다음 거래일의 것', '2026-12-23T01:00:00Z', '2026-12-24T01:00:00.000Z'],
        ['자정을 넘긴 데이장', '2026-12-23T06:00:00Z', '2026-12-24T01:00:00.000Z'],
        ['금요일 밤은 월요일의 것', '2026-12-19T02:00:00Z', '2026-12-22T01:00:00.000Z'],
        ['휴장일(12-25)과 주말을 건넌다', '2026-12-25T02:00:00Z', '2026-12-29T01:00:00.000Z'],
        ['서머타임이 시작하는 주말', '2026-03-07T02:00:00Z', '2026-03-10T00:00:00.000Z'],
        ['조기 마감일은 17:00에 끝난다', '2026-12-24T16:00:00Z', '2026-12-24T22:00:00.000Z'],
        ['조기 마감일의 그 뒤', '2026-12-24T22:00:00Z', '2026-12-29T01:00:00.000Z'],
    ])('%s', (_name, utc, end) => {
        expect(iso(tradingDayEnd(new Date(utc)))).toBe(end);
    });
});

describe('isWithin', () => {
    const session: SessionWindow = { kind: 'pre', start: 100, end: 200 };
    it('시작은 넣고 끝은 뺀다. 시각을 못 읽었으면 그 장의 것이 아니다', () => {
        expect([99, 100, 199, 200, Number.NaN].map((t) => isWithin(t, session))).toEqual([
            false,
            true,
            true,
            false,
            false,
        ]);
    });
});

describe('lastRegularSession: 앞에 끝난 마지막 정규장', () => {
    it.each([
        ['장중에는 앞 거래일의 장', '2026-12-22T17:00:00Z', '2026-12-21T21:00'],
        ['마감한 순간부터 오늘 장', '2026-12-22T21:00:00Z', '2026-12-22T21:00'],
        ['프리장', '2026-12-22T12:00:00Z', '2026-12-21T21:00'],
        ['월요일의 데이장은 금요일 장', '2026-12-21T02:00:00Z', '2026-12-18T21:00'],
        ['성탄절과 주말에는 조기 마감한 24일 장', '2026-12-27T12:00:00Z', '2026-12-24T18:00'],
        ['서머타임이 끝난 다음 날 새벽', '2026-11-02T05:30:00Z', '2026-10-30T20:00'],
        ['서머타임이 시작된 다음 날 새벽', '2026-03-09T04:30:00Z', '2026-03-06T21:00'],
    ])('%s', (_name, now, end) => {
        const session = lastRegularSession(new Date(now));
        expect(iso(session.end)).toBe(`${end}:00.000Z`);
        expect(session.kind).toBe('regular');
    });
});
