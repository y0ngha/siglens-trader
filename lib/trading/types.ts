import type { ExtendedPrice, SessionWindow } from '../market-session.js';

// 주문 방향/유형 (요청)
export type OrderSide = 'BUY' | 'SELL';
export type OrderType = 'MARKET' | 'LIMIT';

// 정규화 주문 상태 — 토스의 상태 코드를 그대로 어휘로 쓴다(다른 브로커 구현체는 이 값으로 매핑한다).
// unknown code 허용 위해 string 유니온 + (string & {})
export type TossOrderStatus =
    | 'PENDING'
    | 'PENDING_CANCEL'
    | 'PENDING_REPLACE'
    | 'PARTIAL_FILLED'
    | 'FILLED'
    | 'CANCELED'
    | 'REJECTED'
    | 'CANCEL_REJECTED'
    | 'REPLACE_REJECTED'
    | 'REPLACED'
    | (string & {}); // 토스가 신규/미지정 상태코드를 반환해도 허용 (mapStatus 기본분기 → pending)

// issueOrder 입력 (저수준)
export interface IssueOrderRequest {
    symbol: string;
    side: OrderSide;
    orderType: OrderType; // 봇은 시장가만, 지정가는 매매 화면의 수동 주문만 쓴다
    quantity: number;
    /** 지정가(`LIMIT`)일 때만. */
    price?: number;
    clientOrderId: string;
}

// 파사드 반환 — 인라인 폴링까지 끝낸 정규화 결과
export interface OrderOutcome {
    orderId: string;
    clientOrderId: string;
    status: 'filled' | 'partial' | 'pending' | 'rejected' | 'canceled';
    filledQuantity?: number;
    avgFilledPrice?: number;
    rejectReason?: string;
}

// 저수준 — reconcile/폴링용 (API Order 정규화)
export interface OrderDetail {
    orderId: string;
    status: TossOrderStatus;
    /** 체결된 것 + 걸려 있는 것. 증권사 앱에서 일부만 취소했으면 처음 낸 수량보다 적다. 증권사가 말하지 않으면 없다. */
    quantity?: number;
    filledQuantity: number;
    avgFilledPrice: number | null;
    /** 취소된 시각(ISO). 취소되지 않았거나 모르면 null. */
    canceledAt: string | null;
    /** 취소 주문으로 취소됐다. 증권사나 거래소가 스스로 거둔 것이면 false. 가르지 못하면 없다. */
    wasCanceled?: boolean;
    /** 거절된 까닭. 증권사가 말하지 않으면 없다. */
    rejectReason?: string;
    /** 정정돼 이 주문을 잇는 새 주문(`REPLACED`일 때). 증권사가 말하지 않으면 없다. */
    replacedBy?: Replacement;
}
/** 증권사가 새 번호로 이은 주문. */
export interface Replacement {
    orderId: string;
    quantity: number;
    limitPrice: number;
}

// 보유 종목 정규화 (string → number) — 이름과 달리 모든 브로커 구현체가 이 모양으로 돌려준다
export interface TossHolding {
    symbol: string;
    quantity: number;
    avgPrice: number;
    currentPrice: number;
    pnl: number;
    marketCountry: string;
    currency: string;
}

// OAuth2 토큰 응답 (표준 형식)
export interface OAuth2TokenResponse {
    access_token: string;
    token_type: 'Bearer';
    expires_in: number | string; // 메리츠는 스펙상 문자열
}

