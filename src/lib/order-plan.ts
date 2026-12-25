import { brokerLabel, type Quote } from '@/lib/api';
import {
    AFTER_OPEN_MS,
    BASIS_AFTER_OPEN_MS,
    clockText,
    isPast,
    NEAR,
    priceRole,
    restsAtBroker,
    sessionOf,
    shortDateTime,
    sideLabel,
    usd,
    type PriceReading,
    type Reservation,
    type Side,
    type When,
} from '@/lib/trade';

/** 서버가 장 마감 예약을 내는 때(`api/cron/conditions.ts`). 이때부터는 새로 받지도 않는다. */
const BEFORE_CLOSE_MS = 5 * 60_000;
const NO_QUOTE = '시세를 읽지 못해 걸 수 없습니다';

/** 시장가나 지정가로 적은 것을 어떻게 낼지. */
export interface OrderPlan {
    /** 무엇을 하는가("익절", "지금", "23:31에")와 그다음 말. 말할 것이 없으면 빈 글자다. */
    name: string;
    text: string;
    /** 같은 가격을 다르게 읽는 길. 현재가를 지나친 가격에만 있다. */
    flip: { to: PriceReading; text: string } | null;
    /** 예약으로 건다. null이면 지금 내는 주문이다. */
    reservation: Reservation | null;
    validDays?: number;
    /** 걸어 두는 것이 아니라 지금 바로 사고판다. 30일로 걸어도(예약이어도) 그렇다. */
    isNow: boolean;
    problem: string | null;
    /** 내는 버튼의 글자. */
    action: string;
}

const does = (side: Side) => (side === 'sell' ? '팝니다' : '삽니다');
/** 장이 열리고 조금 뒤. 언제 여는지 모르면 말로 적는다. */
const after = (
    opening: string | null | undefined,
    now: number,
    { wait = AFTER_OPEN_MS, particle = '에' } = {},
) => (opening ? `${clockText(Date.parse(opening) + wait, now)}${particle}` : '장이 열리면');

/**
 * 적은 것을 보고 어떻게 낼지 정한다. 주문의 종류를 고르게 하지 않는다: 팔 때 현재가보다 높은 가격은 익절이라 증권사에 걸어 두고, 낮은 가격은
 * 손절이라 앱이 지켜본다. 장이 모두 닫혀 있으면 지정가는 다음에 열리는 장(데이장)에, 시장가는 정규장에 나간다.
 *
 * `reads`는 가격을 적은 그때 정한 것이다(`readPrice`). 시세가 움직였다고 바꾸지 않는다: 손절로 적은 가격을 시세가 지나쳤다고 익절로 걸면
 * 팔아야 할 때 팔리지 않는다. 고른 기간도 그렇다. 시세가 적은 가격에 닿았다고 30일로 건 것을 당일 주문으로 내면, 확인한 것과 다른 주문이다.
 */
export function planOrder({
    broker,
    side,
    kind,
    at,
    reads,
    days,
    quote,
    price,
    now = Date.now(),
}: {
    broker: string;
    side: Side;
    kind: 'market' | 'limit';
    /** 적은 가격. 아직이면 0. */
    at: number;
    reads: PriceReading;
    /** 고른 유효 기간. */
    days: number;
    quote: Quote | undefined;
    /** 지금 거래되는 가격. */
    price: number | null;
    now?: number;
}): OrderPlan {
    const label = sideLabel(side);
    const sells = side === 'sell';
    const plan = (over: Partial<OrderPlan>): OrderPlan => ({
        name: '',
        text: '',
        flip: null,
        reservation: null,
        isNow: false,
        problem: null,
        action: label,
        ...over,
    });
    const isClosed = quote != null && sessionOf(quote) === 'closed';

    if (kind === 'market') {
        if (!quote || price == null) {
            return plan({ problem: '시세를 읽지 못했습니다. 지정가로는 주문할 수 있습니다' });
        }
        if (quote.marketOpen) {
            return plan({ name: '지금', text: `시장가로 ${does(side)}`, isNow: true });
        }
        return plan({
            name: after(quote.opensAt, now),
            text: `시장가로 ${does(side)}`,
            reservation: { condition: 'at_open' },
            // 시세는 몇 초에 한 번 온다. 그사이 장이 열렸으면 "장 시작"은 하루 뒤다.
            problem:
                quote.opensAt && now >= Date.parse(quote.opensAt)
                    ? '장이 열렸습니다. 시세를 다시 읽고 있습니다'
                    : null,
            action: `${label} 예약`,
        });
    }

    if (!(at > 0)) return plan({ problem: '가격을 입력하세요' });
    if (reads === 'stop') {
        const name = sells ? '손절' : '돌파 매수';
        const isPassed = price != null && !isPast(side, at, price);
        return plan({
            name,
            text: `${usd(at)}까지 ${sells ? '내리면' : '오르면'} 시장가로 ${does(side)}`,
            flip: {
                to: 'limit',
                text: `${isPassed || isClosed ? '' : '지금 '}지정가로 ${sells ? '팔기' : '사기'}`,
            },
            reservation: { condition: sells ? 'price_lte' : 'price_gte', triggerPrice: at },
            validDays: days,
            problem:
                price == null
                    ? NO_QUOTE
                    : isPassed
                      ? `${name}${sells ? '은 현재가보다 낮아야' : '는 현재가보다 높아야'} 합니다`
                      : null,
            action: `${name} 걸기`,
        });
    }

    // 하루짜리는 증권사의 당일 주문이다. 모두 닫혀 있으면 증권사가 받지 않아 앱이 맡아 두었다가 다음에 열리는 장에 낸다.
    const isReserved = isClosed || days > 1;
    const opens = after(quote?.tradesAt, now);
    const waits = price != null && (sells ? at >= price * (1 + NEAR) : at <= price * (1 - NEAR));
    return plan({
        name: waits ? (sells ? '익절' : '저가 매수') : isClosed ? opens : '지금',
        text: waits
            ? `${isClosed ? `${opens} ` : ''}${brokerLabel(broker)}에 지정가로 걸립니다`
            : // 시세를 모르면 손절인지 알 수 없다. 적은 가격이 그대로 나간다.
              `${price == null ? '시세를 모른 채 ' : ''}지정가로 ${does(side)}`,
        flip:
            price != null && isPast(side, at, price)
                ? { to: 'stop', text: `${usd(at)}까지 ${sells ? '내리면 팔기' : '오르면 사기'}` }
                : null,
        isNow: !waits && !isClosed,
        ...(isReserved && {
            reservation: { condition: sells ? 'price_gte' : 'price_lte', triggerPrice: at },
            validDays: days,
            action:
                isClosed && !waits ? `${label} 예약` : `${waits && sells ? '익절' : label} 걸기`,
        }),
    });
}

