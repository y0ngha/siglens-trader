import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    isMet,
    readBy,
    botExitFacts,
    brokerReservationText,
    clockText,
    decimalInput,
    describeCondition,
    describeExits,
    describeReservation,
    EMPTY_EXIT,
    errorText,
    exitHints,
    exitPrices,
    exitsOf,
    failureText,
    integerInput,
    isLiveOrder,
    isNoAnswer,
    levelsFor,
    myAvgPrice,
    myShare,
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
    canSplitFrom,
    dailyBase,
    dailyPrice,
    firstPercent,
    signedPct,
    splitEnd,
    splitStart,
    stepDaily,
    toDailyPct,
    readSplits,
    reasonText,
    recentEvents,
    rememberAccount,
    rememberRegularOnly,
    rememberSymbol,
    reservationName,
    reservedShares,
    reservedText,
    routeText,
    shortDate,
    signedUsd,
    splitLevels,
    splitRows,
    stopFallsShort,
    unpaired,
    untilText,
    usd,
    whereText,
    readExitBasis,
    rememberExitBasis,
    stepPercent,
    withExitPrice,
    withoutReserved,
} from '../trade';
import {
    ApiError,
    type BrokerReservation,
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
        [{ condition: 'at_open' }, '정규장이 열리면'],
        [{ condition: 'at_close' }, '정규장 마감 직전에'],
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

describe('종가나 시가에서 몇 %', () => {
    const quote = { price: 200, open: 210, previousClose: 190, marketOpen: true };
    const read = (over: Partial<Parameters<typeof readReservation>[0]> = {}) =>
        readReservation({ when: 'open', pct: -10, price: 200, quote, ...over });

    it('%를 그대로 보내고, 지금 아는 기준으로 센 가격을 함께 준다', () => {
        expect(read()).toEqual({
            reservation: { condition: 'price_lte', triggerBasis: 'open', triggerPct: -10 },
            at: 189,
            problem: null,
        });
        expect(read({ when: 'prev_close', pct: 10 })).toEqual({
            reservation: { condition: 'price_gte', triggerBasis: 'prev_close', triggerPct: 10 },
            at: 209,
            problem: null,
        });
    });

    it('기준: 열려 있으면 오늘 장의 것, 닫혀 있으면 방금 끝난 장의 종가다. 시가는 열려야 안다', () => {
        expect(dailyBase('open', quote)).toBe(210);
        expect(dailyBase('prev_close', quote)).toBe(190);
        const closed = { ...quote, marketOpen: false };
        expect(dailyBase('open', closed)).toBeNull();
        expect(dailyBase('prev_close', closed)).toBe(200);
        // 열린 직후에는 어제 시세가 섞여 있다: 전일 종가 자리에 그저께 종가가 들어 있다.
        const justOpened = { ...quote, open: null };
        expect(dailyBase('open', justOpened)).toBeNull();
        expect(dailyBase('prev_close', justOpened)).toBeNull();
        expect(dailyBase('prev_close', undefined)).toBeNull();
        expect(dailyBase('prev_close', { ...closed, price: null })).toBeNull();
    });

    it('worst: 한계를 넘겨 쳐도 가격이 0 아래로 가지 않는다', () => {
        expect(dailyPrice('prev_close', -3, quote)).toBe(184.3);
        expect(dailyPrice('prev_close', -120, quote)).toBe(0);
        expect(dailyPrice('open', 5, { ...quote, marketOpen: false })).toBeNull();
        expect(read({ pct: -120 })).toMatchObject({ at: 0, reservation: null });
    });

    it('장 시작과 장 마감은 값이 필요 없다. 시세를 몰라도 걸 수 있다', () => {
        expect(read({ when: 'at_open', price: null })).toEqual({
            reservation: { condition: 'at_open' },
            at: null,
            problem: null,
        });
        expect(read({ when: 'at_close' }).reservation).toEqual({ condition: 'at_close' });
    });

    it.each([
        ['% 없음', { pct: 0 }, '비율(%)을'],
        ['서버가 0으로 읽는 %', { pct: 0.004 }, '비율(%)을'],
        ['내리는 % 과대', { pct: -91 }, '90%까지'],
        ['오르는 % 과대', { pct: 101 }, '100%까지'],
        ['이미 지남(시가)', { pct: -4 }, '이미 $201.60'],
        ['이미 지남(전일 종가)', { when: 'prev_close' as const, pct: 5 }, '이미 $199.50'],
    ])('worst: %s이면 걸 수 없다', (_name, over, problem) => {
        const result = read(over);
        expect(result.reservation).toBeNull();
        expect(result.problem).toContain(problem);
    });

    it('한계의 끝까지는 받는다', () => {
        expect(read({ pct: -90 }).problem).toBeNull();
        expect(read({ pct: 100 }).problem).toBeNull();
        expect(read({ when: 'prev_close', pct: -0.01, price: 191 }).problem).toBeNull();
    });

    it('닫혀 있는 동안에는 지금 가격이 지나 있어도 막지 않는다. 다음 장의 일이다', () => {
        const closed = { ...quote, marketOpen: false };
        for (const price of [150, 250]) {
            for (const pct of [-3, 3]) {
                const result = read({ when: 'prev_close', pct, price, quote: closed });
                expect(result.problem).toBeNull();
                expect(result.at).toBe(pct > 0 ? 206 : 194);
            }
        }
    });

    it.each([
        [5, 1, 6],
        [5, -1, 4],
        [1.5, -1, 1],
        [1.5, 1, 2],
        [-2.5, -1, -3],
        [-2.5, 1, -2],
        // 0은 방향이 없다.
        [1, -1, -1],
        [0.5, -1, -1],
        [-1, 1, 1],
        [-0.5, 1, 1],
        [0, 1, 1],
        [0, -1, -1],
        [100, 1, 100],
        [-90, -1, -90],
        [500, 1, 100],
    ] as const)('stepDaily: %d%에서 %d로 옮기면 %d%다', (from, direction, to) => {
        expect(stepDaily(from, direction)).toBe(to);
    });

    it('부호와 숫자를 따로 들고 있는다. 숫자를 지워도 방향이 남는다', () => {
        expect(toDailyPct(-3)).toEqual({ isUp: false, text: '3' });
        expect(toDailyPct(5)).toEqual({ isUp: true, text: '5' });
        expect(signedPct({ isUp: false, text: '2.5' })).toBe(-2.5);
        expect(signedPct({ isUp: true, text: '' })).toBe(0);
        expect(signedPct({ isUp: true, text: '.' })).toBe(0);
    });

    it('재기 시작하는 값은 그 일의 첫 배지다', () => {
        expect(firstPercent('sell', 'limit')).toBe(5);
        expect(firstPercent('sell', null)).toBe(5);
        expect(firstPercent('sell', 'stop')).toBe(-3);
        expect(firstPercent('buy', 'limit')).toBe(-3);
        expect(firstPercent('buy', 'stop')).toBe(3);
    });
});

describe('나눠 걸기를 채우는 값', () => {
    it.each([
        ['기다리는 매도', 'sell', 220, 'limit', true],
        ['기다리는 매수', 'buy', 190, 'limit', true],
        ['손절', 'sell', 190, 'stop', true],
        ['돌파 매수', 'buy', 210, 'stop', true],
        ['지금 낼 매도', 'sell', 199, 'limit', false],
        ['지금 낼 매수', 'buy', 201, 'limit', false],
        ['현재가', 'sell', 200, 'limit', false],
        ['현재가 바로 위', 'sell', 200.19, 'limit', false],
        ['현재가 바로 아래의 손절', 'sell', 199.81, 'stop', false],
        ['시세가 이미 지나친 손절', 'sell', 210, 'stop', false],
        ['시세가 이미 지나친 돌파 매수', 'buy', 190, 'stop', false],
        ['가격 없음', 'sell', 0, 'limit', false],
    ] as const)('%s에서 나눌 수 있는가', (_name, side, at, reads, can) => {
        expect(canSplitFrom(side, at, reads, 200)).toBe(can);
    });

    it('시세를 모르면 적은 가격을 믿는다', () => {
        expect(canSplitFrom('sell', 199, 'limit', null)).toBe(true);
        expect(canSplitFrom('sell', 0, null, null)).toBe(false);
    });

    it('첫 가격은 그 일의 첫 배지고, 마지막 가격은 현재가 반대쪽으로 회차마다 3%씩이다', () => {
        expect(splitStart('sell', null, 200)).toBeCloseTo(210);
        expect(splitStart('buy', 'limit', 200)).toBeCloseTo(194);
        // 하려던 일이 손절이면 손절의 첫 배지다.
        expect(splitStart('sell', 'stop', 200)).toBeCloseTo(194);
        expect(splitStart('buy', 'stop', 200)).toBeCloseTo(206);
        expect(splitEnd('sell', 210, 200, 3)).toBe('222.00');
        expect(splitEnd('sell', 190, 200, 3)).toBe('178.00');
        expect(splitEnd('buy', 194, 200, 5)).toBe('170.00');
        expect(splitEnd('buy', 210, 200, 2)).toBe('216.00');
    });

    it('첫 가격이 현재가와 같게 보이면 그 방향이 기다리는 쪽이다. 센트 아래의 차이로 손절이 되면 안 된다', () => {
        expect(splitEnd('sell', 86.13, 86.1349, 2)).toBe('88.71');
        expect(splitEnd('buy', 86.13, 86.1251, 2)).toBe('83.55');
    });

    it('edge: 모르면 비우고, 아무리 내려도 0 아래로 가지 않는다', () => {
        expect(splitEnd('sell', 0, 200, 3)).toBe('');
        expect(splitEnd('sell', 210, null, 3)).toBe('');
        expect(Number(splitEnd('buy', 4, 200, 5))).toBeGreaterThan(0);
        expect(splitEnd('buy', 0.9, 1, 3)).toBe('0.8400');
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

describe('나눠 걸기', () => {
    const brief = (...args: Parameters<typeof splitRows>) =>
        splitRows(...args).map((r) => `${r.price} ${r.quantity}`);

    it('수량을 고르게 나누고 가격을 같은 간격으로 놓는다. 나머지는 앞 회차부터', () => {
        expect(brief(10, 190, 170, 3)).toEqual(['190.00 4', '180.00 3', '170.00 3']);
        // 올라가는 쪽(분할 매도)도 같다. 가격은 센트로 맞추고 수량의 합은 그대로다.
        expect(brief(7, 100, 101, 4)).toEqual(['100.00 2', '100.33 2', '100.67 2', '101.00 1']);
        // 1달러 미만은 넷째 자리까지다.
        expect(brief(2, 0.5, 0.45, 2)).toEqual(['0.5000 1', '0.4500 1']);
    });

    it('마지막 가격이 아직 없으면 첫 회차만 채운다. 나머지는 직접 적는다', () => {
        expect(brief(4, 190, 0, 3)).toEqual(['190.00 2', ' 1', ' 1']);
        expect(brief(1, 0, 170, 2)).toEqual([' 1', ' ']);
    });

    it('회차를 읽는다: 모두 현재가보다 낮으면 이하, 높으면 이상이 될 때 나간다', () => {
        const rows = [
            { price: '190', quantity: '1' },
            { price: '185', quantity: '3' },
        ];
        expect(readSplits(rows, 200)).toEqual({
            tranches: [
                { price: 190, quantity: 1 },
                { price: 185, quantity: 3 },
            ],
            condition: 'price_lte',
            problem: null,
        });
        expect(readSplits(rows, 180)).toMatchObject({ condition: 'price_gte', problem: null });
    });

    it('worst: 무엇을 거는지는 가격을 정한 그때의 시세로 읽는다. 시세가 회차를 지나쳤다고 손절이 익절이 되지 않는다', () => {
        const stops = [
            { price: '190', quantity: '1' },
            { price: '185', quantity: '3' },
        ];
        const passed = { condition: 'price_lte', problem: '회차는 모두 현재가보다 낮아야 합니다' };
        expect(readSplits(stops, 188, 200)).toMatchObject(passed);
        expect(readSplits(stops, 180, 200)).toMatchObject(passed);
        expect(readSplits(stops, 199, 200)).toMatchObject({ ...passed, problem: null });
        expect(readSplits(stops, 200, 180)).toMatchObject({
            condition: 'price_gte',
            problem: '회차는 모두 현재가보다 높아야 합니다',
        });
        // 그때부터 걸쳐 있었거나 그때의 시세를 모르면 지금 시세로 읽는다.
        expect(readSplits(stops, 180, 188)).toMatchObject({ condition: 'price_gte' });
        expect(readSplits(stops, 200, null)).toMatchObject({ condition: 'price_lte' });
        // 시세를 못 읽는 동안에도 무엇을 걸던 것인지는 안다.
        expect(readSplits(stops, null, 200)).toMatchObject({ condition: 'price_lte' });
    });

    it('수량이 모자라도 무엇을 거는지는 안다. 가격이 빠졌으면 모른다', () => {
        const row = (price: string, quantity: string) => ({ price, quantity });
        expect(readSplits([row('190', '1'), row('185', '')], 200).condition).toBe('price_lte');
        expect(readSplits([row('190', '1'), row('', '1')], 200).condition).toBeNull();
        expect(readSplits([row('190', '1'), row('210', '1')], 200).condition).toBeNull();
    });

    it.each([
        [
            '가격이 빈 회차',
            [
                ['190', '1'],
                ['', '1'],
            ],
            200,
            '회차마다 가격을 입력하세요',
        ],
        [
            '회차보다 적은 주식',
            [
                ['190', '1'],
                ['180', ''],
            ],
            200,
            '2번에 나누려면 2주 이상',
        ],
        [
            '한 회차가 0주',
            [
                ['190', '3'],
                ['180', ''],
            ],
            200,
            '회차마다 1주 이상',
        ],
        [
            '현재가 양쪽',
            [
                ['190', '1'],
                ['210', '1'],
            ],
            200,
            '모두 낮아야 합니다',
        ],
        [
            '현재가와 같은 회차',
            [
                ['200', '1'],
                ['190', '1'],
            ],
            200,
            '모두 낮아야 합니다',
        ],
        [
            '시세를 모른다',
            [
                ['190', '1'],
                ['180', '1'],
            ],
            null,
            '시세를 읽지 못해',
        ],
    ])('worst: %s이면 걸 수 없다', (_name, rows, price, problem) => {
        const read = readSplits(
            rows.map(([p, quantity]) => ({ price: p!, quantity: quantity! })),
            price,
        );
        expect(read.problem).toContain(problem);
    });
});

describe('내 몫', () => {
    const held = (over: object) => ({
        quantity: 13,
        avgPrice: 80,
        botQuantity: 10,
        manualQuantity: 3,
        manualAvgPrice: 50,
        ...over,
    });
    it.each([
        ['섞였으면 내 수량과 내 평단', held({}), [3, 50, false]],
        ['소수 주도 내 것이다', held({ quantity: 13.6 }), [3.6, 50, false]],
        ['내 평단을 못 셌으면 전체 평단', held({ manualAvgPrice: null }), [3, 80, true]],
        ['내 것뿐', held({ botQuantity: 0, manualQuantity: 13 }), [13, 80, false]],
        ['봇의 것뿐', held({ botQuantity: 13, manualQuantity: 0 }), [13, 80, false]],
    ])('%s', (_name, h, [quantity, avgPrice, blended]) => {
        expect(myShare(h)).toEqual({ quantity, avgPrice, blended });
    });
    it.each([
        ['내 평단을 안다', held({}), 50],
        ['worst: 봇의 주식이 섞여 셀 수 없다', held({ manualAvgPrice: null }), null],
        ['worst: 증권사가 평단을 주지 않았다', held({ botQuantity: 0, avgPrice: 0 }), null],
        ['보유가 없다', undefined, null],
    ])('손익을 셀 평단: %s', (_name, h, expected) => {
        expect(myAvgPrice(h)).toBe(expected);
    });
});

describe('시각', () => {
    const now = new Date(2026, 11, 23, 19, 0).getTime();
    it('하루 안이면 시각만, 그보다 멀면 날짜까지', () => {
        expect(clockText(new Date(2026, 11, 24, 6, 0).toISOString(), now)).toBe('06:00');
        expect(clockText(new Date(2026, 11, 28, 23, 30).getTime(), now)).toBe('12. 28. 23:30');
        expect(shortDate(new Date(2027, 0, 22).getTime())).toBe('1. 22.');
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
            expiresAt: '2100-01-01T00:00:00Z',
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
        ).toBe('정규장 시작에 매도, 정규장 마감에 매도');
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

    it('곧 끝나는 것은 언제까지인지 적는다. 오늘 밤 사라질 손절이 30일짜리와 똑같이 보이면 안 된다', () => {
        const now = new Date(2026, 11, 23, 19, 0).getTime();
        const until = (day: number) => new Date(2026, 11, day, 6, 0).toISOString();
        const say = (over: Partial<ConditionalOrder>) => describeExits([exit(over)], 10, now);
        expect(say({ expiresAt: until(24) })).toBe('손절 $2.37 (06:00까지)');
        expect(say({ expiresAt: until(28), quantity: 4 })).toBe(
            '손절 $2.37 (4주, 12. 28. 06:00까지)',
        );
        expect(say({ expiresAt: until(31) })).toBe('손절 $2.37');
        // 장 시작 매도는 그때 끝나는 것이 당연하다.
        expect(say({ condition: 'at_open', expiresAt: until(24) })).toBe('정규장 시작에 매도');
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
    it('서버가 시각을 주면 언제 팔지를 시각으로 적는다', () => {
        const now = Date.now();
        const facts = botExitFacts(
            position({
                targetPrice: '104.2',
                holdDays: 3,
                decidesAt: new Date(now + 3_600_000).toISOString(),
                sellBy: new Date(2027, 0, 7, 5, 40).toISOString(),
            }),
        )!;
        expect(facts[0]![1]).toBe(`${clockText(now + 3_600_000)}에 $104.20 넘으면`);
        expect(facts[1]).toEqual(['보유 기한', '1. 7. 05:40까지']);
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

describe('예약이 어디에 있는가', () => {
    /** 12-23(수) 13:00 KST. */
    const now = new Date(2026, 11, 23, 13, 0).getTime();
    const opens = new Date(2026, 11, 23, 23, 30).toISOString();
    const r = (over: Partial<ConditionalOrder> = {}) =>
        ({
            id: 1,
            broker: 'meritz',
            side: 'sell',
            condition: 'price_gte',
            triggerPrice: '53.5',
            triggerBasis: null,
            triggerPct: null,
            status: 'active',
            state: 'placed',
            startsAt: null,
            note: null,
            expiresAt: new Date(2027, 0, 23, 6, 0).toISOString(),
            ...over,
        }) as ConditionalOrder;

    it.each([
        [{}, '$53.50 지정가'],
        [{ condition: 'price_lte' }, '$53.50 이하가 되면 시장가'],
        [{ side: 'buy', condition: 'price_lte' }, '$53.50 지정가'],
        [{ side: 'buy' }, '$53.50 이상이 되면 시장가'],
        [
            { triggerPrice: null, triggerBasis: 'open', triggerPct: '3' },
            '시가보다 3% 높은 가격에 지정가',
        ],
        [
            {
                side: 'buy',
                condition: 'price_lte',
                triggerPrice: null,
                triggerBasis: 'prev_close',
                triggerPct: '-2.5',
            },
            '전일 종가보다 2.5% 낮은 가격에 지정가',
        ],
        [{ condition: 'at_close', triggerPrice: null }, '정규장 마감 직전에 시장가'],
        // 증권사가 오늘 지정가를 받지 않아 지켜보다 시장가로 낸 익절이 기다리고 있다.
        [{ atMarket: true }, '$53.50 이상이 되면 시장가'],
    ] as const)('무엇이 나가는가: %o → %s', (over, text) => {
        expect(describeReservation(r(over as Partial<ConditionalOrder>))).toBe(text);
    });

    it.each([
        [{}, '메리츠에 주문됨'],
        [{ state: 'checking' }, '메리츠에 주문됐는지 확인 중'],
        [{ state: 'scheduled', startsAt: opens }, '23:30에 메리츠로 주문'],
        [{ state: 'scheduled' }, '메리츠에 주문 대기'],
        [{ state: 'watching' }, '감시 중, 메리츠 앱에는 없음'],
        [{ state: 'watching', startsAt: opens }, '23:30부터 감시, 메리츠 앱에는 없음'],
        // 가상계좌에는 열어 볼 앱이 없다.
        [{ state: 'watching', broker: 'paper' }, '가상계좌, 감시 중'],
        // 옛 서버는 상태를 주지 않는다.
        [{ state: undefined }, '메리츠, 예약'],
    ] as const)('%o → %s', (over, text) => {
        expect(whereText(r(over as Partial<ConditionalOrder>), now)).toBe(text);
    });

    it('걸기 전에: 익절은 언제 주문되는지, 손절은 증권사 앱에 없다는 것', () => {
        const tp = { side: 'sell', condition: 'price_gte' } as const;
        const sl = { side: 'sell', condition: 'price_lte' } as const;
        const at = (quote: Parameters<typeof routeText>[2]) => routeText('meritz', tp, quote, now);
        for (const session of ['day', 'pre', 'regular', 'after'] as const) {
            expect(at({ marketOpen: session === 'regular', session })).toBe('지금 메리츠로 주문');
        }
        // 모두 닫혀 있으면 정규장이 아니라 다음에 열리는 데이장이고, 서버는 1분 뒤에 낸다.
        const closed = { marketOpen: false, session: 'closed', tradesAt: opens } as const;
        expect(at({ ...closed, opensAt: '2030-01-01T00:00:00Z' })).toBe('23:31에 메리츠로 주문');
        expect(at(undefined)).toBe('장이 열리면 메리츠로 주문');
        // 시가나 전일 종가에서 센 것은 그 값이 정해지는 정규장부터다.
        const pct = { ...tp, triggerBasis: 'open' } as const;
        const pre = { marketOpen: false, session: 'pre', opensAt: opens } as const;
        expect(routeText('meritz', pct, pre, now)).toBe('23:35에 메리츠로 주문');
        expect(routeText('meritz', pct, { marketOpen: true }, now)).toBe('1분 안에 메리츠로 주문');
        const watched = '정규장에서 앱이 감시';
        expect(routeText('meritz', sl, { marketOpen: true }, now)).toBe(
            `${watched}(메리츠 앱에는 없음)`,
        );
        // 가상계좌에는 열어 볼 앱이 없다.
        expect(routeText('paper', sl, { marketOpen: true }, now)).toBe(watched);
    });

    it.each([
        [{}, '메리츠에 주문됐습니다.'],
        [{ status: 'triggered', state: null }, '메리츠에서 바로 체결됐습니다.'],
        [{ state: 'checking' }, '메리츠에 주문됐는지 확인하고 있습니다. 대기 목록을 확인하세요.'],
        [{ state: 'scheduled', startsAt: opens }, '23:30에 메리츠에 주문됩니다.'],
        [{ state: 'scheduled' }, '곧 메리츠에 주문됩니다.'],
        [
            { state: 'scheduled', note: '팔 수 있는 INTC 주식이 없습니다.' },
            '아직 메리츠에 주문되지 않았습니다: 팔 수 있는 INTC 주식이 없습니다.',
        ],
        [
            // 이 장에서 받지 않았으면 다음 장에 다시 낸다.
            { state: 'scheduled', startsAt: opens, note: '지금은 받지 않습니다' },
            '아직 메리츠에 주문되지 않았습니다: 지금은 받지 않습니다. 23:30에 다시 냅니다.',
        ],
        [{ condition: 'price_lte', state: 'watching' }, '이 앱이 지켜봅니다.'],
        [
            { condition: 'price_lte', state: 'watching', startsAt: opens },
            '23:30부터 이 앱이 지켜봅니다.',
        ],
        [
            { state: 'watching', note: '증권사가 지정가를 받지 않았습니다: 3001: 주문가격 오류' },
            // 지정가로 건 것이다. 이제는 시장가로 나간다고 말한다.
            '증권사가 지정가를 받지 않았습니다: 3001: 주문가격 오류. 이 앱이 지켜보다 시장가로 주문합니다.',
        ],
        [{ state: undefined }, ''],
    ] as const)('건 뒤에: %o → %s', (over, text) => {
        expect(reservedText(r(over as Partial<ConditionalOrder>), r().quantity, now)).toBe(text);
    });

    it('worst: 묶인 주식이 있어 일부만 걸렸으면 전부 걸렸다고 하지 않는다. 그사이 체결된 것은 모자란 것이 아니다', () => {
        const at = (over: Partial<ConditionalOrder>) => reservedText(r(over), 800, now);
        expect(at({ quantity: 300 })).toBe(
            '300주만 메리츠에 주문됐습니다. 나머지는 묶인 주식이 풀리면 주문됩니다.',
        );
        expect(at({ quantity: 300, filledQuantity: 500 })).toBe('메리츠에 주문됐습니다.');
        expect(at({ quantity: 800 })).toBe('메리츠에 주문됐습니다.');
    });

    it('마지막 날의 지정가는 증권사가 끝을 정한다. 정규장이 끝나도 애프터장까지 남는다', () => {
        const today = { expiresAt: new Date(2026, 11, 24, 6, 0).toISOString() };
        expect(untilText(r(), now)).toBe('1. 23. 06:00까지');
        expect(untilText(r(today), now)).toBe('당일 유효');
        expect(untilText(r({ ...today, condition: 'price_lte' }), now)).toBe('12. 24. 06:00까지');
    });

    it('예약이 걸어 둔 주문은 예약 한 줄이 대신한다. 직접 낸 것, 끝난 것, 예약이 이미 끝난 것은 그대로다', () => {
        const o = (id: number, over: Partial<ManualOrder>) =>
            ({ id, resolvedAt: null, ...over }) as ManualOrder;
        const orders = [
            o(1, { conditionId: 1 }),
            o(2, { conditionId: null }),
            o(3, { conditionId: 1, resolvedAt: opens }),
            o(4, { conditionId: 2 }),
            o(5, {}),
        ];
        const conditions = [r(), r({ id: 2, status: 'canceled' })];
        expect(withoutReserved(orders, conditions).map((x) => x.id)).toEqual([2, 3, 4, 5]);
    });
});

describe('증권사에 맡겨 둔 예약주문이 언제 나가는가', () => {
    const now = new Date(2026, 11, 24, 10, 0).getTime();
    const text = (over: Partial<BrokerReservation> = {}) =>
        brokerReservationText(
            { startsAt: null, at: 'open', from: '2026-12-28', to: '2026-12-28', ...over },
            now,
        );
    const at = (day: number) => new Date(2026, 11, day, 23, 30).toISOString();

    it.each([
        ['하루 안이면 시각만', { startsAt: at(24) }, '23:30에 주문'],
        ['그보다 멀면 날짜까지', { startsAt: at(28) }, '12. 28. 23:30에 주문'],
        ['시각을 모르면 날짜와 때', { at: 'close-10' as const }, '12. 28. 장 마감 10분 전에 주문'],
        [
            '여러 날에 걸친 것은 언제까지인지도',
            { startsAt: at(28), to: '2026-12-31' },
            '12. 28. 23:30에 주문, 12. 31.까지',
        ],
        ['날짜뿐이면 날짜만', { at: null }, '12. 28.에 주문'],
        ['worst: 아무것도 모르면 지어내지 않는다', { at: null, from: '', to: '' }, ''],
    ])('%s', (_name, over, expected) => {
        expect(text(over)).toBe(expected);
    });
});

describe('recentEvents: 자는 사이 어떻게 됐나', () => {
    const now = Date.parse('2026-12-22T18:00:00Z');
    const order = (over: Partial<ManualOrder>) =>
        ({
            id: 1,
            symbol: 'AAPL',
            side: 'sell',
            quantity: 20,
            status: 'filled',
            filledQuantity: 20,
            filledPrice: '177.6',
            createdAt: '2026-12-22T14:00:00Z',
            resolvedAt: '2026-12-22T15:00:00Z',
            ...over,
        }) as ManualOrder;
    const reserved = (over: Partial<ConditionalOrder> = {}) =>
        ({
            id: 9,
            symbol: 'TSLA',
            side: 'buy',
            quantity: 5,
            condition: 'price_lte',
            status: 'failed',
            manualOrderId: null,
            createdAt: '2026-12-01T15:00:00Z',
            resolvedAt: '2026-12-22T16:00:00Z',
            ...over,
        }) as ConditionalOrder;
    const say = (orders: ManualOrder[], conditions: ConditionalOrder[] = []) =>
        recentEvents(orders, conditions, now).map((e) => `${e.kind}: ${e.text}`);

    it('최신순으로 무엇이 얼마에 어떻게 됐는지. 예약이 낸 주문은 손절, 익절로 적는다', () => {
        expect(
            say(
                [
                    order({}),
                    order({ id: 2, side: 'buy', resolvedAt: '2026-12-22T17:00:00Z' }),
                    order({
                        id: 3,
                        status: 'partial',
                        filledQuantity: 4,
                        resolvedAt: '2026-12-22T14:30:00Z',
                    }),
                ],
                [
                    reserved({ manualOrderId: 1, side: 'sell', status: 'triggered' }),
                    reserved({ id: 10 }),
                    reserved({
                        id: 11,
                        side: 'sell',
                        status: 'expired',
                        resolvedAt: '2026-12-22T15:30:00Z',
                    }),
                ],
            ),
        ).toEqual([
            'filled: AAPL 20주 매수 $177.60',
            'failed: TSLA 5주 매수 예약 실패',
            'expired: TSLA 5주 손절 예약 기간 만료',
            'filled: AAPL 20주 손절 $177.60',
            'filled: AAPL 4주 매도 $177.60',
        ]);
    });

    it('증권사 앱에서 판 것도 체결이다. 판 수량은 주문 수량에 있다', () => {
        const sale = order({
            status: 'outside',
            filledQuantity: 0,
            quantity: 7,
            filledPrice: null,
        });
        expect(say([sale])).toEqual(['filled: AAPL 7주 매도 (증권사 앱)']);
        // 장부에 올린 때가 아니라 판 때다. 금요일에 판 것이 월요일의 일로 나오면 안 된다.
        expect(recentEvents([sale], [], now)[0]!.at).toBe(sale.createdAt);
        expect(say([{ ...sale, createdAt: '2026-12-19T00:00:00Z' }])).toEqual([]);
    });

    it('거절되거나 확인이 필요한 주문은 실패다. 거절된 예약은 그 주문에도 적혀 있어 한 번만 센다', () => {
        expect(
            say(
                [
                    order({ id: 7, status: 'rejected', filledQuantity: 0 }),
                    order({ id: 8, status: 'error', filledQuantity: 0, resolvedAt: null }),
                ],
                [reserved({ manualOrderId: 7, side: 'sell' })],
            ),
        ).toEqual(['failed: AAPL 20주 손절 거절', 'failed: AAPL 20주 매도 확인 필요']);
    });

    it('체결되지 않고 하루가 끝난 지정가와, 앱이 대신 취소한 주문도 적는다', () => {
        const none = { filledQuantity: 0, filledPrice: null };
        expect(
            say([
                order({ ...none, status: 'expired' }),
                order({ ...none, id: 2, status: 'canceled', rejectReason: 'canceled-for-bot' }),
            ]),
        ).toEqual([
            'expired: AAPL 20주 매도 만료',
            'expired: AAPL 20주 매도 취소 (봇의 주문을 내려고 취소했습니다)',
        ]);
    });

    it('예약이 날마다 건 지정가의 체결도 그 예약의 이름이다. 아직 걸려 있는 것은 적지 않는다', () => {
        const tp = { condition: 'price_gte', side: 'sell', status: 'active' } as const;
        expect(
            say(
                [
                    order({ status: 'partial', filledQuantity: 3, conditionId: 9 }),
                    order({
                        id: 2,
                        status: 'error',
                        filledQuantity: 0,
                        resolvedAt: null,
                        conditionId: 9,
                    }),
                ],
                [reserved(tp)],
            ),
        ).toEqual(['filled: AAPL 3주 익절 $177.60']);
    });

    it('하루가 지난 것, 내가 취소한 것, 아직 걸려 있는 것은 적지 않는다', () => {
        expect(
            say(
                [
                    order({ resolvedAt: '2026-12-21T15:00:00Z' }),
                    order({ status: 'canceled', filledQuantity: 0 }),
                    order({ status: 'pending', filledQuantity: 0, resolvedAt: null }),
                ],
                [
                    reserved({ resolvedAt: '2026-12-20T00:00:00Z' }),
                    reserved({ status: 'canceled' }),
                    reserved({ status: 'active' }),
                    reserved({ status: 'triggered', manualOrderId: 3 }),
                ],
            ),
        ).toEqual([]);
    });

    it('나갔는데 이어진 주문 기록이 없는 예약은 확인이 필요하다', () => {
        expect(say([], [reserved({ status: 'triggered', side: 'sell' })])).toEqual([
            'failed: TSLA 5주 손절 예약 확인 필요',
        ]);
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
            // 목표가가 저항과 같은 가격이면 한 줄이다: 이름은 AI 목표, 근거는 저항의 것.
            ['AI 목표', 3, '최대 매물대'],
        ]);
        expect(brief(below)).toEqual([
            ['AI 진입', 2.5, undefined],
            ['지지', 2.37, '매물대 하단'],
            ['지지', 2.32, '피보나치 61.8%'],
            ['AI 손절', 2.05, undefined],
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
            expect(brief(splitLevels(pair, 2).above)).toEqual([['AI 목표', 3, '전고점']]);
        }
    });

    it('깨진 지지는 저항, 넘어선 저항은 지지다. 지금 가격과 같은 것은 뺀다', () => {
        expect(brief(splitLevels(levels, 2.35).above)[0]).toEqual(['저항', 2.37, '매물대 하단']);
        expect(brief(splitLevels(levels, 2.95).below)[0]).toEqual(['지지', 2.9, '라운드 피겨']);
        const at = splitLevels(levels, 2.9);
        expect([...at.above, ...at.below].some((l) => l.price === 2.9)).toBe(false);
    });

    it('사려는 가격에서 팔 가격: 가까운 것부터 둘씩, 근거와 함께', () => {
        const hints = (buyAt: number | null) =>
            exitHints(levels, buyAt).map((h) => `${h.name} ${h.price}`);
        expect(hints(2.62)).toEqual([
            '익절 (저항) 2.9',
            '익절 (AI) 3',
            '손절 (지지) 2.37',
            '손절 (지지) 2.32',
        ]);
        // 저항을 뚫을 때 사면 그 저항이 1% 아래의 "손절"로 나온다. 너무 가까운 것은 뺀다.
        expect(hints(2.905)).toEqual(['익절 (AI) 3', '손절 (지지) 2.37', '손절 (지지) 2.32']);
        expect(hints(null)).toEqual([]);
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

describe('readBy: 가격을 어떻게 정했는지에 따라 읽는다', () => {
    it.each([
        // 현재가 바로 아래의 매도.
        ['typed', 'sell', 99.5, 100, 'limit'],
        ['picked', 'sell', 99.5, 100, 'stop'],
        ['now', 'sell', 99.5, 100, 'limit'],
        // 멀리 지나쳤으면 직접 적은 것도 손절이다. 지금 내겠다고 골랐으면 지금 낸다.
        ['typed', 'sell', 95, 100, 'stop'],
        ['now', 'sell', 95, 100, 'limit'],
        ['typed', 'buy', 105, 100, 'stop'],
        ['picked', 'buy', 100.5, 100, 'stop'],
        // 시세를 모르면 아직 읽지 않는다.
        ['typed', 'sell', 95, null, null],
        ['picked', 'sell', 95, null, null],
    ] as const)('%s %s $%d, 현재가 %s → %s', (source, side, at, now, expected) => {
        expect(readBy(source, side, at, now)).toBe(expected);
    });
});

describe('isMet: 걸자마자 나갈 조건', () => {
    it.each([
        ['price_lte', 99, 100, false],
        ['price_lte', 100, 100, true],
        ['price_gte', 101, 100, false],
        ['price_gte', 100, 100, true],
        ['price_gte', 1, null, false],
    ] as const)('%s $%d, 현재가 %s → %s', (condition, at, now, expected) => {
        expect(isMet(condition, at, now)).toBe(expected);
    });
});

describe('orderStart: 고른 가격으로 주문칸을 열 때', () => {
    it.each([
        ['buy', 90, 100, 'limit'],
        ['buy', 110, 100, 'stop'],
        ['sell', 110, 100, 'limit'],
        ['sell', 90, 100, 'stop'],
        // 차트에서 고른 가격은 거기까지 가면 하려는 것이다. 바로 아래여도 그렇다.
        ['sell', 99.8, 100, 'stop'],
        ['buy', 100, 100, 'limit'],
        ['sell', 100, 100, 'limit'],
        // 화면에 현재가와 같게 보이는 가격은 현재가다. 손절로 걸면 걸자마자 나간다.
        ['sell', 38.23, 38.2301, 'limit'],
        ['buy', 0.5123, 0.51228, 'limit'],
        // 현재가를 모르면 읽지 않는다. 시세가 오면 그때 읽는다.
        ['buy', 110, null, null],
    ] as const)('%s %d, 현재가 %s → %s', (side, price, now, reads) => {
        expect(orderStart(side, price, now)).toEqual({ price, reads });
    });
});

describe('손절, 익절칸', () => {
    const draft = (over = {}) => ({ ...EMPTY_EXIT, ...over });

    it('적은 그대로 읽는다. 빈칸은 걸지 않는 것이다', () => {
        expect(exitPrices(draft({ stop: '94.5' }))).toEqual({ stop: 94.5, target: null });
        expect(exitPrices(draft({ stop: ' ' }))).toEqual({ stop: null, target: null });
        expect(exitPrices(draft())).toEqual({ stop: null, target: null });
    });

    it('worst: 숫자가 아니거나 0 이하면 NaN이다', () => {
        for (const text of ['.', '0', '-1', 'x']) {
            expect(exitPrices(draft({ stop: text })).stop).toBeNaN();
        }
    });

    it('고른 가격은 그쪽에만 들어간다', () => {
        expect(withExitPrice(EMPTY_EXIT, 'stop', 2.37)).toEqual({ stop: '2.37', target: null });
        expect(withExitPrice(draft({ stop: '2.3', target: '3' }), 'target', 2.95)).toEqual({
            stop: '2.3',
            target: '2.95',
        });
    });

    describe('stepPercent: 기준에서 1%씩', () => {
        it.each([
            // 지금 가격, 기준, 방향, 다음 가격
            [100, 100, -1, 99],
            [100, 100, 1, 101],
            [95, 100, -1, 94],
            [95, 100, 1, 96],
            // 정수 %가 아니면 가까운 정수로 맞춘다: -16.1%에서 -17%와 -16%.
            [83.9, 100, -1, 83],
            [83.9, 100, 1, 84],
            // 기준 위에서도 같다.
            [110, 100, -1, 109],
        ] as const)('%s, 기준 %s, 방향 %s → %s', (from, basis, direction, next) => {
            expect(stepPercent(from, basis, direction)).toBe(next);
        });

        it('worst: 싼 종목은 센트로 반올림돼도 누를 때마다 움직이고, 되돌아온다', () => {
            for (const basis of [1.37, 3.33, 7.77, 0.5123, 42.17, 923.4]) {
                let price = basis;
                for (let i = 1; i <= 30; i++) {
                    const next = stepPercent(price, basis, -1);
                    expect(next).toBeLessThan(price);
                    expect(next).toBeCloseTo(basis * (1 - i / 100), basis < 1 ? 4 : 2);
                    price = next;
                }
                for (let i = 29; i >= 0; i--) price = stepPercent(price, basis, 1);
                expect(price).toBeCloseTo(basis, basis < 1 ? 4 : 2);
            }
        });

        it('1달러 미만은 소수 넷째 자리까지, 그 위는 센트까지다', () => {
            expect(stepPercent(0.5123, 0.5123, -1)).toBe(0.5072);
            expect(stepPercent(1.0123, 1.0123, -1)).toBe(1);
            expect(stepPercent(1.37, 1.37, 1)).toBe(1.38);
        });

        it('worst: 0 이하로 내려가지 않는다', () => {
            expect(stepPercent(1, 100, -1)).toBeGreaterThan(0);
        });
    });

    it('고른 기준은 쪽마다 남는다. 고른 적이 없으면 현재가다. 저장소를 못 써도 지금 화면에서는 고른 대로다', () => {
        vi.stubGlobal('localStorage', memoryStorage());
        expect(readExitBasis('stop')).toBe('now');
        rememberExitBasis('stop', 'avg');
        expect([readExitBasis('stop'), readExitBasis('target')]).toEqual(['avg', 'now']);
        const denied = () => {
            throw new Error('denied');
        };
        vi.stubGlobal('localStorage', { getItem: denied, setItem: denied });
        expect(readExitBasis('target')).toBe('now');
        rememberExitBasis('target', 'avg');
        expect(readExitBasis('target')).toBe('avg');
        // 저장 공간이 차면 읽히기는 하는데 옛것이다.
        vi.stubGlobal('localStorage', { getItem: () => 'now', setItem: denied });
        expect(readExitBasis('target')).toBe('avg');
        // 저장할 수 있게 되면 저장한 것이 먼저다.
        vi.stubGlobal('localStorage', memoryStorage());
        rememberExitBasis('target', 'now');
        expect(readExitBasis('target')).toBe('now');
        vi.unstubAllGlobals();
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
