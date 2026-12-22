import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    decimalInput,
    describeCondition,
    errorText,
    integerInput,
    isLiveOrder,
    MAX_SPLITS,
    orderStatus,
    priceLadder,
    priceStep,
    priceText,
    readAccount,
    readRecent,
    readReservation,
    reasonText,
    rememberAccount,
    rememberSymbol,
    signedUsd,
    splitPlan,
    usd,
} from '../trade';
import { ApiError, type ManualOrder } from '../api';
import { memoryStorage } from './memory-storage';

describe('숫자와 글자', () => {
    it('1달러 미만은 소수 넷째 자리까지 보여준다', () => {
        expect([usd(1234.5), usd(0.1234), usd(0), usd(-2.5)]).toEqual([
            '$1,234.50',
            '$0.1234',
            '$0.00',
            '-$2.50',
        ]);
        expect([signedUsd(3), signedUsd(-3), signedUsd(0)]).toEqual(['+$3.00', '-$3.00', '$0.00']);
        expect([priceText(12.3), priceText(0.5)]).toEqual(['12.30', '0.5000']);
    });

    it('입력칸: 숫자와 소수점 하나만 남기고 치는 도중의 글자는 그대로 둔다', () => {
        expect(['12.', '1.2.3', 'a1b2', '-5', ''].map(decimalInput)).toEqual([
            '12.',
            '1.23',
            '12',
            '5',
            '',
        ]);
        expect(['007', '1a2', '12345678', '0'].map(integerInput)).toEqual([
            '7',
            '12',
            '123456',
            '',
        ]);
    });

    it('오류: 서버의 사유, 오류의 메시지, 그 밖은 글자로', () => {
        expect(errorText(new ApiError(409, '{"error":"수량 초과"}'))).toBe('수량 초과');
        expect(errorText(new Error('boom'))).toBe('boom');
        expect(errorText('x')).toBe('x');
        expect(errorText(new ApiError(409, '{"error":"새 주문 실패: insufficient-cash"}'))).toBe(
            '새 주문 실패: 주문 가능 금액이 부족합니다',
        );
    });

    it('거절 사유: 아는 코드는 말로, 모르는 것은 증권사가 준 그대로', () => {
        expect(reasonText('insufficient-buying-power')).toBe('주문 가능 금액이 부족합니다');
        expect(reasonText('[3179] 매도 가능 수량 부족')).toBe('[3179] 매도 가능 수량 부족');
        expect(reasonText(null)).toBeNull();
        expect(reasonText('주문 거절: insufficient-holdings')).toBe(
            '주문 거절: 팔 수 있는 수량이 부족합니다',
        );
        expect(orderStatus('pending')).toBe('미체결');
        expect(orderStatus('whatever')).toBe('whatever');
    });
});

describe('호가 단위', () => {
    it.each([
        [0.5, 0.001],
        [15, 0.01],
        [20, 0.01],
        [135, 0.1],
        [200, 0.1],
        [600, 0.5],
        [4000, 5],
        [50_000, 10],
    ])('$%d의 한 칸은 $%d', (price, step) => {
        expect(priceStep(price)).toBe(step);
    });

    it('가격표: 현재가 위아래로 한 칸씩, 가까운 것부터. 현재가 자신은 넣지 않는다', () => {
        expect(priceLadder(135.23, 3)).toEqual({
            asks: [135.3, 135.4, 135.5],
            bids: [135.2, 135.1, 135],
        });
        expect(priceLadder(135.2, 2)).toEqual({ asks: [135.3, 135.4], bids: [135.1, 135] });
    });

    it('edge: 아주 싼 종목에서 0 이하의 가격은 내지 않는다', () => {
        expect(priceLadder(0.0002, 5).bids).toEqual([0.0001]);
    });
});

describe('describeCondition', () => {
    const row = (over: object) => ({
        condition: 'price_lte' as const,
        triggerPrice: null,
        triggerBasis: null,
        triggerPct: null,
        ...over,
    });
    it.each([
        [{ triggerPrice: '150' }, '$150.00 이하가 되면'],
        [{ condition: 'price_gte', triggerPrice: '150.5' }, '$150.50 이상이 되면'],
        [{ triggerBasis: 'open', triggerPct: '-3' }, '시가보다 3% 내리면'],
        [{ triggerBasis: 'prev_close', triggerPct: '2.5' }, '전일 종가보다 2.5% 오르면'],
        [{ condition: 'at_open' }, '장이 열리면'],
        [{ condition: 'at_close' }, '장 마감 직전에'],
        [{}, '- 이하가 되면'],
    ])('%j → %s', (over, text) => {
        expect(describeCondition(row(over))).toBe(text);
    });
});

