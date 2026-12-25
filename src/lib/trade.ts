import {
    ApiError,
    brokerLabel,
    type AccountHolding,
    type BrokerReservation,
    type ChartData,
    type ConditionalOrder,
    type ManualOrder,
    type OrderCondition,
    type OutsideOrder,
    type Position,
    type Quote,
    type TriggerBasis,
} from '@/lib/api';

/** 매매 화면이 같이 쓰는 글자와 계산. */

export type Side = 'buy' | 'sell';
/** 지금 열려 있는 장의 이름. */
export const SESSION_NAMES = {
    day: '데이장',
    pre: '프리장',
    regular: '정규장',
    after: '애프터장',
    closed: '장 마감',
} as const;

export const sessionOf = (quote: Pick<Quote, 'session' | 'marketOpen'> | undefined) =>
    quote?.session ?? (quote?.marketOpen ? 'regular' : 'closed');

export const sideLabel = (side: string) => (side === 'buy' ? '매수' : '매도');

/** 1달러 미만은 호가가 소수 넷째 자리까지다. */
export const usd = (n: number) =>
    n.toLocaleString('en-US', {
        style: 'currency',
        currency: 'USD',
        maximumFractionDigits: n !== 0 && Math.abs(n) < 1 ? 4 : 2,
    });
export const signed = (n: number, digits = 2) => `${n > 0 ? '+' : ''}${n.toFixed(digits)}`;
export const signedUsd = (n: number) => `${n > 0 ? '+' : ''}${usd(n)}`;
export const tone = (n: number | null | undefined) =>
    n == null || n === 0 ? 'text-neutral-300' : n > 0 ? 'text-green-400' : 'text-red-400';
export const sideTone = (side: string) => (side === 'buy' ? 'text-green-400' : 'text-red-400');

/**
 * 서버의 답을 받지 못했다: 연결이 끊겼거나(`fetch`가 TypeError를 던진다) 앞단이 자기 오류 화면을 돌려줬다. 요청이 처리됐는지는
 * 모른다.
 */
export const isNoAnswer = (err: unknown) =>
    err instanceof TypeError ||
    (err instanceof ApiError && err.status >= 500 && !err.body.trimStart().startsWith('{'));