// 브로커 주문 목록의 한 건 — reconcile이 id 없는 주문을 종목·방향·수량·시각으로 맞춰 보고, 앱 밖에서 판 주식을 찾을 때
// 쓴다. 증권사 앱에서 낸 주문도 들어 있다(2026-12-23 토스 · 메리츠 실계좌에서 확인).
export interface BrokerOrderSummary {
    orderId: string;
    symbol: string;
    side: OrderSide;
    quantity: number;
    /** 지정가. 시장가 주문이거나 못 읽었으면 null. */
    limitPrice: number | null;
    /** 체결된 수량. 못 읽었으면 0이다(체결이 없는 것으로 본다). */
    filledQuantity: number;
    avgFilledPrice: number | null;
    status: TossOrderStatus;
    orderedAt: Date;
    /** 체결 시각. 체결이 없거나 못 읽었으면 null. */
    filledAt: Date | null;
    /** 정정으로 생긴 주문. 봇은 정정하지 않으므로 봇의 주문일 수 없다. */
    amended?: boolean;
}

/**
 * 주문 방식. 이 앱은 지정가와 시장가만 낸다. 나머지는 증권사 앱에서 낸 것이다: 장 시작(`LOO` 지정가, `MOO` 시장가), 장 마감(`LOC`, `MOC`),
 * 나눠 내기(`VWAP`, `TWAP`).
 */
export type OpenOrderType =
    | 'limit'
    | 'market'
    | 'LOO'
    | 'LOC'
    | 'MOO'
    | 'MOC'
    | 'VWAP'
    | 'TWAP'
    | 'other';

/**
 * 지금 증권사에 걸려 있는 주문 한 건(`listOpenOrders`). 종목을 가리지 않고, 이 앱이 낸 것과 증권사 앱에서 낸 것이 섞여 있다.
 */
export interface OpenOrder {
    orderId: string;
    symbol: string;
    side: OrderSide;
    type: OpenOrderType;
    /** 체결된 것 + 걸려 있는 것. */
    quantity: number;
    filledQuantity: number;
    /** 가격을 정하지 않은 주문이면 null. */
    limitPrice: number | null;
    /** 못 읽었으면 null. */
    orderedAt: Date | null;
    /** 정정으로 생긴 주문이면 그 앞의 주문 번호. 증권사가 말하지 않으면 없다. */
    amendOf?: string;
}

/** 증권사에 맡겨 두면 정한 날에 증권사가 주문으로 내는 예약주문. 아직 주문이 아니라 주문 번호가 없다. */
export interface ReservedOrder {
    id: string;
    symbol: string;
    side: OrderSide;
    type: OpenOrderType;
    quantity: number;
    filledQuantity: number;
    /** 가격을 정하지 않은 주문이면 null. */
    limitPrice: number | null;
    /** 주문이 나가는 첫날과 마지막 날(`YYYY-MM-DD`). */
    from: string;
    to: string;
    /** 그날 언제 나가는가. 모르면 null. */
    at: 'open' | 'open+30' | 'close-10' | 'close-30' | null;
}

/** 호가 한 줄. */
export interface OrderbookLevel {
    price: number;
    quantity: number;
}

/** 호가창. 두 목록 모두 지금 가격에 가까운 쪽이 먼저다(매도는 싼 순, 매수는 비싼 순). */
export interface Orderbook {
    asks: OrderbookLevel[];
    bids: OrderbookLevel[];
}

/**
 * 요청은 보냈는데 브로커가 받았는지 모른다(시간 초과, 5xx, 읽을 수 없는 응답). 거절로 다루면 안 된다 — 이미 적용됐을 수
 * 있다.
 */
export class UnknownOutcomeError extends Error {
    override name = 'UnknownOutcomeError';
}

/** 증권사의 어느 목록에도 그 번호의 주문이 없다. 조회에 실패한 것(시간 초과, 5xx)과 다르다. */
export class OrderNotFoundError extends Error {
    override name = 'OrderNotFoundError';
}

/**
 * 브로커 추상체. 구현체는 `toss/`·`meritz/`이고 `broker.ts`가 `BROKER` env로 고른다.
 * 계약(값을 못 읽을 때 throw / null / 0 중 무엇인지)은 `toss/`의 각 함수 주석이 기준이다.
 */