/** 가격 하나로 정할 수 없는 것: 나눠 걸기, 종가나 시가에서 몇 %, 장 시작, 장 마감. */
export type Special = 'split' | When;
/** 장 마감에 낼 수 있는가. 마감 5분 전부터는 서버가 받지 않는다. */
export const isClosing = (quote: Quote | undefined, now: number = Date.now()): boolean =>
    quote?.marketOpen === true &&
    quote.closesAt != null &&
    now >= Date.parse(quote.closesAt) - BEFORE_CLOSE_MS;

/**
 * 그 예약이 하는 일을 `planOrder`와 같은 모양으로 적는다. `condition`이 null이면 방향을 아직 모른다(회차의 가격이 빠졌거나 현재가 양쪽에
 * 걸쳤다).
 */
export function planSpecial({
    broker,
    side,
    special,
    condition,
    days,
    quote,
    now = Date.now(),
}: {
    broker: string;
    side: Side;
    special: Special;
    condition: Reservation['condition'] | null;
    days: number;
    quote: Quote | undefined;
    now?: number;
}): Pick<OrderPlan, 'name' | 'text' | 'action' | 'problem'> {
    const label = sideLabel(side);
    const atMarket = `시장가로 ${does(side)}`;
    const toBroker = `${brokerLabel(broker)}에 지정가로 걸립니다`;
    const timed = { text: atMarket, action: `${label} 예약`, problem: null };
    if (special === 'at_open') {
        // 정규장에서 고르는 다음 장이다. 하루가 안 남았어도 날짜를 적는다: 23:40에 "23:31에"는 지난 시각으로 읽힌다.
        const at = quote?.opensAt && Date.parse(quote.opensAt) + AFTER_OPEN_MS;
        return { ...timed, name: at ? `${shortDateTime(at)}에` : '다음 장이 열리면' };
    }
    if (special === 'at_close') {
        const at = quote?.closesAt && Date.parse(quote.closesAt) - BEFORE_CLOSE_MS;
        return {
            ...timed,
            // 정규장이 아니면 다음 장의 마감이다. 날짜가 없으면 방금 지난 마감과 같은 글자다.
            name: at
                ? `${quote.marketOpen ? clockText(at, now) : shortDateTime(at)}에`
                : '마감 5분 전에',
            problem: isClosing(quote, now) ? '마감이 5분도 남지 않았습니다' : null,
        };
    }
    if (condition == null) {
        return { name: '', text: '회차마다 따로 걸립니다', action: `${label} 예약`, problem: null };
    }

    const rests = restsAtBroker({ side, condition });
    const role = priceRole({ side, condition });
    const action = `${rests && side === 'buy' ? label : role} 걸기`;
    const isOpen = quote?.marketOpen === true;
    if (special === 'split') {
        const isClosed = quote != null && sessionOf(quote) === 'closed';
        return {
            // 가격칸의 이름은 "첫 가격"이다. 무엇을 거는지는 여기서 말한다.
            name: role,
            text: rests
                ? `${isClosed ? after(quote.tradesAt, now) : '회차마다'} ${toBroker}`
                : `회차마다 그 가격까지 ${side === 'sell' ? '내리면' : '오르면'} ${atMarket}`,
            action,
            problem: null,
        };
    }

    const wait = BASIS_AFTER_OPEN_MS;
    const basis = special === 'open' ? '시가' : '종가';
    const daily = `날마다 새 ${basis}로`;
    const starts = (particle: string) => `${after(quote?.opensAt, now, { wait, particle })} `;
    return {
        // 하는 일(익절, 손절)은 가격칸의 이름이다.
        name: '',
        text: rests
            ? days > 1
                ? `${isOpen ? '' : starts('부터')}${daily} 걸립니다`
                : // 열린 직후에는 기준이 정해질 때까지 몇 분 기다린다.
                  `${!isOpen ? starts('에') : quote.open == null ? '몇 분 안에 ' : '1분 안에 '}${toBroker}`
            : `${days > 1 ? daily : '정규장에서'} 지켜보다 ${atMarket}`,
        action,
        problem: null,
    };
}
