import {
    ApiError,
    type ConditionalOrder,
    type ManualOrder,
    type OrderCondition,
    type TriggerBasis,
} from '@/lib/api';

/** 매매 화면이 같이 쓰는 글자와 계산. */

export type Side = 'buy' | 'sell';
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

export const errorText = (err: unknown): string =>
    reasonText(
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
    if (o.condition === 'at_open') return '장이 열리면';
    if (o.condition === 'at_close') return '장 마감 직전에';
    if (o.triggerBasis) {
        const pct = Number(o.triggerPct);
        return `${o.triggerBasis === 'open' ? '시가' : '전일 종가'}보다 ${Math.abs(pct)}% ${
            pct > 0 ? '오르면' : '내리면'
        }`;
    }
    const price = o.triggerPrice != null ? usd(Number(o.triggerPrice)) : '-';
    return `${price} ${o.condition === 'price_gte' ? '이상이' : '이하가'} 되면`;
}

const LIVE = ['submitted', 'pending', 'partial'];
/** 아직 살아 있는 주문인가. 일부만 체결되고 끝난 주문은 상태가 `partial`이어도 끝난 것이다. */
export const isLiveOrder = (o: ManualOrder) => o.resolvedAt == null && LIVE.includes(o.status);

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
};
export const orderStatus = (status: string) => ORDER_STATUS[status] ?? status;

/** 거절 사유의 코드 → 말. 표에 없으면 증권사가 준 글자를 그대로 보여준다. */
const REASONS: Record<string, string> = {
    'no-price': '시세를 읽지 못했습니다',
    'no-order-id': '주문 번호를 받지 못했습니다. 증권사 앱에서 확인하세요',
    'replacement-unknown': '정정된 주문의 번호를 모릅니다. 증권사 앱에서 확인하세요',
    'amend-unknown': '정정됐는지 확인하지 못했습니다. 증권사 앱에서 확인하세요',
    'not-amended': '기존 주문이 먼저 끝나 정정되지 않았습니다',
    'canceled-for-bot': '봇의 매도를 위해 취소했습니다',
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
    'prerequisite-required': '증권사 앱에서 주문 전 절차를 먼저 마쳐야 합니다',
};
/** 문장 안에 섞인 코드도 바꾼다("주문 거절: insufficient-cash"). */
export const reasonText = (reason: string | null) =>
    reason?.replace(/[a-z]+(?:-[a-z]+)+/g, (code) => REASONS[code] ?? code) ?? null;

/** 예약의 기준. `now`와 `avg`는 걸 때 가격으로 바꾸고, `open`과 `prev_close`는 서버가 날마다 다시 계산한다. */
export type When = 'price' | 'now' | 'avg' | TriggerBasis | 'at_open' | 'at_close';

/** 서버에 보낼 조건. */
export interface Reservation {
    condition: OrderCondition;
    triggerPrice?: number;
    triggerBasis?: TriggerBasis;
    triggerPct?: number;
}

/**
 * 주문칸의 입력을 예약 조건으로 읽는다. `at`은 지금 알 수 있는 발동 가격(모르면 null)이고, `problem`이 있으면 걸 수 없다.
 * 방향은 가격이면 현재가에서 정하고(높으면 "이상이 되면"), %면 고른 대로다. 걸자마자 나갈 조건은 받지 않는다.
 */
export function readReservation(input: {
    when: When;
    priceText: string;
    pctText: string;
    up: boolean;
    price: number | null;
    avgPrice: number | null;
    /** 오늘 장의 시가. 있으면 시세가 오늘 장의 것이다. */
    open: number | null;
    previousClose: number | null;
    marketOpen: boolean;
}): { reservation: Reservation | null; at: number | null; problem: string | null } {
    const { when, up, price } = input;
    const fail = (problem: string) => ({ reservation: null, at: null, problem });
    if (when === 'at_open' || when === 'at_close') {
        return { reservation: { condition: when }, at: price, problem: null };
    }
    if (when === 'price') {
        const at = Number(input.priceText);
        if (!(at > 0)) return fail('조건 가격을 입력하세요');
        if (price == null) return fail('시세를 읽지 못해 예약할 수 없습니다');
        if (at === price) return fail('현재가와 다른 가격을 입력하세요');
        return {
            reservation: { condition: at > price ? 'price_gte' : 'price_lte', triggerPrice: at },
            at,
            problem: null,
        };
    }
    const pct = Number(input.pctText);
    if (!(pct > 0)) return fail('비율(%)을 입력하세요');
    if (pct > (up ? 100 : 90)) return fail(`${up ? 100 : 90}%까지 넣을 수 있습니다`);
    const change = up ? pct : -pct;
    const condition: OrderCondition = up ? 'price_gte' : 'price_lte';
    const today = input.marketOpen && input.open != null;
    const base = {
        now: price,
        avg: input.avgPrice,
        open: today ? input.open : null,
        prev_close: today ? input.previousClose : null,
    }[when];
    const at = base == null ? null : Number(priceText(base * (1 + change / 100)));
    if (at != null && price != null && (up ? price >= at : price <= at)) {
        return fail(`이미 ${usd(at)}를 지났습니다. 바로 주문하려면 시장가를 고르세요`);
    }
    if (when === 'open' || when === 'prev_close') {
        return {
            reservation: { condition, triggerBasis: when, triggerPct: change },
            at,
            problem: null,
        };
    }
    if (at == null || price == null) return fail('시세를 읽지 못해 예약할 수 없습니다');
    return { reservation: { condition, triggerPrice: at }, at, problem: null };
}

export const MAX_SPLITS = 5;

/**
 * 나눠 걸기의 회차: 수량을 `count`번으로 나누고 가격을 `from`에서 `to`까지 같은 간격으로 놓는다.
 * 나머지 주식은 앞 회차부터 한 주씩 더한다(10주를 3번 → 4, 3, 3). 나눌 수 없으면(한 회차가 1주 미만) null.
 */
export function splitPlan(
    quantity: number,
    from: number,
    to: number,
    count: number,
): { quantity: number; price: number }[] | null {
    if (!Number.isInteger(count) || count < 2 || count > MAX_SPLITS) return null;
    if (!Number.isInteger(quantity) || quantity < count) return null;
    if (!(from > 0) || !(to > 0) || !Number.isFinite(from) || !Number.isFinite(to)) return null;
    const base = Math.floor(quantity / count);
    const extra = quantity % count;
    return Array.from({ length: count }, (_, i) => ({
        quantity: base + (i < extra ? 1 : 0),
        price: Math.round((from + ((to - from) * i) / (count - 1)) * 100) / 100,
    }));
}

/** 서버와 같은 종목 모양. 주소나 저장소의 글자는 믿지 않는다. */
export const SYMBOL = /^[A-Z][A-Z0-9.-]{0,9}$/;
const RECENT_KEY = 'trade:recent';
const ACCOUNT_KEY = 'trade:account';
const PANES_KEY = 'trade:panes';

/** 차트 아래에 펼칠 수 있는 지표 창(위에서부터). */
export const PANE_NAMES = ['RSI', 'MACD'] as const;
export type PaneName = (typeof PANE_NAMES)[number];
const MAX_RECENT = 8;

export const shortDateTime = (iso: string) =>
    new Date(iso).toLocaleString('ko-KR', {
        month: 'numeric',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
    });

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

function store(key: string, value: string): void {
    try {
        localStorage.setItem(key, value);
    } catch {
        // 비공개 탭 등 저장소를 못 쓰는 경우: 다음에 열 때 기억하지 못할 뿐이다.
    }
}