/** 정규장의 시세. 정규장이 닫혀 있으면 마지막 정규장의 것이다. 시간외 체결은 섞지 않는다. 못 읽은 값은 null이다. */
export interface RegularQuote {
    price: number;
    /** 그 장이 견주는 전일 종가. */
    previousClose: number | null;
    open: number | null;
    dayHigh: number | null;
    dayLow: number | null;
    volume: number | null;
    /** 마지막 체결의 시각(epoch ms). 끝난 장의 것이면 그 장의 마감이다. */
    at: number;
}

export interface Broker {
    /** `limitPrice`가 있으면 지정가(당일 유효), 없으면 시장가. 지정가는 바로 체결되지 않으면 `pending`으로 돌아온다. */
    executeBuyOrder(
        symbol: string,
        quantity: number,
        clientOrderId?: string,
        limitPrice?: number,
    ): Promise<OrderOutcome>;
    executeSellOrder(
        symbol: string,
        quantity: number,
        clientOrderId?: string,
        limitPrice?: number,
    ): Promise<OrderOutcome>;
    /**
     * 미체결 지정가 주문의 **가격만** 바꾼다. 브로커는 원주문을 닫고 남은 수량으로 새 주문을 만든다: 돌려주는 id는
     * 새 주문의 것이다. 정정은 접수됐는데 새 id를 알 수 없으면 빈 문자열이다(추측하지 않는다). 접수되지 않은 것이
     * 확실하면 throw, 접수됐는지 모르면 `UnknownOutcomeError`를 throw한다.
     */
    modifyOrder(orderId: string, limitPrice: number, side: OrderSide): Promise<{ orderId: string }>;
    /** 호가창. 이 계좌로 볼 수 없으면(가상 계좌, 시세 권한 없음) `null`. */
    getOrderbook(symbol: string): Promise<Orderbook | null>;
    /**
     * 정규장 밖의 그 장(`session`)에서 지금 거래되는 가격. 아직 체결이 없거나 앞 장의 가격이면 `null`, 이 계좌가 그 장의
     * 시세를 아예 주지 않으면 `undefined`다. 묵은 가격을 지금 가격이라고 돌려주지 않는다. 조회 실패는 throw한다.
     */
    getExtendedPrice(
        symbol: string,
        session: SessionWindow,
    ): Promise<ExtendedPrice | null | undefined>;
    /**
     * 정규장의 시세. 개장했는데 오늘 체결이 아직 없으면 앞 장의 것이다(`at`이 앞 장의 마감이다). 그런 종목이 없거나, 마지막 장의 것이
     * 없거나, 이 계좌가 시세를 주지 않으면(가상 계좌) `null`이다. 조회 실패는 throw한다.
     */
    getRegularQuote(symbol: string): Promise<RegularQuote | null>;
    /** 종목 이름. 모르면 `null`, 조회 실패는 throw. */
    getStockName(symbol: string): Promise<string | null>;
    /** 없는 주문이면 `OrderNotFoundError`, 그 밖의 조회 실패도 throw. */
    getOrder(orderId: string): Promise<OrderDetail>;
    listBrokerOrders(symbol: string, fromKst: string, toKst: string): Promise<BrokerOrderSummary[]>;
    /** 지금 걸려 있는 미국 주식 주문 모두. 증권사 앱에서 낸 것도 있다. 조회 실패는 throw. */
    listOpenOrders(): Promise<OpenOrder[]>;
    /** 증권사에 맡겨 둔, 아직 나가지 않은 예약주문. 그것을 알려 주지 않는 증권사면 빈 목록이다. 조회 실패는 throw. */
    listReservedOrders(): Promise<ReservedOrder[]>;
    /** 받지 않은 것이 확실하면 throw, 접수됐는지 모르면 `UnknownOutcomeError`를 throw한다. */
    cancelOrder(orderId: string): Promise<void>;
    getHoldings(): Promise<TossHolding[]>;
    getBuyingPower(currency: 'USD' | 'KRW'): Promise<number>;
    getSellableQuantity(symbol: string): Promise<number | null>;
    isUsMarketOpen(etDate: string): Promise<boolean>;
}