describe('isLiveOrder', () => {
    const order = (status: string, resolvedAt: string | null = null) =>
        ({ status, resolvedAt }) as ManualOrder;
    it('끝난 시각이 없고 대기 상태일 때만. 일부 체결되고 끝난 주문은 끝난 것이다', () => {
        expect(['submitted', 'pending', 'partial'].map((s) => isLiveOrder(order(s)))).toEqual([
            true,
            true,
            true,
        ]);
        expect(isLiveOrder(order('partial', '2026-12-22'))).toBe(false);
        // 결말 미확정은 취소도 정정도 할 수 없다. 내역에서 확인하게 한다.
        expect(isLiveOrder(order('error'))).toBe(false);
        expect(isLiveOrder(order('filled', '2026-12-22'))).toBe(false);
    });
});

describe('readReservation', () => {
    const input = (over: Partial<Parameters<typeof readReservation>[0]> = {}) => ({
        when: 'price' as const,
        priceText: '',
        pctText: '',
        up: false,
        price: 200,
        avgPrice: 180,
        open: 210,
        previousClose: 190,
        marketOpen: true,
        ...over,
    });

    it('가격: 현재가보다 낮으면 "이하", 높으면 "이상"', () => {
        expect(readReservation(input({ priceText: '190' }))).toEqual({
            reservation: { condition: 'price_lte', triggerPrice: 190 },
            at: 190,
            problem: null,
        });
        expect(readReservation(input({ priceText: '210' })).reservation).toEqual({
            condition: 'price_gte',
            triggerPrice: 210,
        });
    });

    it('현재가와 평단 기준은 지금 가격으로 바꿔 건다', () => {
        expect(readReservation(input({ when: 'now', pctText: '5' })).reservation).toEqual({
            condition: 'price_lte',
            triggerPrice: 190,
        });
        expect(
            readReservation(input({ when: 'avg', pctText: '20', up: true })).reservation,
        ).toEqual({ condition: 'price_gte', triggerPrice: 216 });
    });

    it('시가와 전일 종가 기준은 %를 그대로 보낸다. 오늘의 가격은 알 수 있을 때만 보여준다', () => {
        expect(readReservation(input({ when: 'open', pctText: '10' }))).toEqual({
            reservation: { condition: 'price_lte', triggerBasis: 'open', triggerPct: -10 },
            at: 189,
            problem: null,
        });
        expect(readReservation(input({ when: 'prev_close', pctText: '10', up: true }))).toEqual({
            reservation: { condition: 'price_gte', triggerBasis: 'prev_close', triggerPct: 10 },
            at: 209,
            problem: null,
        });
        for (const unknown of [{ marketOpen: false }, { open: null }]) {
            expect(
                readReservation(input({ when: 'prev_close', pctText: '3', ...unknown })),
            ).toMatchObject({ at: null, problem: null });
        }
    });

    it('장 시작과 장 마감은 값이 필요 없다. 시세를 몰라도 걸 수 있다', () => {
        expect(readReservation(input({ when: 'at_open', price: null }))).toEqual({
            reservation: { condition: 'at_open' },
            at: null,
            problem: null,
        });
        expect(readReservation(input({ when: 'at_close' })).reservation).toEqual({
            condition: 'at_close',
        });
    });

    it.each([
        ['가격 없음', {}, '조건 가격을 입력하세요'],
        ['가격 0', { priceText: '0' }, '조건 가격을 입력하세요'],
        ['현재가와 같음', { priceText: '200' }, '현재가와 다른'],
        ['현재가를 모름', { priceText: '190', price: null }, '시세를 읽지 못해'],
        ['% 없음', { when: 'open' as const }, '비율(%)을'],
        ['내리는 % 과대', { when: 'open' as const, pctText: '91' }, '90%까지'],
        ['오르는 % 과대', { when: 'open' as const, pctText: '101', up: true }, '100%까지'],
        ['이미 지남(평단)', { when: 'avg' as const, pctText: '5', up: true }, '이미 $189.00'],
        ['이미 지남(시가)', { when: 'open' as const, pctText: '4' }, '이미 $201.60'],
        ['기준 가격을 모름', { when: 'now' as const, pctText: '3', price: null }, '시세를 읽지'],
        ['평단을 모름', { when: 'avg' as const, pctText: '3', avgPrice: null }, '시세를 읽지'],
    ])('worst: %s이면 걸 수 없다', (_name, over, problem) => {
        const result = readReservation(input(over));
        expect(result.reservation).toBeNull();
        expect(result.problem).toContain(problem);
    });
});

