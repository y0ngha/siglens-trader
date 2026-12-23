import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    decimalInput,
    botExitFacts,
    describeCondition,
    describeExits,
    EMPTY_EXIT,
    errorText,
    failureText,
    exitPrices,
    exitsOf,
    integerInput,
    isLiveOrder,
    isNoAnswer,
    levelsFor,
    MAX_SPLITS,
    orderStart,
    orderStatus,
    partnerGroup,
    planExit,
    priceLadder,
    priceStep,
    priceText,
    readAccount,
    readRecent,
    readRegularOnly,
    readReservation,
    reasonText,
    recentOutcomes,
    rememberAccount,
    rememberRegularOnly,
    rememberSymbol,
    reservationName,
    reservedShares,
    signedUsd,
    splitLevels,
    splitPlan,
    stopFallsShort,
    unpaired,
    usd,
    withExitPrice,
} from '../trade';
import {
    ApiError,
    type ChartData,
    type ConditionalOrder,
    type ManualOrder,
    type Position,
} from '../api';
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
        // 표에 없는 코드로 끝나면 무엇을 할지 적는다. 글 가운데의 낱말은 두고 본다.
        expect(reasonText('주문 거절: not-found')).toBe(
            '주문 거절: 증권사 앱에서 확인하세요 (not-found)',
        );
        expect(reasonText('pre-market orders are closed')).toBe('pre-market orders are closed');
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

    it('정규장만 보는 것이 기본이다. 끄면 다음에도 꺼져 있다', () => {
        expect(readRegularOnly()).toBe(true);
        rememberRegularOnly(false);
        expect(readRegularOnly()).toBe(false);
        rememberRegularOnly(true);
        expect(readRegularOnly()).toBe(true);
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
        expect(readRegularOnly()).toBe(true);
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

describe('걸어 둔 매도 예약', () => {
    const exit = (over: Partial<ConditionalOrder>) =>
        ({
            side: 'sell',
            symbol: 'LAES',
            quantity: 10,
            condition: 'price_lte',
            triggerPrice: '2.37',
            triggerBasis: null,
            triggerPct: null,
            ...over,
        }) as ConditionalOrder;
    const target = (price: string) => exit({ condition: 'price_gte', triggerPrice: price });

    it('이 종목의 매도만, 낮은 가격부터. 가격이 없는 것은 뒤에 둔다', () => {
        const open = exit({ condition: 'at_open', triggerPrice: null });
        const all = [
            open,
            target('10.5'),
            exit({ side: 'buy' }),
            exit({ symbol: 'NVDA' }),
            exit({ triggerPrice: '9' }),
            exit({ condition: 'at_close', triggerPrice: null }),
        ];
        const found = exitsOf(all, 'LAES');
        // 글자로 견주면 "10.5"가 "9"보다 앞선다.
        expect(found.map((o) => o.triggerPrice)).toEqual(['9', '10.5', null, null]);
        expect(found[2]).toBe(open);
    });

    it('내려가면 손절, 올라가면 익절이다. 가격이 날마다 바뀌는 것은 기준과 %로 적는다', () => {
        expect(describeExits([exit({}), target('2.9')], 10)).toBe('손절 $2.37, 익절 $2.90');
        expect(
            describeExits(
                [
                    exit({ triggerPrice: null, triggerBasis: 'open', triggerPct: '-3' }),
                    exit({
                        condition: 'price_gte',
                        triggerPrice: null,
                        triggerBasis: 'prev_close',
                        triggerPct: '5',
                    }),
                ],
                10,
            ),
        ).toBe('손절 시가 -3.0%, 익절 전일 종가 +5.0%');
        expect(
            describeExits(
                [
                    exit({ condition: 'at_open', triggerPrice: null }),
                    exit({ condition: 'at_close', triggerPrice: null }),
                ],
                10,
            ),
        ).toBe('장 시작에 매도, 장 마감에 매도');
    });

    it('내 주식과 수량이 다르면 몇 주인지 적고, 손절이 모자라면 안다', () => {
        const stop = (quantity: number) => exit({ quantity });
        expect(describeExits([stop(4), target('2.9')], 10)).toBe('손절 $2.37 (4주), 익절 $2.90');
        expect(stopFallsShort([stop(4)], 10)).toBe(true);
        // 나눠 건 손절은 합쳐서 센다. 익절은 손절이 아니다.
        expect(stopFallsShort([stop(4), stop(6)], 10)).toBe(false);
        expect(stopFallsShort([target('2.9')], 10)).toBe(false);
        expect(stopFallsShort([], 10)).toBe(false);
    });

    it('edge: 셋까지만 적고 나머지는 건수로. 없으면 빈 글자', () => {
        expect(describeExits(['3', '4', '5', '6', '7'].map(target), 10)).toBe(
            '익절 $3.00, 익절 $4.00, 익절 $5.00 외 2건, 손절 없음',
        );
        expect(describeExits([], 10)).toBe('');
    });

    it('차트와 가격표에 적는 이름', () => {
        expect(
            [exit({ side: 'buy' }), exit({}), target('3'), exit({ condition: 'at_open' })].map(
                reservationName,
            ),
        ).toEqual(['매수 예약', '손절 예약', '익절 예약', '매도 예약']);
    });
});

describe('botExitFacts: 봇이 언제 파는가', () => {
    const position = (over: Partial<Position>) =>
        ({ exitRule: 'mr', maxHoldDays: 10, ...over }) as Position;
    it('5일선, 재난 손절, 최대 보유 기간', () => {
        expect(
            botExitFacts(position({ targetPrice: '104.2', stopPrice: '90', holdDays: 3 })),
        ).toEqual([
            ['마감 때 매도', '$104.20 넘으면'],
            ['손절', '$90.00'],
            ['보유 기한', '3 / 10거래일'],
        ]);
        // 모르는 값은 지어내지 않는다.
        expect(botExitFacts(position({ targetPrice: null }))).toEqual([
            ['마감 때 매도', '5일선 넘으면'],
            ['보유 기한', '최대 10거래일'],
        ]);
    });
    it('손절가가 비어 있는 이유를 아는 화면은 그 말을 적는다. 손절가가 있으면 그것이 먼저다', () => {
        const stopOf = (over: Partial<Position>) => botExitFacts(position(over), '계산 전')![1];
        expect(stopOf({ stopPrice: null })).toEqual(['손절', '계산 전']);
        expect(stopOf({ stopPrice: '90' })).toEqual(['손절', '$90.00']);
    });
    it('지수 규칙은 정해진 날에 판다. 앞 규칙의 손절가가 남아 있어도 손절은 없다', () => {
        const index = position({
            exitRule: 'index',
            maxHoldDays: 5,
            holdDays: 0,
            stopPrice: '90',
            targetPrice: '104.2',
        });
        expect(botExitFacts(index, '계산 전')).toEqual([
            ['손절', '없음'],
            ['보유 기한', '0 / 5거래일'],
        ]);
    });
    it('worst: 규칙을 못 읽었으면 아무 말도 하지 않는다', () => {
        expect(botExitFacts(position({ exitRule: undefined }))).toBeNull();
        expect(botExitFacts(position({ maxHoldDays: undefined }))).toBeNull();
    });
});

describe('recentOutcomes: 자는 사이 어떻게 됐나', () => {
    it('증권사 앱에서 판 것도 체결이다. 봇의 주식이어도 센다', () => {
        const at = '2026-12-22T15:00:00Z';
        const sale = { status: 'outside', filledQuantity: 0, createdAt: at, resolvedAt: at };
        expect(recentOutcomes([sale as ManualOrder], [], Date.parse(at) + 1000).filled).toBe(1);
    });

    const now = Date.parse('2026-12-22T18:00:00Z');
    const order = (over: Partial<ManualOrder>) =>
        ({
            status: 'filled',
            filledQuantity: 1,
            createdAt: '2026-12-22T15:00:00Z',
            resolvedAt: '2026-12-22T15:00:00Z',
            ...over,
        }) as ManualOrder;
    const failed = (over: Partial<ConditionalOrder> = {}) =>
        ({
            status: 'failed',
            manualOrderId: null,
            createdAt: '2026-12-01T15:00:00Z',
            resolvedAt: '2026-12-22T15:00:00Z',
            ...over,
        }) as ConditionalOrder;
    it('지난 24시간의 체결과 실패만 센다', () => {
        expect(
            recentOutcomes(
                [
                    order({}),
                    order({ status: 'partial' }),
                    order({ status: 'rejected', filledQuantity: 0 }),
                    order({ status: 'error', filledQuantity: 0, resolvedAt: null }),
                    order({ status: 'canceled', filledQuantity: 0 }),
                    order({ resolvedAt: '2026-12-21T15:00:00Z' }),
                ],
                [
                    failed(),
                    failed({ status: 'expired' }),
                    failed({ resolvedAt: '2026-12-20T00:00:00Z' }),
                ],
                now,
            ),
        ).toEqual({ filled: 2, failed: 3 });
    });
    it('거절된 예약은 그 주문에도 적혀 있어 한 번만 센다', () => {
        expect(
            recentOutcomes(
                [order({ status: 'rejected', filledQuantity: 0 })],
                [failed({ manualOrderId: 7 })],
                now,
            ).failed,
        ).toBe(1);
    });
});

describe('답을 받지 못한 것', () => {
    it('돈이 움직이는 버튼의 실패: 나가지 않은 것이 확실할 때만 "하지 못했다"고 한다', () => {
        const say = (err: unknown) => failureText(err, '청산하지 못했습니다');
        expect(say(new ApiError(409, '{"error":"이미 매도 주문이 있습니다"}'))).toBe(
            '청산하지 못했습니다: 이미 매도 주문이 있습니다',
        );
        // 서버가 결말을 말한 5xx는 그 말만.
        expect(say(new ApiError(502, '{"error":"주문이 나갔는지 확인하지 못했습니다"}'))).toBe(
            '주문이 나갔는지 확인하지 못했습니다',
        );
        const unknown = '답을 받지 못했습니다. 주문이 나갔을 수 있으니 증권사 앱에서 확인하세요.';
        expect(say(new TypeError('Failed to fetch'))).toBe(unknown);
        expect(say(new ApiError(504, '<html>Gateway Timeout</html>'))).toBe(unknown);
    });

    it('연결이 끊겼거나 앞단의 오류 화면이면 그렇다. 서버가 답한 오류는 아니다', () => {
        expect(isNoAnswer(new TypeError('Failed to fetch'))).toBe(true);
        expect(isNoAnswer(new ApiError(504, '<html>Gateway Timeout</html>'))).toBe(true);
        expect(isNoAnswer(new ApiError(502, '{"error":"주문 결과를 확인하지 못했습니다"}'))).toBe(
            false,
        );
        expect(isNoAnswer(new ApiError(409, 'x'))).toBe(false);
        expect(isNoAnswer(new Error('x'))).toBe(false);
        expect(errorText(new TypeError('Failed to fetch'))).toBe(
            '연결이 끊겨 답을 받지 못했습니다',
        );
    });
});

describe('planExit, partnerGroup: 걸어 둔 것과 새로 거는 것', () => {
    const stop = (over: Partial<ConditionalOrder> = {}) =>
        ({
            condition: 'price_lte',
            triggerPrice: '95',
            quantity: 10,
            groupId: 'g-stop',
            ...over,
        }) as ConditionalOrder;
    const target = (over: Partial<ConditionalOrder> = {}) =>
        stop({ condition: 'price_gte', triggerPrice: '120', groupId: 'g-target', ...over });
    const plan = (exits: ConditionalOrder[], price = 90, quantity = 10) =>
        planExit('stop', exits, price, quantity, 10);

    it('보유를 넘지 않으면 새로 걸고, 넘으면 하나뿐인 것을 고친다', () => {
        expect(plan([])).toEqual({ kind: 'new' });
        // 반대쪽은 상관없다.
        expect(plan([target()])).toEqual({ kind: 'new' });
        expect(plan([stop({ quantity: 4 })], 90, 6)).toEqual({ kind: 'new' });
        const old = stop({ quantity: 4 });
        expect(plan([old], 90, 7)).toEqual({ kind: 'replace', old });
        // 가격이 같아도 수량이 다르면 고치는 것이다.
        expect(plan([old], 95, 10)).toEqual({ kind: 'replace', old });
    });

    it('worst: 고칠 것을 하나로 정할 수 없으면 막는다. 걸어 둔 그대로면 할 일이 없다', () => {
        expect(plan([stop()], 95)).toEqual({ kind: 'same' });
        for (const exits of [
            [stop({ quantity: 5 }), stop({ quantity: 5, triggerPrice: '80' })],
            [stop({ triggerPrice: null, triggerBasis: 'open' })],
        ]) {
            expect(plan(exits, 95).kind).toBe('blocked');
        }
    });

    it('worst: 이미 짝이 있는 것과는 묶지 않는다. 셋이 한 묶음이면 하나가 나갈 때 남은 주식의 손절까지 취소된다', () => {
        const pair = [stop({ groupId: 'g1' }), target({ groupId: 'g1' })];
        expect(partnerGroup('stop', pair, 10)).toBeNull();
        expect(partnerGroup('target', pair, 10)).toBeNull();
        // 짝이 없는 것이 하나 더 있으면 그것과 묶는다.
        expect(partnerGroup('target', [...pair, stop({ groupId: 'g2' })], 10)).toBe('g2');
    });

    it('옮기는 것 가운데 다른 예약과 짝인 것은 새로 짝짓지 않는다', () => {
        const s = stop({ id: 1, groupId: 'g1' });
        const t = target({ id: 2, groupId: 'g1' });
        const alone = stop({ id: 3, groupId: 'g3' });
        const legacy = stop({ id: 4, groupId: null });
        expect(unpaired([s], [s, t])).toEqual([]);
        // 둘을 같이 옮기면 둘 다 이번 것이다.
        expect(unpaired([s, t], [s, t])).toEqual([s, t]);
        expect(unpaired([alone, legacy], [alone, legacy, t])).toEqual([alone, legacy]);
    });

    it('짝: 반대쪽에 같은 수량으로 하나만 있을 때 그 묶음을 쓴다', () => {
        expect(partnerGroup('target', [stop()], 10)).toBe('g-stop');
        expect(partnerGroup('stop', [stop(), target()], 10)).toBe('g-target');
        expect(partnerGroup('target', [stop()], 5)).toBeNull();
        expect(partnerGroup('target', [stop(), stop()], 10)).toBeNull();
        expect(partnerGroup('target', [], 10)).toBeNull();
        // 주문칸의 예약으로 건 것은 묶음이 없다.
        expect(partnerGroup('target', [stop({ groupId: null })], 10)).toBeNull();
    });
});

describe('분석이 낸 가격', () => {
    const levels: ChartData['levels'] = [
        { price: 2.32, kind: 'support', note: '피보나치 61.8%' },
        { price: 2.37, kind: 'support', note: '매물대 하단' },
        { price: 3, kind: 'resistance', note: '최대 매물대' },
        { price: 2.9, kind: 'resistance', note: '라운드 피겨' },
        { price: 2.05, kind: 'stop' },
        { price: 3, kind: 'target' },
        { price: 2.5, kind: 'entry' },
    ];
    const brief = (list: { price: number; name: string; note?: string }[]) =>
        list.map((l) => [l.name, l.price, l.note]);

    it('지금 가격의 위와 아래로 가르고 가까운 것부터 놓는다', () => {
        const { above, below } = splitLevels(levels, 2.62);
        expect(brief(above)).toEqual([
            ['저항', 2.9, '라운드 피겨'],
            // 목표가가 저항과 같은 가격이면 한 줄이다: 이름은 목표, 근거는 저항의 것.
            ['목표', 3, '최대 매물대'],
        ]);
        expect(brief(below)).toEqual([
            ['진입', 2.5, undefined],
            ['지지', 2.37, '매물대 하단'],
            ['지지', 2.32, '피보나치 61.8%'],
            ['손절', 2.05, undefined],
        ]);
    });

    it('같은 가격이면 순서와 상관없이 진입, 손절, 목표가 이름을 갖는다', () => {
        const [target, resistance] = [
            { price: 3, kind: 'target' as const },
            { price: 3, kind: 'resistance' as const, note: '전고점' },
        ];
        for (const pair of [
            [target, resistance],
            [resistance, target],
        ]) {
            expect(brief(splitLevels(pair, 2).above)).toEqual([['목표', 3, '전고점']]);
        }
    });

    it('깨진 지지는 저항, 넘어선 저항은 지지다. 지금 가격과 같은 것은 뺀다', () => {
        expect(brief(splitLevels(levels, 2.35).above)[0]).toEqual(['저항', 2.37, '매물대 하단']);
        expect(brief(splitLevels(levels, 2.95).below)[0]).toEqual(['지지', 2.9, '라운드 피겨']);
        const at = splitLevels(levels, 2.9);
        expect([...at.above, ...at.below].some((l) => l.price === 2.9)).toBe(false);
    });

    it('일마다 쓸 가격만: 매수는 진입과 지지, 손절은 지지와 손절, 익절은 저항과 목표', () => {
        const prices = (action: 'buy' | 'stop' | 'target', price: number | null = 2.62) =>
            levelsFor(action, levels, price).map((l) => l.price);
        expect(prices('buy')).toEqual([2.5, 2.37, 2.32]);
        expect(prices('stop')).toEqual([2.37, 2.32, 2.05]);
        expect(prices('target')).toEqual([2.9, 3]);
        // 시세를 모르면 어느 쪽인지 알 수 없다.
        expect(prices('stop', null)).toEqual([]);
        // 이미 지난 목표가와 손절가는 내놓지 않는다.
        expect(prices('target', 5)).toEqual([]);
        expect(prices('stop', 1)).toEqual([]);
    });
});

describe('orderStart: 고른 가격으로 주문칸을 열 때', () => {
    it.each([
        ['buy', 90, 100, 'limit'],
        ['buy', 110, 100, 'reserve'],
        ['sell', 110, 100, 'limit'],
        ['sell', 90, 100, 'reserve'],
        // 현재가 그대로이거나 현재가를 모르면 지정가다.
        ['buy', 100, 100, 'limit'],
        ['sell', 100, 100, 'limit'],
        ['buy', 110, null, 'limit'],
    ] as const)('%s %d, 현재가 %s → %s', (side, price, now, kind) => {
        expect(orderStart(side, price, now)).toEqual({ price, kind });
    });
});

describe('손절, 익절칸', () => {
    const draft = (over = {}) => ({ ...EMPTY_EXIT, ...over });

    it('%는 평단에서, 가격은 적은 그대로 읽는다. 빈칸은 걸지 않는 것이다', () => {
        expect(exitPrices(draft({ stop: '5', target: '10' }), 100)).toEqual({
            stop: 95,
            target: 110,
        });
        expect(exitPrices(draft({ mode: 'price', stop: '94.5' }), 100)).toEqual({
            stop: 94.5,
            target: null,
        });
        expect(exitPrices(draft(), 100)).toEqual({ stop: null, target: null });
    });

    it('edge: 1달러 미만은 소수 넷째 자리까지 살린다', () => {
        expect(exitPrices(draft({ stop: '3' }), 0.5).stop).toBe(0.485);
    });

    it('worst: 숫자가 아니거나 0 이하면 NaN이다', () => {
        for (const text of ['.', '0', '-1', 'x']) {
            expect(exitPrices(draft({ stop: text }), 100).stop).toBeNaN();
        }
    });

    it('분석의 가격을 넣으면 가격 입력이 된다. 다른 쪽에 %로 적은 것은 가격으로 남고, 손대지 않은 것은 그대로다', () => {
        expect(withExitPrice(EMPTY_EXIT, 'stop', 2.37, 2.9)).toEqual({
            mode: 'price',
            stop: '2.37',
            target: null,
        });
        expect(withExitPrice(draft({ target: '10' }), 'stop', 2.37, 2.9)).toEqual({
            mode: 'price',
            stop: '2.37',
            target: '3.19',
        });
        // 읽을 수 없던 글자는 옮기지 않는다.
        expect(withExitPrice(draft({ target: '.' }), 'stop', 2.37, 2.9).target).toBe('');
        expect(
            withExitPrice(draft({ mode: 'price', stop: '2.3', target: '3' }), 'target', 2.95, 2.9),
        ).toEqual({ mode: 'price', stop: '2.30', target: '2.95' });
    });
});

describe('reservedShares', () => {
    const c = (over: Partial<ConditionalOrder>) =>
        ({ id: 1, side: 'sell', quantity: 20, groupId: null, ...over }) as ConditionalOrder;
    it('손절과 익절 한 쌍은 한 번만 센다. 따로 건 것은 더하고, 매수는 뺀다', () => {
        expect(reservedShares([c({ groupId: 'a' }), c({ id: 2, groupId: 'a' })])).toBe(20);
        expect(reservedShares([c({ groupId: 'a' }), c({ id: 2, groupId: 'a', quantity: 5 })])).toBe(
            20,
        );
        expect(reservedShares([c({}), c({ id: 2, quantity: 5 })])).toBe(25);
        expect(reservedShares([c({ side: 'buy' })])).toBe(0);
        expect(reservedShares([])).toBe(0);
    });
});