/** 주문이 나갔는지 모른다: 답을 못 받았거나, 서버도 증권사의 답을 받지 못했다(주문이 실린 5xx). 다시 내면 두 번 나갈 수 있다. */
export const isUnknown = (err: unknown) =>
    isNoAnswer(err) ||
    (err instanceof ApiError && err.status >= 500 && /"order":\s*\{/.test(err.body));
/**
 * 주문을 내는 버튼의 실패. 결말을 모르면 "하지 못했다"고 단정하지 않는다: 답을 못 받았거나, 서버가 결말을 따로 말한 것(5xx)이면
 * 그 말만 적는다.
 */
export const failureText = (err: unknown, failed: string): string =>
    isNoAnswer(err)
        ? '답을 받지 못했습니다. 주문이 나갔을 수 있으니 증권사 앱에서 확인하세요.'
        : err instanceof ApiError && err.status >= 500
          ? errorText(err)
          : `${failed}: ${errorText(err)}`;
export const errorText = (err: unknown): string =>
    isNoAnswer(err)
        ? '연결이 끊겨 답을 받지 못했습니다'
        : reasonText(
              err instanceof ApiError
                  ? err.displayMessage
                  : err instanceof Error
                    ? err.message
                    : String(err),
          )!;

/** 숫자와 소수점 하나만 남긴다. 입력칸의 글자는 그대로 둔다(지우는 도중에 되돌리지 않는다). */
export const decimalInput = (text: string) =>
    text
        .replace(/[^\d.]/g, '')
        .replace(/(\..*)\./g, '$1')
        .slice(0, 10);
export const integerInput = (text: string) =>
    text.replace(/\D/g, '').replace(/^0+/, '').slice(0, 6);

/** 입력칸에 채울 가격. */
export const priceText = (price: number) => price.toFixed(price >= 1 ? 2 : 4);

const PRICE_STEPS = [0.0001, 0.001, 0.01, 0.05, 0.1, 0.5, 1, 5];
/** 가격 한 칸: 가격의 약 0.05%를 보기 좋은 수로 올린다($20 → 0.01, $135 → 0.1, $600 → 0.5). */
export const priceStep = (price: number) =>
    PRICE_STEPS.find((step) => step >= price * 0.0005 - 1e-9) ?? 10;

/** 호가를 받을 수 없을 때 대신 보여줄 가격표. 지금 가격 위아래로 한 칸씩, 가까운 것부터. */
export function priceLadder(price: number, levels: number): { asks: number[]; bids: number[] } {
    const step = priceStep(price);
    const at = (n: number) => Number((n * step).toFixed(4));
    const above = Math.floor(price / step + 1e-9) + 1;
    const below = Math.ceil(price / step - 1e-9) - 1;
    return {
        asks: Array.from({ length: levels }, (_, i) => at(above + i)),
        bids: Array.from({ length: levels }, (_, i) => at(below - i)).filter((p) => p > 0),
    };
}

/** 예약의 조건을 한 문장으로. 주문칸과 목록이 같은 문장을 쓴다. */
export function describeCondition(
    o: Pick<ConditionalOrder, 'condition' | 'triggerPrice' | 'triggerBasis' | 'triggerPct'>,
): string {
    if (o.condition === 'at_open') return '정규장이 열리면';
    if (o.condition === 'at_close') return '정규장 마감 직전에';
    if (o.triggerBasis) {
        const pct = Number(o.triggerPct);
        return `${o.triggerBasis === 'open' ? '시가' : '전일 종가'}보다 ${Math.abs(pct)}% ${
            pct > 0 ? '오르면' : '내리면'
        }`;
    }
    const price = o.triggerPrice != null ? usd(Number(o.triggerPrice)) : '-';
    return `${price} ${o.condition === 'price_gte' ? '이상이' : '이하가'} 되면`;
}

type Reserved = Pick<ConditionalOrder, 'side' | 'condition'>;
/**
 * 증권사에 지정가로 걸어 둘 수 있는 예약인가: 지금보다 비싸게 파는 것(익절)과 싸게 사는 것. 나머지는 증권사에 그런 주문이 없어 서버가
 * 지켜보다 시장가로 낸다(서버의 `restsAtBroker`와 같다).
 */
export const restsAtBroker = ({ side, condition }: Reserved) =>
    condition === (side === 'sell' ? 'price_gte' : 'price_lte');

/**
 * 지정가로 나가는가. 걸 수 있는 예약이어도 증권사가 오늘 받지 않았으면(`watching`) 서버가 지켜보다 시장가로 낸다(`atMarket`).
 */
export const goesAsLimit = (o: Reserved & Pick<ConditionalOrder, 'state' | 'atMarket'>) =>
    restsAtBroker(o) && o.state !== 'watching' && !o.atMarket;

/** 그때 무엇이 나가는지까지: "$53.50 지정가", "$50.00 이하가 되면 시장가". */
export function describeReservation(
    o: Reserved &
        Pick<
            ConditionalOrder,
            'triggerPrice' | 'triggerBasis' | 'triggerPct' | 'state' | 'atMarket'
        >,
): string {
    if (!goesAsLimit(o)) return `${describeCondition(o)} 시장가`;
    const pct = Number(o.triggerPct);
    const at = o.triggerBasis
        ? `${o.triggerBasis === 'open' ? '시가' : '전일 종가'}보다 ${Math.abs(pct)}% ${pct > 0 ? '높은' : '낮은'} 가격에`
        : usd(Number(o.triggerPrice));
    return `${at} 지정가`;
}

/**
 * 예약이 지금 어디에 있는가. 증권사 앱을 열었을 때 보이는지가 여기서 갈린다: 걸어 뒀다고 믿은 것이 거기 없으면 안 걸린 줄 안다.
 */
export function whereText(
    o: Pick<ConditionalOrder, 'broker' | 'state' | 'startsAt'>,
    now: number = Date.now(),
): string {
    const broker = brokerLabel(o.broker);
    const at = o.startsAt && clockText(o.startsAt, now);
    const watch = at ? `${at}부터 감시` : '감시 중';
    switch (o.state) {
        case 'placed':
            return `${broker}에 주문됨`;
        case 'checking':
            return `${broker}에 주문됐는지 확인 중`;
        case 'scheduled':
            return at ? `${at}에 ${broker}로 주문` : `${broker}에 주문 대기`;
        case 'watching':
            // 가상계좌에는 열어 볼 앱이 없다.
            return o.broker === 'paper' ? `${broker}, ${watch}` : `${watch}, ${broker} 앱에는 없음`;
        default:
            return `${broker}, 예약`;
    }
}

/** 서버가 장 시작 예약과 지정가를 증권사에 내는 때: 장이 열리고 1분 뒤(`REST_AFTER_MS`, `api/cron/conditions.ts`). */
export const AFTER_OPEN_MS = 60_000;
/** 시가 · 전일 종가 대비 %는 그날의 기준을 믿을 수 있을 때부터다(`OPEN_SETTLE_MINUTES`). */
export const BASIS_AFTER_OPEN_MS = 5 * 60_000;

/**
 * 지금 걸면 어디에 어떻게 있게 되는가. 걸기 전에 적는다: 익절은 증권사에 주문되고, 손절은 이 앱에만 있다. 증권사 앱에 없는 손절을 있는 줄 알면 안
 * 된다. 건 뒤에는 목록이 같은 말로 적는다(`whereText`).
 */
export function routeText(
    broker: string,
    o: Reserved & { triggerBasis?: TriggerBasis | null },
    quote: Pick<Quote, 'session' | 'marketOpen' | 'tradesAt' | 'opensAt'> | undefined,
    now: number = Date.now(),
): string {
    const name = brokerLabel(broker);
    if (!restsAtBroker(o)) {
        // 가상계좌에는 열어 볼 앱이 없다.
        return `정규장에서 앱이 감시${broker === 'paper' ? '' : `(${name} 앱에는 없음)`}`;
    }
    // 지정가는 열려 있는 장이면 어디서나 걸린다. 시가나 전일 종가에서 센 것은 그 값이 정해지는 정규장부터다.
    const isOpen = o.triggerBasis ? quote?.marketOpen : quote && sessionOf(quote) !== 'closed';
    if (isOpen) return `${o.triggerBasis ? '1분 안에' : '지금'} ${name}로 주문`;
    const opening = o.triggerBasis ? quote?.opensAt : quote?.tradesAt;
    const wait = o.triggerBasis ? BASIS_AFTER_OPEN_MS : AFTER_OPEN_MS;
    const at = opening ? `${clockText(Date.parse(opening) + wait, now)}에` : '장이 열리면';
    return `${at} ${name}로 주문`;
}
/** 지금 30일로 걸면 언제까지인가. */
export const monthText = (quote: Pick<Quote, 'monthUntil'> | undefined) =>
    quote?.monthUntil ? `${shortDateTime(quote.monthUntil)}까지` : '30일 동안';

/** 건 결과를 서버가 말한 대로: 증권사에 주문됐는지, 언제 되는지, 왜 아직인지. `asked`는 걸려던 수량이다. */
export function reservedText(o: ConditionalOrder, asked: number, now: number = Date.now()): string {
    const name = brokerLabel(o.broker);
    const at = o.startsAt && clockText(o.startsAt, now);
    const why = reasonText(o.note)?.replace(/\.$/, '');
    if (o.status === 'triggered') return `${name}에서 바로 체결됐습니다.`;
    switch (o.state) {
        case 'placed':
            // 다른 주문에 묶인 주식이 있으면 팔 수 있는 만큼만 걸린다.
            return o.quantity + (o.filledQuantity ?? 0) < asked
                ? `${o.quantity}주만 ${name}에 주문됐습니다. 나머지는 묶인 주식이 풀리면 주문됩니다.`
                : `${name}에 주문됐습니다.`;
        case 'checking':
            return `${name}에 주문됐는지 확인하고 있습니다. 대기 목록을 확인하세요.`;
        case 'scheduled':
            return why
                ? `아직 ${name}에 주문되지 않았습니다: ${why}.${at ? ` ${at}에 다시 냅니다.` : ''}`
                : `${at ? `${at}에` : '곧'} ${name}에 주문됩니다.`;
        case 'watching':
            // 지정가로 건 것을 증권사가 받지 않았으면, 이제는 시장가로 나간다.
            return `${why ? `${why}. ` : ''}${at ? `${at}부터 ` : ''}이 앱이 ${restsAtBroker(o) ? '지켜보다 시장가로 주문합니다' : '지켜봅니다'}.`;
        default:
            return '';
    }
}

/** 나눠 건 것의 결과. 회차마다 다를 수 있다: 둘은 걸리고 하나는 현금이 모자라 못 걸릴 수 있다. */
export function reservedTexts(
    orders: ConditionalOrder[],
    asked: readonly number[],
    now: number = Date.now(),
): string {
    const counts = new Map<string, number>();
    for (const [i, o] of orders.entries()) {
        const text = reservedText(o, asked[i]!, now);
        counts.set(text, (counts.get(text) ?? 0) + 1);
    }
    return counts.size > 1
        ? [...counts].map(([text, n]) => `${n}건: ${text}`).join(' ')
        : [...counts.keys()].join('');
}

/** 고치는 사이 예약이 끝났으면 어떻게 끝났는지. 그대로 살아 있으면 null이다. */
export const endedText = (o: Pick<ConditionalOrder, 'status'>): string | null =>
    o.status === 'triggered'
        ? '바로 체결됐습니다.'
        : o.status === 'canceled'
          ? '그사이 바꾸려던 만큼 체결돼 나머지를 취소했습니다.'
          : null;

/** 예약이 언제까지인가. 마지막 날의 지정가는 증권사가 끝을 정한다(메리츠는 정규장이 끝나도 애프터장까지 남는다). */
export const untilText = (
    o: Reserved & Pick<ConditionalOrder, 'expiresAt' | 'state'>,
    now: number = Date.now(),
) =>
    goesAsLimit(o) && Date.parse(o.expiresAt) - now < DAY_MS
        ? '당일 유효'
        : `${shortDateTime(o.expiresAt)}까지`;

/** 예약을 이름으로. 매도 예약은 가격이 내려가면 손절, 올라가면 익절이다. */
const exitName = (o: Pick<ConditionalOrder, 'condition'>) =>
    o.condition === 'price_lte' ? '손절' : o.condition === 'price_gte' ? '익절' : '매도';
/** 무엇을 하는 예약인가: 매수, 손절, 익절, 매도. */
export const reservedAction = (o: Pick<ConditionalOrder, 'side' | 'condition'>) =>
    o.side === 'buy' ? '매수' : exitName(o);
/** 그 가격에서 하려는 일. 가격칸의 이름이 된다. */
export const priceRole = (o: Pick<ConditionalOrder, 'side' | 'condition'>) =>
    o.side === 'sell' ? exitName(o) : restsAtBroker(o) ? '저가 매수' : '돌파 매수';
const ROLE_TONES: Record<string, string> = {
    손절: 'text-red-400',
    익절: 'text-green-400',
    '저가 매수': 'text-green-400',
    '돌파 매수': 'text-green-400',
};
/** 그 일의 색. 가격이 하는 일의 이름이 아니면 없다. */
export const roleTone = (name: string): string | undefined => ROLE_TONES[name];
export const reservationName = (o: Pick<ConditionalOrder, 'side' | 'condition'>) =>
    `${reservedAction(o)} 예약`;

/** 매도 예약이 묶고 있는 수량. 손절과 익절 한 쌍은 하나만 나가므로 한 번만 센다. */
export function reservedShares(reserved: ConditionalOrder[]): number {
    const byPair = new Map<string, number>();
    for (const c of reserved) {
        if (c.side !== 'sell') continue;
        const pair = c.groupId ?? `alone-${c.id}`;
        byPair.set(pair, Math.max(byPair.get(pair) ?? 0, c.quantity));
    }
    return [...byPair.values()].reduce((sum, quantity) => sum + quantity, 0);
}

/** 예약 가운데 이 종목의 매도 예약만. 낮은 가격(손절)부터, 가격이 없는 것은 뒤에. */
export const exitsOf = (reserved: ConditionalOrder[], symbol: string): ConditionalOrder[] => {
    const at = (o: ConditionalOrder) =>
        o.triggerPrice == null ? Infinity : Number(o.triggerPrice);
    return reserved
        .filter((o) => o.side === 'sell' && o.symbol === symbol)
        .sort((a, b) => (at(a) === at(b) ? 0 : at(a) - at(b)));
};

const MAX_EXITS_SHOWN = 3;
const DAY_MS = 86_400_000;
/** 이보다 일찍 끝나는 예약은 언제까지인지 적는다. 오늘 밤 사라질 손절이 30일짜리와 똑같이 보이면 안 된다. */
const ENDS_SOON_MS = 7 * DAY_MS;
/** 걸어 둔 가격 예약이 나가는 가격: "$2.37", "시가 -3.0%". */
const triggerText = (o: ConditionalOrder) =>
    o.triggerBasis
        ? `${o.triggerBasis === 'open' ? '시가' : '전일 종가'} ${signed(Number(o.triggerPct), 1)}%`
        : usd(Number(o.triggerPrice));
/**
 * 종목과 손절 / 익절을 이미 아는 자리의 짧은 모양: "$97.40", "$80.00 시장가". 가격이 아닌 예약은 줄이지 않는다. 시장가로 나가는 것은
 * 여기서도 그렇게 적는다: 증권사가 받지 않아 앱이 지켜보는 익절을 지정가로 걸려 있는 줄 알면 안 된다.
 */
export const briefReservation = (o: ConditionalOrder) =>
    o.triggerPrice == null && o.triggerBasis == null
        ? describeReservation(o)
        : `${triggerText(o)}${goesAsLimit(o) ? '' : ' 시장가'}`;
/** 걸어 둔 매도 예약 하나: "손절 $2.37". */
function describeExit(o: ConditionalOrder): string {
    if (o.condition === 'at_open') return '정규장 시작에 매도';
    if (o.condition === 'at_close') return '정규장 마감에 매도';
    return `${exitName(o)} ${triggerText(o)}`;
}
/**
 * 걸어 둔 매도 예약을 한 줄로: "손절 $2.37, 익절 $2.90". 내 주식(`held`)과 수량이 다르면 몇 주인지, 곧 끝나면 언제까지인지도
 * 적는다. 익절만 있으면 손절이 없다고 적는다(손절만 취소한 뒤에는 익절이 걸린 것이 다 걸린 것처럼 보인다).
 */
export function describeExits(
    exits: ConditionalOrder[],
    held: number,
    now: number = Date.now(),
): string {
    const shown = exits.slice(0, MAX_EXITS_SHOWN).map((o) => {
        const timed = o.condition === 'at_open' || o.condition === 'at_close';
        const extras = [
            o.quantity !== held && `${o.quantity}주`,
            !timed &&
                Date.parse(o.expiresAt) - now < ENDS_SOON_MS &&
                `${clockText(o.expiresAt, now)}까지`,
        ].filter(Boolean);
        return describeExit(o) + (extras.length > 0 ? ` (${extras.join(', ')})` : '');
    });
    const rest = exits.length - shown.length;
    const hasTarget = exits.some((o) => o.condition === 'price_gte');
    return (
        shown.join(', ') +
        (rest > 0 ? ` 외 ${rest}건` : '') +
        (hasTarget && hasNoStop(exits) ? ', 손절 없음' : '')
    );
}

/** 가격이 내려가면 파는 예약이 하나도 없다. */
export const hasNoStop = (exits: ConditionalOrder[]) =>
    !exits.some((o) => o.condition === 'price_lte');

/** 손절이 걸려 있는데 내 주식을 다 지키지 못한다(산 뒤에 더 샀다). 같은 가격대에 나눠 건 것은 합쳐서 센다. */
export const stopFallsShort = (exits: ConditionalOrder[], held: number) => {
    const stops = exits.filter((o) => o.condition === 'price_lte');
    return stops.length > 0 && stops.reduce((sum, o) => sum + o.quantity, 0) < held;
};

/** 분석이 낸 가격 한 줄. */
export interface PriceLevel {
    price: number;
    kind: ChartData['levels'][number]['kind'];
    name: string;
    note?: string;
}
const LEVEL_NAMES: Record<PriceLevel['kind'], string> = {
    support: '지지',
    resistance: '저항',
    // 내가 건 손절과 같은 이름이면 걸려 있는 줄 안다.
    entry: 'AI 진입',
    stop: 'AI 손절',
    target: 'AI 목표',
};
/**
 * 분석이 낸 가격을 지금 가격의 위와 아래로 가른다(가까운 것부터). 지지인지 저항인지는 지금 가격이 정한다: 깨진 지지는
 * 저항이다. 한 가격은 한 번만 적는다(목표가가 저항과 같으면 목표가로, 근거는 저항의 것으로). 지금 가격과 같은 것은 뺀다.
 */
export function splitLevels(
    levels: ChartData['levels'],
    price: number,
): { above: PriceLevel[]; below: PriceLevel[] } {
    const byPrice = new Map<number, PriceLevel>();
    for (const l of levels) {
        const isKey = l.kind === 'support' || l.kind === 'resistance';
        const kind = !isKey ? l.kind : l.price > price ? 'resistance' : 'support';
        const same = byPrice.get(l.price);
        byPrice.set(l.price, {
            ...(isKey && same ? same : { price: l.price, kind, name: LEVEL_NAMES[kind] }),
            note: same?.note ?? l.note,
        });
    }
    const all = [...byPrice.values()];
    return {
        above: all.filter((l) => l.price > price).sort((a, b) => a.price - b.price),
        below: all.filter((l) => l.price < price).sort((a, b) => b.price - a.price),
    };
}

/** 분석의 가격으로 바로 할 수 있는 것. */
export type LevelAction = 'buy' | 'stop' | 'target';
/** 차트에서 고른 가격으로 할 수 있는 것. */
export type PriceAction = LevelAction | 'sell';

/** 적은 가격을 무엇으로 읽는가. `limit`은 그 가격이나 더 나은 가격에 내는 지정가, `stop`은 거기까지 가면 시장가로 내는 것(손절, 돌파 매수)이다. */
export type PriceReading = 'limit' | 'stop';
/** 현재가를 지나친 가격인가: 현재가보다 높은 매수, 낮은 매도. 지정가로 내면 기다리지 않고 바로 체결된다. */
export const isPast = (side: Side, at: number, now: number) =>
    side === 'buy' ? at > now : at < now;
/** 현재가를 이만큼 넘게 지나친 가격은 지금 내려는 것이 아니라 거기까지 가면 내려는 것이다. */
const STOP_GAP = 0.01;
/** 직접 적은 가격을 지금 시세로 읽는다. 시세나 가격을 모르면 null이다. */
export const readPrice = (side: Side, at: number, now: number | null): PriceReading | null =>
    now == null || !(at > 0)
        ? null
        : isPast(side, at, now * (side === 'buy' ? 1 + STOP_GAP : 1 - STOP_GAP))
          ? 'stop'
          : 'limit';

/**
 * 고른 가격(차트, 배지, +와 −)을 읽는다. 거기까지 가면 하려는 것이라, 현재가에 가까워도 지나친 쪽이면 손절이나 돌파 매수다: 지정가로 내면 그
 * 가격까지 기다리지 않고 바로 체결된다. 화면에 현재가와 같게 보이는 가격은 현재가다.
 */
export const readPicked = (side: Side, at: number, now: number | null): PriceReading | null =>
    now == null || !(at > 0) ? null : isPast(side, at, Number(priceText(now))) ? 'stop' : 'limit';

/**
 * 가격을 어떻게 정했는가. 같은 가격도 이것에 따라 다르게 읽는다.
 * - `typed`: 직접 적었다. 현재가를 1%까지 지나친 가격은 지금 내려는 것이다.
 * - `picked`: 골랐다(차트, 배지, +와 −). 지나치기만 해도 거기까지 가면 하려는 것이다.
 * - `now`: 현재가를 지나친 가격을 보고도 지금 내겠다고 골랐다(바꾸기, 호가).
 */
export type PriceSource = 'typed' | 'picked' | 'now';
/** 정한 가격을 지금 시세로 읽는다. 시세를 모르면 null이고, 시세가 오면 다시 읽는다. */
export const readBy = (
    source: PriceSource,
    side: Side,
    at: number,
    now: number | null,
): PriceReading | null =>
    source === 'now'
        ? 'limit'
        : source === 'picked'
          ? readPicked(side, at, now)
          : readPrice(side, at, now);

/** 고른 가격으로 주문칸을 열 때의 시작. */
export interface OrderStart {
    price: number;
    reads: PriceReading | null;
}
export const orderStart = (side: Side, price: number, now: number | null): OrderStart => ({
    price,
    reads: readPicked(side, price, now),
});

/** 이 조건이 지금 가격에서 이미 맞는가. 걸면 기다리지 않고 바로 나간다. */
export const isMet = (condition: OrderCondition, at: number, now: number | null) =>
    now != null && (condition === 'price_lte' ? at >= now : at <= now);
/** 그 가격들 가운데 이 일에 쓸 것만: 매수는 지지와 진입, 손절은 지지와 손절, 익절은 저항과 목표. */
export function levelsFor(
    action: LevelAction,
    levels: ChartData['levels'],
    price: number | null,
): PriceLevel[] {
    if (price == null) return [];
    // 쓸 것만 먼저 고르고 합친다. 진입가와 같은 가격의 지지선이 "진입"으로 합쳐지면 손절 후보에서 사라진다.
    const other = action === 'target' ? 'target' : action === 'buy' ? 'entry' : 'stop';
    const { above, below } = splitLevels(
        levels.filter((l) => l.kind === 'support' || l.kind === 'resistance' || l.kind === other),
        price,
    );
    return action === 'target' ? above : below;
}

/** 가격을 대신 적어 주는 것: 기준(현재가, 평단)에서 몇 %와 분석이 낸 가격. */
export interface PricePresets {
    percents: readonly number[];
    levels: PriceLevel[];
    /** 고를 수 없는 가격인가. */
    isBlocked?: (price: number) => boolean;
}
const PERCENTS: Record<LevelAction | 'breakout', readonly number[]> = {
    buy: [-3, -5, -10],
    breakout: [3, 5],
    stop: [-3, -5, -10],
    target: [5, 10, 20],
};
/** 이 일의 첫 배지. 종가나 시가에서 재기 시작할 때와 나눠 걸 때의 처음 값이다. */
export const firstPercent = (side: Side, reads: PriceReading | null): number =>
    PERCENTS[
        side === 'sell'
            ? reads === 'stop'
                ? 'stop'
                : 'target'
            : reads === 'stop'
              ? 'breakout'
              : 'buy'
    ][0]!;
/** 이 일에 쓸 가격들. 주문, 손절, 익절, 정정이 같이 쓴다. */
export const pricePresets = (
    action: LevelAction | 'breakout',
    levels: ChartData['levels'],
    price: number | null,
): PricePresets => ({
    percents: PERCENTS[action],
    levels: action === 'breakout' ? [] : levelsFor(action, levels, price),
});

/** 산 가격에 이보다 가까우면 팔 가격이 아니다. 저항을 뚫을 때 사면 그 저항이 바로 아래의 "손절"로 나온다. */
const EXIT_GAP = 0.01;
/** 이 가격에 사면 어디서 팔지: 분석이 낸 가격을 가까운 것부터 `count`개씩. 근거(지지, 저항, AI)를 이름에 적는다. */
export const exitHints = (
    levels: ChartData['levels'],
    buyAt: number | null,
    count = 2,
): Array<{ name: string; price: number }> =>
    buyAt == null
        ? []
        : (
              [
                  ['target', '익절'],
                  ['stop', '손절'],
              ] as const
          ).flatMap(([action, name]) =>
              levelsFor(action, levels, buyAt)
                  .filter((l) => Math.abs(l.price / buyAt - 1) >= EXIT_GAP)
                  .slice(0, count)
                  .map(({ kind, price, name: from }) => ({
                      name: `${name} (${kind === 'stop' || kind === 'target' ? 'AI' : from})`,
                      price,
                  })),
          );

/**
 * 이 종목에서 내 몫의 수량과 평단. 증권사는 계좌 전체의 평단만 주므로 봇의 주식이 섞이면 서버가 따로 센 것을 쓴다. 그것도
 * 없으면(결과를 모르는 봇 매수가 섞였다) 전체의 평단이고 `blended`다.
 */
export function myShare(
    h: Pick<
        AccountHolding,
        'quantity' | 'avgPrice' | 'botQuantity' | 'manualQuantity' | 'manualAvgPrice'
    >,
): { quantity: number; avgPrice: number; blended: boolean } {
    const mine = Number((h.quantity - h.botQuantity).toFixed(6));
    if (h.botQuantity === 0 || mine <= 0) {
        return { quantity: h.quantity, avgPrice: h.avgPrice, blended: false };
    }
    return {
        quantity: mine,
        avgPrice: h.manualAvgPrice ?? h.avgPrice,
        blended: h.manualAvgPrice == null,
    };
}

/** 내 평단. 보유가 없거나, 봇의 주식이 섞여 내 손익도 평단 대비 %도 셀 수 없으면 null이다. */
export function myAvgPrice(h: Parameters<typeof myShare>[0] | undefined): number | null {
    const mine = h && myShare(h);
    return mine && !mine.blended && mine.avgPrice > 0 ? mine.avgPrice : null;
}

export type ExitSide = 'stop' | 'target';
/** 손절, 익절칸에 적은 가격. 아직 손대지 않은 칸은 null이고, 걸어 둔 가격이 보인다(`withPlaced`). */
export type ExitDraft = Record<ExitSide, string | null>;
export const EMPTY_EXIT: ExitDraft = { stop: null, target: null };

/** 적은 것을 가격으로 읽는다. 빈칸은 null(그쪽은 걸지 않는다), 숫자가 아니거나 0 이하면 NaN. */
export function exitPrices({ stop, target }: ExitDraft): Record<ExitSide, number | null> {
    const read = (text: string | null) => {
        if (!text?.trim()) return null;
        const n = Number(text);
        return n > 0 ? n : NaN;
    };
    return { stop: read(stop), target: read(target) };
}

/** 고른 가격을 한쪽에 넣는다. 다른 쪽은 그대로 둔다. */
export const withExitPrice = (draft: ExitDraft, side: ExitSide, price: number): ExitDraft => ({
    ...draft,
    [side]: priceText(price),
});

/** 가격을 몇 %로 정할 때 무엇에서 재는가: 현재가, 내 평단. */
export type ExitBasis = 'now' | 'avg';
/** 기준을 따로 기억하는 것. 매도 주문은 익절과 같이 쓴다. */
export type BasisOf = ExitSide | 'buy';

/** `basis`에서 재서 1% 옮긴 가격. 정수 %에 맞춘다: 평단에서 -16.1%면 다음은 -17%나 -16%다. */
export function stepPercent(from: number, basis: number, direction: 1 | -1): number {
    const pct = (from / basis - 1) * 100;
    // 센트로 반올림한 가격은 정수 %에서 조금 어긋나 있다. 그만큼은 이미 그 %에 있는 것으로 본다. 아니면 싼 종목에서 눌러도 움직이지 않는다.
    const slack = ((from >= 1 ? 0.01 : 0.0001) / basis) * 50 + 1e-6;
    const next = direction < 0 ? Math.ceil(pct - slack) - 1 : Math.floor(pct + slack) + 1;
    return Number(priceText(basis * (1 + Math.max(-99, next) / 100)));
}

/** 손절이나 익절 하나를 새로 걸 것인가, 걸어 둔 것을 고칠 것인가. */
export type ExitPlan =
    | { kind: 'new' }
    /** 걸어 둔 그대로다. 할 일이 없다. */
    | { kind: 'same' }
    | { kind: 'replace'; old: ConditionalOrder }
    | { kind: 'blocked'; problem: string };

export const sameSide = (side: 'stop' | 'target', exits: ConditionalOrder[]) =>
    exits.filter((o) => o.condition === (side === 'stop' ? 'price_lte' : 'price_gte'));

/**
 * 손대지 않은 칸에 걸어 둔 가격을 채운다. 비워 두면 걸려 있는데 없는 것처럼 보인다. 여럿이거나, 보유의 일부에만 걸었거나, 가격이
 * 없는 것(시가 대비 %)이면 어느 것을 고칠지 정할 수 없어 비워 둔다.
 */
export function withPlaced(
    draft: ExitDraft,
    exits: ConditionalOrder[],
    maxQuantity: number,
): ExitDraft {
    const placed = (side: ExitSide) => {
        const [old, ...more] = sameSide(side, exits);
        if (old?.triggerPrice == null || more.length > 0 || old.quantity < maxQuantity) return null;
        const price = Number(old.triggerPrice);
        const text = priceText(price);
        return Number(text) === price ? text : String(price);
    };
    return {
        stop: draft.stop ?? placed('stop'),
        target: draft.target ?? placed('target'),
    };
}

/**
 * 걸어 둔 것과 합쳐 보유보다 많아지면 더 걸지 않는다. 가격을 옮기려는 것이므로 하나뿐이면 그것을 고친다. 그대로 하나 더 걸면
 * 옮긴 줄 알았던 먼저 가격에서 팔린다. 여럿이거나 가격이 없는 것(시가 대비 %)이면 어느 것인지 알 수 없어 막는다.
 */
export function planExit(
    side: 'stop' | 'target',
    exits: ConditionalOrder[],
    price: number,
    quantity: number,
    maxQuantity: number,
): ExitPlan {
    const name = side === 'stop' ? '손절' : '익절';
    const same = sameSide(side, exits);
    const [old] = same;
    if (!old || same.reduce((sum, o) => sum + o.quantity, quantity) <= maxQuantity) {
        return { kind: 'new' };
    }
    if (same.length > 1 || old.triggerPrice == null) {
        const problem = `${name}이 이미 보유 수량만큼 걸려 있습니다. 위에서 고치거나 취소하세요.`;
        return { kind: 'blocked', problem };
    }
    if (Number(old.triggerPrice) === price && old.quantity === quantity) return { kind: 'same' };
    return { kind: 'replace', old };
}

/**
 * 하나만 새로 거는 것의 짝: 반대쪽에 아직 짝이 없는 같은 수량이 하나뿐이면 그것의 묶음에 들어간다. 이미 짝이 있는 것과
 * 묶으면 안 된다: 셋이 한 묶음이면 하나가 나갈 때 남은 주식의 손절까지 취소된다.
 */
export function partnerGroup(
    side: 'stop' | 'target',
    exits: ConditionalOrder[],
    quantity: number,
): string | null {
    const paired = new Set(sameSide(side, exits).map((o) => o.groupId));
    const free = sameSide(side === 'stop' ? 'target' : 'stop', exits).filter(
        (o) => o.quantity === quantity && !paired.has(o.groupId),
    );
    return free.length === 1 ? free[0]!.groupId : null;
}

/** 옮기는 것(`moving`) 가운데 다른 예약과 짝이 아닌 것. 이것만 이번에 거는 것과 새로 짝지을 수 있다. */
export const unpaired = (moving: ConditionalOrder[], exits: ConditionalOrder[]) =>
    moving.filter(
        (old) =>
            old.groupId == null ||
            !exits.some((o) => o.groupId === old.groupId && !moving.some((m) => m.id === o.id)),
    );

const LIVE = ['submitted', 'pending', 'partial'];
/** 아직 살아 있는 주문인가. 일부만 체결되고 끝난 주문은 상태가 `partial`이어도 끝난 것이다. */
export const isLiveOrder = (o: ManualOrder) => o.resolvedAt == null && LIVE.includes(o.status);

/**
 * 예약이 증권사에 걸어 둔 주문을 뺀다. 그 예약 한 줄이 대신한다. 예약은 끝났는데 주문이 살아 있으면(취소가 아직 확정되지 않았다) 빼지
 * 않는다.
 */
export function withoutReserved(
    orders: ManualOrder[],
    conditions: ConditionalOrder[],
): ManualOrder[] {
    const active = new Set(conditions.filter((c) => c.status === 'active').map((c) => c.id));
    return orders.filter(
        (o) => o.resolvedAt != null || o.conditionId == null || !active.has(o.conditionId),
    );
}

/** 이 주문을 낸 예약. */
export const reservationOf = (o: ManualOrder, conditions: ConditionalOrder[]) =>
    conditions.find((c) => c.id === o.conditionId || c.manualOrderId === o.id);

const ORDER_STATUS: Record<string, string> = {
    submitted: '접수 중',
    pending: '미체결',
    partial: '일부 체결',
    filled: '체결',
    rejected: '거절',
    canceled: '취소',
    replaced: '정정',
    expired: '만료',
    error: '확인 필요',
    outside: '체결',
};
export const orderStatus = (status: string) => ORDER_STATUS[status] ?? status;

/** 거절 사유의 코드 → 말. 표에 없으면 증권사가 준 글자를 그대로 보여준다. */
const REASONS: Record<string, string> = {
    'no-price': '시세를 읽지 못했습니다',
    'no-order-id': '주문 번호를 받지 못했습니다. 증권사 앱에서 확인하세요',
    'replacement-unknown': '정정된 주문의 번호를 모릅니다. 증권사 앱에서 확인하세요',
    'amend-unknown': '정정됐는지 확인하지 못했습니다. 증권사 앱에서 확인하세요',
    'not-amended': '기존 주문이 먼저 끝나 정정되지 않았습니다',
    'not-accepted': '증권사에 접수되지 않았습니다',
    'resting-order-canceling':
        '걸어 둔 다른 주문이 막고 있어 취소하는 중입니다. 잠시 뒤 다시 주문하세요',
    'rate-limited': '증권사가 바빠 받지 않았습니다. 잠시 뒤 다시 주문하세요',
    'canceled-for-bot': '봇의 주문을 내려고 취소했습니다',
    'canceled-for-exit': '예약한 매도를 내려고 취소했습니다',
    'canceled-for-order': '다른 주문을 내려고 취소했습니다',
    'canceled-for-change': '예약이 바뀌어 취소했습니다',
    'lookup-failed': '결과를 조회하지 못했습니다. 증권사 앱에서 확인하세요',
    'insufficient-cash': '주문 가능 금액이 부족합니다',
    'insufficient-holdings': '팔 수 있는 수량이 부족합니다',
    // 토스
    'insufficient-buying-power': '주문 가능 금액이 부족합니다',
    'order-hours-closed': '지금은 주문을 받지 않는 시간입니다',
    'opposite-pending-order-exists': '같은 종목에 반대 방향의 대기 주문이 있습니다',
    'price-out-of-range': '가격이 허용 범위를 벗어났습니다',
    'order-type-not-allowed': '지금은 쓸 수 없는 주문 방식입니다',
    'stock-restricted': '주문이 제한된 종목입니다',
    'account-restricted': '계좌 상태 때문에 주문할 수 없습니다',
    'max-order-amount-exceeded': '한 번에 주문할 수 있는 금액을 넘었습니다',
    'confirm-high-value-required': '1억 원이 넘는 매수는 증권사 앱에서 주문하세요',
    'prerequisite-required': '증권사 앱에서 주문 전 절차를 먼저 마쳐야 합니다',
};
/** 승인과 청산이 영어 문장으로 답하는 것. */
const SENTENCES: Record<string, string> = {
    'trading is disabled (kill switch)': '자동매매가 꺼져 있습니다',
    'Order has expired': '승인할 수 있는 시간이 지났습니다',
    'Order is no longer pending': '이미 처리된 주문입니다',
    'Order was already processed': '이미 처리된 주문입니다',
    'Position already closed': '이미 청산된 포지션입니다',
    'Position not found': '이미 청산된 포지션입니다',
    'Order has no valid price limit': '주문 가격이 없어 승인할 수 없습니다',
};
/** 문장 안에 섞인 코드도 바꾼다("주문 거절: insufficient-cash"). 표에 없는 코드로 끝나면 어디서 볼지를 같이 적는다. */
export const reasonText = (reason: string | null) =>
    reason == null
        ? null
        : reason.startsWith('not-sent')
          ? '증권사에 연결하지 못해 주문이 나가지 않았습니다. 잠시 뒤 다시 주문하세요'
          : (SENTENCES[reason] ??
            reason.replace(
                /[a-z]+(?:-[a-z]+)+/g,
                (code, at: number) =>
                    REASONS[code] ??
                    (at + code.length === reason.length
                        ? `증권사 앱에서 확인하세요 (${code})`
                        : code),
            ));

/** 가격 하나로 정할 수 없는 예약: 그날의 시가나 전일 종가에서 몇 %(서버가 날마다 다시 계산한다), 장 시작, 장 마감 직전. */
export type When = TriggerBasis | 'at_open' | 'at_close';

/** 서버에 보낼 조건. */
export interface Reservation {
    condition: OrderCondition;
    triggerPrice?: number;
    triggerBasis?: TriggerBasis;
    triggerPct?: number;
}

/** 종가나 시가에서 잰 %. 부호가 방향(오르면, 내리면)이고, 칸에 치는 것은 숫자뿐이다. */
export interface DailyPct {
    isUp: boolean;
    text: string;
}
export const toDailyPct = (pct: number): DailyPct => ({
    isUp: pct > 0,
    text: String(Math.abs(pct)),
});
export const signedPct = ({ isUp, text }: DailyPct): number =>
    (isUp ? 1 : -1) * (Number(text) || 0);
/** 서버가 받는 한계. */
const MIN_PCT = -90;
const MAX_PCT = 100;
/** 종가나 시가에서 잰 %를 1%씩 옮긴다. 정수에 맞추고, 방향이 없는 0은 건너뛴다. */
export function stepDaily(pct: number, direction: 1 | -1): number {
    const next = direction > 0 ? Math.floor(pct) + 1 : Math.ceil(pct) - 1;
    return Math.max(MIN_PCT, Math.min(MAX_PCT, next || direction));
}

/**
 * 종가나 시가의 지금 아는 값. 장이 열려 있으면 오늘 장의 기준이고, 닫혀 있으면 방금 끝난 장의 종가가 다음 장의 전일 종가다. 시가는 열려야
 * 안다. 열린 직후에는 시세에 어제의 기준이 섞여 있어 모르는 것으로 둔다(그때는 시가가 비어 있다).
 */
export function dailyBase(
    basis: TriggerBasis,
    quote: Pick<Quote, 'price' | 'open' | 'previousClose' | 'marketOpen'> | undefined,
): number | null {
    if (!quote) return null;
    if (!quote.marketOpen) return basis === 'prev_close' ? quote.price : null;
    return quote.open == null ? null : basis === 'open' ? quote.open : quote.previousClose;
}
/** 지금 아는 기준에서 몇 %인 가격. 기준을 모르면 null이다. */
export function dailyPrice(
    basis: TriggerBasis,
    pct: number,
    quote: Parameters<typeof dailyBase>[1],
): number | null {
    const base = dailyBase(basis, quote);
    // 치는 도중의 -120%도 가격은 0 아래로 가지 않는다.
    return base == null ? null : Number(priceText(Math.max(0, base * (1 + pct / 100))));
}

/**
 * 주문칸의 입력을 예약 조건으로 읽는다. `at`은 지금 아는 기준으로 센 가격(모르면 null)이고, `problem`이 있으면 걸 수 없다. 걸자마자 나갈
 * 조건은 받지 않는다: 오늘의 기준을 알 때만 견준다. 닫혀 있는 동안의 가격은 다음 장의 것이 아니다.
 */
export function readReservation({
    when,
    pct,
    price,
    quote,
}: {
    when: When;
    /** 종가나 시가에서 몇 %. 오르면 +, 내리면 -. */
    pct: number;
    price: number | null;
    quote: Parameters<typeof dailyBase>[1];
}): { reservation: Reservation | null; at: number | null; problem: string | null } {
    if (when === 'at_open' || when === 'at_close') {
        return { reservation: { condition: when }, at: price, problem: null };
    }
    const at = dailyPrice(when, pct, quote);
    const fail = (problem: string) => ({ reservation: null, at, problem });
    // 서버는 소수 둘째 자리까지 본다.
    if (Math.round(pct * 100) === 0) return fail('비율(%)을 입력하세요');
    if (pct > MAX_PCT || pct < MIN_PCT) {
        return fail(`${pct > 0 ? MAX_PCT : -MIN_PCT}%까지 넣을 수 있습니다`);
    }
    const condition = pct > 0 ? 'price_gte' : 'price_lte';
    if (quote?.marketOpen && at != null && isMet(condition, at, price)) {
        return fail(`이미 ${usd(at)}를 지났습니다. 바로 주문하려면 시장가를 고르세요`);
    }
    return {
        reservation: { condition, triggerBasis: when, triggerPct: pct },
        at,
        problem: null,
    };
}

export const MAX_SPLITS = 5;
/** 나눠 걸기의 처음 횟수. */
export const FIRST_SPLITS = 3;
/** 회차 사이의 처음 간격: 현재가의 3%. */
const SPLIT_GAP = 0.03;
/** 현재가에 이만큼 가까운 가격은 걸어 두는 것이 아니라 지금 내는 것이다. 시세가 한 칸 오갈 때마다 말이 바뀌지 않게 넉넉히 본다. */
export const NEAR = 0.001;
/**
 * 적어 둔 가격에서 나눠 걸 수 있는가: 현재가에서 떨어져 있고, 하려던 일의 쪽에 있다(시세를 모르는 채 적어 무엇인지 모르면 어느 쪽이든).
 * 현재가나 지금 낼 가격에서 나누면 첫 회차가 걸자마자 나가고, 시세가 이미 지나친 손절에서 나누면 회차가 모두 익절이 된다.
 */
export const canSplitFrom = (
    side: Side,
    at: number,
    reads: PriceReading | null,
    price: number | null,
): boolean =>
    at > 0 &&
    (price == null ||
        (Math.abs(at / price - 1) >= NEAR &&
            (reads == null || isPast(side, at, price) === (reads === 'stop'))));
/** 나눠 걸기의 첫 가격을 정하지 않았을 때: 하려던 일의 첫 배지(익절 +5%, 저가 매수와 손절 -3%). */
export const splitStart = (side: Side, reads: PriceReading | null, price: number): number =>
    price * (1 + firstPercent(side, reads) / 100);
/**
 * 마지막 가격을 정하지 않았을 때: 첫 가격에서 현재가 반대쪽으로 회차마다 3%씩. `price`는 첫 가격을 정한 그때의 현재가다: 지금 시세로 세면,
 * 시세가 첫 가격을 지나친 순간 회차가 모두 반대쪽으로 뒤집힌다.
 */
export function splitEnd(side: Side, first: number, price: number | null, count: number): string {
    if (!(first > 0) || price == null) return '';
    // 화면에 현재가와 같게 보이는 가격은 현재가다. 센트 아래의 차이로 방향이 갈리면 안 된다.
    const now = Number(priceText(price));
    const isUp = first === now ? side === 'sell' : first > now;
    const last = first / price + (isUp ? 1 : -1) * SPLIT_GAP * (count - 1);
    return priceText(price * Math.max(last, 0.01));
}

/** 나눠 걸기의 한 회차. 입력칸의 글자 그대로다. */
export interface SplitRow {
    price: string;
    quantity: string;
}
/**
 * 나눠 걸기의 회차를 고르게 채운다: 수량을 `count`번으로 나누고(나머지는 앞 회차부터 한 주씩: 10주를 3번 → 4, 3, 3) 가격을 첫
 * 가격에서 마지막 가격까지 같은 간격으로 놓는다. 마지막 가격이 아직 없으면 첫 회차만 채운다. 나머지는 직접 적을 수 있다.
 */
export function splitRows(quantity: number, from: number, to: number, count: number): SplitRow[] {
    return Array.from({ length: count }, (_, i) => {
        const price = i === 0 ? from : to > 0 ? from + ((to - from) * i) / (count - 1) : 0;
        const shares = Math.floor(quantity / count) + (i < quantity % count ? 1 : 0);
        return {
            price: from > 0 && price > 0 ? priceText(price) : '',
            quantity: shares > 0 ? String(shares) : '',
        };
    });
}
/**
 * 회차를 읽는다. 걸 수 없으면 `problem`이다. 무엇을 거는지(`condition`)는 가격을 정한 그때의 현재가(`setAt`)로 읽는다: 손절로 적은 회차를
 * 시세가 모두 지나쳤다고 익절로 걸면, 팔아야 할 때 팔리지 않는다. 가격이 빠졌거나 그때부터 현재가 양쪽에 걸쳤으면 null이다.
 */
export function readSplits(
    rows: SplitRow[],
    price: number | null,
    setAt: number | null = price,
): {
    tranches: { price: number; quantity: number }[];
    condition: 'price_gte' | 'price_lte' | null;
    problem: string | null;
} {
    const tranches = rows.map((r) => ({ price: Number(r.price), quantity: Number(r.quantity) }));
    const isPriced = tranches.every((t) => t.price > 0);
    const readAt = (now: number | null) =>
        now == null || !isPriced
            ? null
            : tranches.every((t) => t.price > now)
              ? 'price_gte'
              : tranches.every((t) => t.price < now)
                ? 'price_lte'
                : null;
    const today = readAt(price);
    const condition = readAt(setAt) ?? today;
    return {
        tranches,
        condition,
        problem:
            price == null
                ? '시세를 읽지 못해 예약할 수 없습니다'
                : !isPriced
                  ? '마지막 가격이나 회차마다 가격을 입력하세요'
                  : tranches.reduce((sum, t) => sum + t.quantity, 0) < rows.length
                    ? `${rows.length}번에 나누려면 ${rows.length}주 이상이어야 합니다`
                    : tranches.some((t) => !(t.quantity >= 1))
                      ? '회차마다 1주 이상 입력하세요'
                      : condition == null
                        ? '가격이 모두 현재가보다 높거나, 모두 낮아야 합니다'
                        : // 걸쳐 있으면 일부는 걸자마자 나간다.
                          condition !== today
                          ? `회차는 모두 현재가보다 ${condition === 'price_gte' ? '높아야' : '낮아야'} 합니다`
                          : null,
    };
}

/** 서버와 같은 종목 모양. 주소나 저장소의 글자는 믿지 않는다. */
export const SYMBOL = /^[A-Z][A-Z0-9.-]{0,9}$/;
const RECENT_KEY = 'trade:recent';
const ACCOUNT_KEY = 'trade:account';
const PANES_KEY = 'trade:panes';
const REGULAR_ONLY_KEY = 'trade:regular-only';
const BASIS_KEY = 'trade:exit-basis';

/** 차트 아래에 펼칠 수 있는 지표 창(위에서부터). */
export const PANE_NAMES = ['RSI', 'MACD'] as const;
export type PaneName = (typeof PANE_NAMES)[number];
const MAX_RECENT = 8;

export const shortDateTime = (at: string | number) =>
    new Date(at).toLocaleString('ko-KR', {
        month: 'numeric',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
    });
export const shortDate = (at: string | number) =>
    new Date(at).toLocaleDateString('ko-KR', { month: 'numeric', day: 'numeric' });
const OUTSIDE_TYPES: Record<string, string> = {
    limit: '지정가',
    LOO: '장 시작 지정가(LOO)',
    LOC: '장 마감 지정가(LOC)',
    MOO: '장 시작 시장가(MOO)',
    MOC: '장 마감 시장가(MOC)',
    VWAP: 'VWAP',
    TWAP: 'TWAP',
};
/** 증권사 앱에서 낸 주문의 가격과 방식. 가격을 정하지 않은 것은 시장가다. */
export const outsideOrderText = (
    o: Pick<OutsideOrder, 'type' | 'limitPrice'>,
): { price: string; how: string | null } => ({
    price: o.limitPrice == null ? '시장가' : usd(o.limitPrice),
    how: OUTSIDE_TYPES[o.type] ?? null,
});
const RESERVED_AT: Record<string, string> = {
    open: '장 시작',
    'open+30': '장 시작 30분 뒤',
    'close-10': '장 마감 10분 전',
    'close-30': '장 마감 30분 전',
};
/** 증권사에 맡겨 둔 예약주문이 언제 나가는가. 시각을 알면 시각으로 적는다. */
export function brokerReservationText(
    o: Pick<BrokerReservation, 'startsAt' | 'at' | 'from' | 'to'>,
    now: number = Date.now(),
): string {
    // 날짜만 온다. 한낮으로 읽어야 다른 시간대에서 하루가 밀리지 않는다.
    const day = (text: string) => (text ? shortDate(`${text}T12:00:00`) : null);
    const when = o.startsAt
        ? clockText(o.startsAt, now)
        : [day(o.from), o.at && RESERVED_AT[o.at]].filter(Boolean).join(' ');
    const until = o.to !== o.from && day(o.to);
    return [when && `${when}에 주문`, until && `${until}까지`].filter(Boolean).join(', ');
}
/** 하루 안의 일은 시각만, 그보다 멀면 날짜까지. */
export const clockText = (at: string | number, now: number = Date.now()) =>
    Math.abs(new Date(at).getTime() - now) < DAY_MS
        ? new Date(at).toLocaleTimeString('ko-KR', {
              hour: '2-digit',
              minute: '2-digit',
              hour12: false,
          })
        : shortDateTime(at);

/** 최근 본 종목(최신순). 이 기기에만 남는다. 저장소를 못 쓰는 브라우저면 빈 목록이다. */
export function readRecent(): string[] {
    try {
        const saved: unknown = JSON.parse(localStorage.getItem(RECENT_KEY) ?? '[]');
        return Array.isArray(saved)
            ? saved.filter((s): s is string => typeof s === 'string' && SYMBOL.test(s))
            : [];
    } catch {
        return [];
    }
}
export function rememberSymbol(symbol: string): void {
    store(
        RECENT_KEY,
        JSON.stringify([symbol, ...readRecent().filter((s) => s !== symbol)].slice(0, MAX_RECENT)),
    );
}
export function readAccount(): string | null {
    try {
        return localStorage.getItem(ACCOUNT_KEY);
    } catch {
        return null;
    }
}
export const rememberAccount = (broker: string) => store(ACCOUNT_KEY, broker);

/** 차트 아래에 펼친 지표 창. 이 기기에만 남는다. 고른 적이 없으면 다 편다. */
export function readPanes(): PaneName[] {
    try {
        const saved: unknown = JSON.parse(localStorage.getItem(PANES_KEY) ?? 'null');
        return PANE_NAMES.filter((name) => !Array.isArray(saved) || saved.includes(name));
    } catch {
        return [...PANE_NAMES];
    }
}
export const rememberPanes = (panes: PaneName[]) => store(PANES_KEY, JSON.stringify(panes));

/** 차트와 분석이 정규장만 보는가. 이 기기에만 남는다. 고른 적이 없으면 정규장만이다. */
export function readRegularOnly(): boolean {
    try {
        return localStorage.getItem(REGULAR_ONLY_KEY) !== 'off';
    } catch {
        return true;
    }
}
export const rememberRegularOnly = (on: boolean) => store(REGULAR_ONLY_KEY, on ? 'on' : 'off');

/** 저장소를 못 쓰는 기기(비공개 탭 등)에서 고른 기준. 화면을 닫을 때까지만 간다. */
const unsavedBasis = new Map<BasisOf, ExitBasis>();
/** 배지의 %를 무엇에서 재는가. 쪽마다 이 기기에 남는다. 고른 적이 없으면 현재가다. */
export function readExitBasis(of: BasisOf): ExitBasis {
    try {
        // 저장 공간이 차면 읽히기는 하는데 옛것이다.
        const saved = unsavedBasis.get(of) ?? localStorage.getItem(`${BASIS_KEY}:${of}`);
        return saved === 'avg' ? 'avg' : 'now';
    } catch {
        return unsavedBasis.get(of) ?? 'now';
    }
}
export function rememberExitBasis(of: BasisOf, basis: ExitBasis): void {
    if (store(`${BASIS_KEY}:${of}`, basis)) unsavedBasis.delete(of);
    else unsavedBasis.set(of, basis);
}

/** 이 기기에 적는다. 적었는지 돌려준다. */
function store(key: string, value: string): boolean {
    try {
        localStorage.setItem(key, value);
        return true;
    } catch {
        // 비공개 탭 등 저장소를 못 쓰는 경우: 다음에 열 때 기억하지 못할 뿐이다.
        return false;
    }
}

/**
 * 봇이 이 포지션을 언제 파는가, 항목별로. 규칙을 못 읽었으면 null이다. 봇은 하루 한 번 마감 전에 판단하고(그때 이 가격을 넘으면
 * 판다) 손절만 수시로 본다. 시각은 서버가 준다. `noStop`은 손절가가 없을 때 적을 말이고, 없으면 손절 항목을 뺀다.
 */
export function botExitFacts(
    p: Position,
    noStop?: string,
): Array<[name: '마감 때 매도' | '손절' | '보유 기한', value: string]> | null {
    if (!p.exitRule || !p.maxHoldDays) return null;
    const held = p.sellBy
        ? `${shortDateTime(p.sellBy)}까지`
        : p.holdDays == null
          ? `최대 ${p.maxHoldDays}거래일`
          : `${p.holdDays} / ${p.maxHoldDays}거래일`;
    // 지수 규칙에는 손절도 목표가도 없다. 묶음을 껐다 켠 포지션에는 앞 규칙의 손절가가 남아 있을 수 있다.
    if (p.exitRule === 'index') {
        return [
            ['손절', '없음'],
            ['보유 기한', held],
        ];
    }
    const stop = p.stopPrice ? usd(Number(p.stopPrice)) : noStop;
    return [
        [
            '마감 때 매도',
            `${p.decidesAt ? `${clockText(p.decidesAt)}에 ` : ''}${
                p.targetPrice ? usd(Number(p.targetPrice)) : '5일선'
            } 넘으면`,
        ],
        ...(stop ? [['손절', stop] as ['손절', string]] : []),
        ['보유 기한', held],
    ];
}

/** 지난 24시간에 끝난 내 주문이나 예약 하나. */
export interface RecentEvent {
    key: string;
    at: string;
    kind: 'filled' | 'failed' | 'expired';
    text: string;
}
/**
 * 지난 24시간에 내 주문과 예약이 어떻게 됐는가, 최신순. 예약이 낸 주문은 그 예약의 이름(손절, 익절)으로 적는다: "매도"만 보이면 내가
 * 판 적 없는 매도로 읽힌다. 거절된 예약은 그 주문에도 적혀 있어 한 번만 센다. 내가 취소한 것은 적지 않고, 봇의 매도나 손절을 위해
 * 앱이 취소한 것은 적는다.
 */
export function recentEvents(
    orders: ManualOrder[],
    conditions: ConditionalOrder[],
    now = Date.now(),
): RecentEvent[] {
    const ofOrders = withoutReserved(orders, conditions).flatMap((o): RecentEvent[] => {
        const reserved = reservationOf(o, conditions);
        const what = reserved ? reservedAction(reserved) : sideLabel(o.side);
        // 증권사 앱에서 판 것은 밤에야 장부에 오른다. 판 때는 `createdAt`에 있다.
        const event = {
            key: `order-${o.id}`,
            at: o.status === 'outside' ? o.createdAt : (o.resolvedAt ?? o.createdAt),
        };
        if (o.filledQuantity > 0 || o.status === 'outside') {
            const shares = o.status === 'outside' ? o.quantity : o.filledQuantity;
            const at = o.filledPrice ? ` ${usd(Number(o.filledPrice))}` : '';
            const how = o.status === 'outside' ? ' (증권사 앱)' : '';
            return [
                { ...event, kind: 'filled', text: `${o.symbol} ${shares}주 ${what}${at}${how}` },
            ];
        }
        const byApp = o.status === 'canceled' && o.rejectReason != null;
        const kind =
            o.status === 'rejected' || o.status === 'error'
                ? 'failed'
                : o.status === 'expired' || byApp
                  ? 'expired'
                  : null;
        return kind
            ? [
                  {
                      ...event,
                      kind,
                      text:
                          `${o.symbol} ${o.quantity}주 ${what} ${orderStatus(o.status)}` +
                          (byApp ? ` (${reasonText(o.rejectReason)})` : ''),
                  },
              ]
            : [];
    });
    const ofConditions = conditions.flatMap((c): RecentEvent[] => {
        // 나갔는데 이어진 주문 기록이 없으면(`triggered`) 됐는지 모르는 것이다.
        const result =
            c.status === 'expired'
                ? '기간 만료'
                : c.manualOrderId != null
                  ? null
                  : c.status === 'failed'
                    ? '실패'
                    : c.status === 'triggered'
                      ? '확인 필요'
                      : null;
        return result
            ? [
                  {
                      key: `reservation-${c.id}`,
                      at: c.resolvedAt ?? c.createdAt,
                      kind: c.status === 'expired' ? 'expired' : 'failed',
                      text: `${c.symbol} ${c.quantity}주 ${reservationName(c)} ${result}`,
                  },
              ]
            : [];
    });
    return [...ofOrders, ...ofConditions]
        .filter((e) => now - Date.parse(e.at) < DAY_MS)
        .sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
}