describe('기기에 남기는 것', () => {
    beforeEach(() => vi.stubGlobal('localStorage', memoryStorage()));
    afterEach(() => vi.unstubAllGlobals());

    it('최근 본 종목은 최신순으로 여덟 개까지. 다시 보면 맨 앞으로', () => {
        for (const s of ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I']) rememberSymbol(s);
        expect(readRecent()).toEqual(['I', 'H', 'G', 'F', 'E', 'D', 'C', 'B']);
        rememberSymbol('C');
        expect(readRecent()).toEqual(['C', 'I', 'H', 'G', 'F', 'E', 'D', 'B']);
        rememberAccount('meritz');
        expect(readAccount()).toBe('meritz');
    });

    it.each(['not json', '{"a":1}', '[1,"a b","<script>"]'])(
        'worst: 저장된 글자가 깨져 있으면(%s) 버린다',
        (saved) => {
            localStorage.setItem('trade:recent', saved);
            expect(readRecent()).toEqual([]);
        },
    );

    it('worst: 저장소를 쓸 수 없는 브라우저에서도 던지지 않는다', () => {
        const denied = () => {
            throw new Error('denied');
        };
        vi.stubGlobal('localStorage', { getItem: denied, setItem: denied });
        expect(readRecent()).toEqual([]);
        expect(readAccount()).toBeNull();
        expect(() => rememberSymbol('AAPL')).not.toThrow();
    });
});

describe('splitPlan', () => {
    it('수량을 고르게 나누고 가격을 같은 간격으로 놓는다. 나머지는 앞 회차부터', () => {
        expect(splitPlan(10, 190, 170, 3)).toEqual([
            { quantity: 4, price: 190 },
            { quantity: 3, price: 180 },
            { quantity: 3, price: 170 },
        ]);
        // 올라가는 쪽(분할 매도)도 같다.
        expect(splitPlan(4, 210, 220, 2)).toEqual([
            { quantity: 2, price: 210 },
            { quantity: 2, price: 220 },
        ]);
    });

    it('가격은 센트로 맞추고 수량의 합은 그대로다', () => {
        const plan = splitPlan(7, 100, 101, 4)!;
        expect(plan.map((t) => t.price)).toEqual([100, 100.33, 100.67, 101]);
        expect(plan.reduce((sum, t) => sum + t.quantity, 0)).toBe(7);
        expect(plan.map((t) => t.quantity)).toEqual([2, 2, 2, 1]);
    });

    it('edge: 회차마다 1주씩(수량 = 횟수), 첫 가격과 끝 가격이 같아도 된다', () => {
        expect(splitPlan(5, 50, 50, MAX_SPLITS)).toEqual(
            Array.from({ length: 5 }, () => ({ quantity: 1, price: 50 })),
        );
    });

    it.each([
        ['한 회차가 1주 미만', 2, 100, 90, 3],
        ['횟수 1', 10, 100, 90, 1],
        ['횟수 과대', 10, 100, 90, MAX_SPLITS + 1],
        ['횟수 소수', 10, 100, 90, 2.5],
        ['수량 소수', 2.5, 100, 90, 2],
        ['첫 가격 0', 10, 0, 90, 2],
        ['끝 가격 음수', 10, 100, -1, 2],
        ['끝 가격 NaN', 10, 100, NaN, 2],
        ['첫 가격 무한', 10, Infinity, 90, 2],
    ])('worst: %s이면 나누지 않는다(null)', (_name, quantity, from, to, count) => {
        expect(splitPlan(quantity, from, to, count)).toBeNull();
    });
});
