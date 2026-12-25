import { describe, expect, it } from 'vitest';
import {
    isWithin,
    lastRegularSession,
    nextOpening,
    openSession,
    orderSession,
    ordersEndAt,
    sessionAt,
    tradingDayEnd,
    tradingDayOf,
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

describe('openSession, nextOpening: 지금 열린 장과 다음에 열리는 장', () => {
    const show = (s: SessionWindow | null) => s && [s.kind, iso(s.start).slice(0, 16)];
    it.each([
        // 2026-12-22(화). 데이장 01:00Z, 프리장 09:00Z, 정규장 14:30Z, 애프터장 21:00Z.
        ['데이장 다음은 프리장', '2026-12-22T02:00Z', 'day', ['pre', '2026-12-22T09:00']],
        ['프리장 다음은 정규장', '2026-12-22T12:00Z', 'pre', ['regular', '2026-12-22T14:30']],
        ['정규장 다음은 애프터장', '2026-12-22T17:00Z', 'regular', ['after', '2026-12-22T21:00']],
        [
            '애프터장에 이어 다음 날의 데이장',
            '2026-12-22T22:00Z',
            'after',
            ['day', '2026-12-23T01:00'],
        ],
        [
            '금요일 애프터장 다음은 일요일 저녁',
            '2026-12-18T22:00Z',
            'after',
            ['day', '2026-12-21T01:00'],
        ],
        ['토요일', '2026-12-19T15:00Z', null, ['day', '2026-12-21T01:00']],
        ['일요일 낮', '2026-12-20T18:00Z', null, ['day', '2026-12-21T01:00']],
        ['조기 마감한 24일의 애프터장', '2026-12-24T20:00Z', 'after', ['day', '2026-12-28T01:00']],
        ['성탄절', '2026-12-25T05:35Z', null, ['day', '2026-12-28T01:00']],
        [
            '추수감사절 전날 저녁은 닫혀 있다',
            '2026-11-26T02:00Z',
            null,
            ['day', '2026-11-27T01:00'],
        ],
        ['월요일이 휴장이면 월요일 저녁', '2026-01-17T15:00Z', null, ['day', '2026-01-20T01:00']],
        ['서머타임이 시작하는 주말', '2026-03-07T15:00Z', null, ['day', '2026-03-09T00:00']],
        ['서머타임이 끝나는 주말', '2026-10-31T15:00Z', null, ['day', '2026-11-02T01:00']],
    ])('%s', (_name, now, open, next) => {
        const at = new Date(now);
        expect(openSession(at)?.kind ?? null).toBe(open);
        expect(show(nextOpening(at))).toEqual(next);
    });

    it('정규장도 시작과 끝을 준다', () => {
        expect(openSession(new Date('2026-12-24T17:00:00Z'))).toEqual({
            kind: 'regular',
            start: Date.parse('2026-12-24T14:30:00Z'),
            end: Date.parse('2026-12-24T18:00:00Z'),
        });
    });

    it('어느 때든 다음에 열리는 장은 지금보다 뒤이고 그때 실제로 열려 있다', () => {
        const from = Date.parse('2026-01-01T00:00:00Z');
        // 1년을 97분마다.
        for (let t = from; t < from + 365 * 86_400_000; t += 97 * 60_000) {
            const next = nextOpening(new Date(t));
            expect(next.start).toBeGreaterThan(t);
            expect(openSession(new Date(next.start))).toEqual(next);
            const before = openSession(new Date(next.start - 1));
            // 사이에 다른 장이 없다: 지금 장에 이어지거나, 닫혀 있다가 열린다.
            if (before) expect(before).toEqual(openSession(new Date(t)));
        }
    });
});

describe('tradingDayOf: 그 시각이 속한 거래일의 정규장', () => {
    it.each([
        ['전날 저녁에 여는 데이장은 다음 날의 것', '2026-12-23T02:00:00Z', '2026-12-23T14:30'],
        ['프리장', '2026-12-23T12:00:00Z', '2026-12-23T14:30'],
        ['애프터장', '2026-12-23T00:30:00Z', '2026-12-22T14:30'],
        ['금요일 밤은 월요일의 것', '2026-12-19T02:00:00Z', '2026-12-21T14:30'],
        ['조기 마감일의 애프터장', '2026-12-24T20:00:00Z', '2026-12-24T14:30'],
        ['성탄절은 28일의 것', '2026-12-25T15:00:00Z', '2026-12-28T14:30'],
    ])('%s', (_name, at, start) => {
        const session = tradingDayOf(new Date(at));
        expect(session.kind).toBe('regular');
        expect(iso(session.start).slice(0, 16)).toBe(start);
    });
});

describe('orderSession, ordersEndAt: 증권사마다 주문을 받는 때', () => {
    const kindAt = (broker: string, now: string) =>
        orderSession(broker, new Date(now))?.kind ?? null;

    // 장 운영 정보(2026-12-25)와 지난 주문: 토스는 19:50에 거두고, 13:00에 마감하는 날은 17:00까지 받는다.
    it.each([
        ['애프터장의 끝까지 받는다', '2026-12-23T00:49:59Z', 'after', 'after'],
        ['토스는 19:50에 먼저 닫는다', '2026-12-23T00:50:00Z', null, 'after'],
        ['데이장이 열리면 다시 받는다', '2026-12-23T01:00:00Z', 'day', 'day'],
        ['서머타임에도 19:50이다', '2026-07-15T23:50:00Z', null, 'after'],
        ['조기 마감일에는 함께 닫는다', '2026-12-24T21:59:59Z', 'after', 'after'],
        ['조기 마감일 17:00', '2026-12-24T22:00:00Z', null, null],
        ['정규장이 끝나기 10분 전은 그대로다', '2026-12-22T20:55:00Z', 'regular', 'regular'],
        ['데이장이 끝나기 10분 전도 그대로다', '2026-12-23T08:55:00Z', 'day', 'day'],
    ])('%s', (_name, now, toss, meritz) => {
        expect(kindAt('toss', now)).toBe(toss);
        expect(kindAt('meritz', now)).toBe(meritz);
        expect(kindAt('paper', now)).toBe(meritz);
    });

    it('장의 끝도 그 증권사의 것이다', () => {
        const now = new Date('2026-12-22T22:00:00Z');
        expect(iso(orderSession('toss', now)!.end)).toBe('2026-12-23T00:50:00.000Z');
        expect(iso(orderSession('meritz', now)!.end)).toBe('2026-12-23T01:00:00.000Z');
    });

    it('당일 주문은 그 거래일의 끝까지다. 전날 저녁의 데이장에 낸 것도 같다', () => {
        const placed = new Date('2026-12-22T02:00:00Z');
        expect(iso(ordersEndAt('toss', placed))).toBe('2026-12-23T00:50:00.000Z');
        expect(iso(ordersEndAt('meritz', placed))).toBe('2026-12-23T01:00:00.000Z');
        const early = new Date('2026-12-24T15:00:00Z');
        expect(iso(ordersEndAt('toss', early))).toBe('2026-12-24T22:00:00.000Z');
    });
});
