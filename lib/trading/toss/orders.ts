import { tossFetch, TossApiError } from './client.js';
import { isWithin, type ExtendedPrice, type SessionWindow } from '../../market-session.js';
import { parseDecimal } from '../../validation.js';
import {
    dateOrNull,
    delay,
    limitPriceText,
    mapStatus,
    positiveOrNull,
    validateOrderInputs,
} from '../_util.js';
import { UnknownOutcomeError } from '../types.js';
import type {
    IssueOrderRequest,
    Orderbook,
    OrderbookLevel,
    OrderOutcome,
    OrderDetail,
    OrderSide,
    TossOrderStatus,
    BrokerOrderSummary,
} from '../types.js';

const POLL_ATTEMPTS = 3;
const POLL_INTERVAL_MS = 1500;

export async function issueOrder(req: IssueOrderRequest): Promise<{ orderId: string }> {
    const res = await tossFetch<{ orderId: string }>('POST', '/api/v1/orders', {
        account: true,
        body: {
            clientOrderId: req.clientOrderId,
            symbol: req.symbol,
            side: req.side,
            orderType: req.orderType,
            quantity: String(req.quantity),
            ...(req.price != null ? { price: limitPriceText(req.price) } : {}),
        },
    });
    return { orderId: res.orderId };
}

interface OrderRaw {
    orderId: string;
    status: TossOrderStatus;
    canceledAt?: string | null;
    execution?: {
        filledQuantity?: string;
        averageFilledPrice?: string | null;
        filledAt?: string | null;
    };
}

export async function getOrder(orderId: string): Promise<OrderDetail> {
    const o = await tossFetch<OrderRaw>('GET', `/api/v1/orders/${orderId}`, { account: true });
    return {
        orderId: o.orderId,
        status: o.status,
        filledQuantity: parseDecimal(o.execution?.filledQuantity, 0),
        // 파싱 실패는 `0`이 아니라 `null`이다. 0은 "체결가가 0원"으로 읽혀 호출부의
        // clean-fill 판정을 통과하고, 그대로 기록되면 매도 전량이 손실로 잡혀 다음 틱에
        // 일일 손실 한도가 터진다(= 전 종목 강제청산). 값이 없으면 없다고 말해야 한다.
        avgFilledPrice: positiveOrNull(o.execution?.averageFilledPrice),
        canceledAt: o.canceledAt ?? null,
    };
}

async function executeOrder(
    side: OrderSide,
    symbol: string,
    quantity: number,
    clientOrderId?: string,
    limitPrice?: number,
): Promise<OrderOutcome> {
    validateOrderInputs(symbol, quantity);
    const coid = clientOrderId ?? crypto.randomUUID();
    if (coid.length > 36 || !/^[a-zA-Z0-9\-_]+$/.test(coid)) {
        throw new Error('clientOrderId must be <=36 chars of [a-zA-Z0-9-_]');
    }

    let orderId: string;
    try {
        ({ orderId } = await issueOrder({
            symbol,
            side,
            orderType: limitPrice == null ? 'MARKET' : 'LIMIT',
            quantity,
            price: limitPrice,
            clientOrderId: coid,
        }));
    } catch (err) {
        // 진짜 비즈니스 거부(잔고부족/장마감/종목제한/잘못된 주문 등)만 terminal 'rejected'.
        // 일시적/모호한 코드(rate-limit, timeout, 멱등성 충돌)는 rethrow → order-tracking 'error' 경로로.
        if (err instanceof TossApiError) {
            const transient =
                err.status === 408 ||
                err.status === 429 ||
                err.code === 'idempotency-key-conflict' ||
                err.code === 'request-in-progress';
            const isAuthError = err.status === 401 || err.status === 403;
            // 진짜 비즈니스 거부만 terminal 'rejected'; 인증/일시 오류는 rethrow → order-tracking 'error'
            if (err.status >= 400 && err.status < 500 && !transient && !isAuthError) {
                return {
                    orderId: '',
                    clientOrderId: coid,
                    status: 'rejected',
                    rejectReason: err.code,
                };
            }
        }
        throw err;
    }

    let last: OrderDetail | null = null;
    // 지정가는 대기하는 것이 보통이다. 바로 체결됐는지, 거절됐는지만 한 번 보고 돌려준다.
    const attempts = limitPrice == null ? POLL_ATTEMPTS : 1;
    for (let i = 0; i < attempts; i++) {
        try {
            last = await getOrder(orderId);
        } catch {
            break; // 폴링 실패는 best-effort — 아래 pending 반환으로 떨어져 reconcile이 확정
        }
        const mapped = mapStatus(last.status, last.filledQuantity);
        if (mapped) {
            return {
                orderId,
                clientOrderId: coid,
                status: mapped,
                filledQuantity: last.filledQuantity,
                avgFilledPrice: last.avgFilledPrice ?? undefined,
            };
        }
        if (i < attempts - 1) await delay(POLL_INTERVAL_MS);
    }

    // 미확정 (PENDING 지속 또는 폴링 실패) — orderId 보존, reconcile이 추후 확정
    return {
        orderId,
        clientOrderId: coid,
        status: 'pending',
        filledQuantity: last?.filledQuantity,
        avgFilledPrice: last?.avgFilledPrice ?? undefined,
    };
}

export function executeBuyOrder(
    symbol: string,
    quantity: number,
    clientOrderId?: string,
    limitPrice?: number,
) {
    return executeOrder('BUY', symbol, quantity, clientOrderId, limitPrice);
}

export function executeSellOrder(
    symbol: string,
    quantity: number,
    clientOrderId?: string,
    limitPrice?: number,
) {
    return executeOrder('SELL', symbol, quantity, clientOrderId, limitPrice);
}

/** 미국 주식은 가격만 정정할 수 있다(수량을 보내면 400). 응답의 id는 새로 발급된 주문의 것이다. */
export async function modifyOrder(
    orderId: string,
    limitPrice: number,
): Promise<{ orderId: string }> {
    const body = { orderType: 'LIMIT', price: limitPriceText(limitPrice) };
    try {
        const res = await tossFetch<{ orderId?: string }>(
            'POST',
            `/api/v1/orders/${orderId}/modify`,
            { account: true, body },
        );
        return { orderId: res.orderId ?? '' };
    } catch (err) {
        // 4xx는 읽고 거절한 것이다. 다음은 우리 요청이 적용됐을 수 있다: 408, 처리 중(`request-in-progress`), 그것을 다시
        // 보냈을 때의 "이미 정정된 주문"(앞의 요청이 정정한 것일 수 있다).
        const refused =
            err instanceof TossApiError &&
            err.status >= 400 &&
            err.status < 500 &&
            err.status !== 408 &&
            !['request-in-progress', 'already-modified'].includes(err.code);
        if (refused) throw err;
        throw new UnknownOutcomeError(err instanceof Error ? err.message : String(err));
    }
}

interface OrderbookRaw {
    asks?: Array<{ price?: string; volume?: string }>;
    bids?: Array<{ price?: string; volume?: string }>;
}

export async function getOrderbook(symbol: string): Promise<Orderbook> {
    const raw = await tossFetch<OrderbookRaw>('GET', '/api/v1/orderbook', { query: { symbol } });
    const levels = (rows: OrderbookRaw['asks']): OrderbookLevel[] =>
        (rows ?? []).flatMap((r) => {
            const price = positiveOrNull(r.price);
            return price == null ? [] : [{ price, quantity: parseDecimal(r.volume, 0) }];
        });
    // 스펙은 매도 "낮은 가격순", 매수 "높은 가격순"이라 하는데 예시는 매도가 높은 순이다. 직접 정렬한다.
    return {
        asks: levels(raw.asks).sort((a, b) => a.price - b.price),
        bids: levels(raw.bids).sort((a, b) => b.price - a.price),
    };
}

interface PriceRaw {
    symbol?: string;
    lastPrice?: string;
    /** 데이터 시각. 체결이 없으면 null. */
    timestamp?: string | null;
}

/** 토스의 현재가는 어느 장의 것인지 말하지 않는다. 시각이 그 장 안에 있을 때만 그 장의 가격이다. 거래량은 주지 않는다. */
export async function getExtendedPrice(
    symbol: string,
    session: SessionWindow,
): Promise<ExtendedPrice | null> {
    const sym = symbol.toUpperCase();
    const rows = await tossFetch<PriceRaw[]>('GET', '/api/v1/prices', { query: { symbols: sym } });
    const row = Array.isArray(rows) ? rows.find((r) => r.symbol === sym) : undefined;
    const price = positiveOrNull(row?.lastPrice);
    const at = Date.parse(row?.timestamp ?? '');
    return price != null && isWithin(at, session) ? { price, volume: null, at } : null;
}

interface OrderListRaw {
    orders?: Array<{
        orderId: string;
        symbol: string;
        side: OrderSide;
        quantity: string;
        status: TossOrderStatus;
        orderedAt: string;
        execution?: OrderRaw['execution'];
    }>;
    nextCursor?: string | null;
    hasNext?: boolean;
}

/** 종료 주문 목록을 넘겨 볼 최대 페이지 수 — 하루 주문은 수십 건이라 넉넉하다. */
const ORDER_LIST_MAX_PAGES = 5;

/**
 * 한 종목의 브로커 주문(진행 중 + 종료)을 KST 날짜 구간으로 조회한다. 목록 응답에는
 * `clientOrderId`가 없어서, 주문 요청이 타임아웃돼 `orderId`를 받지 못한 행을 브로커 쪽 주문과
 * 맞춰 보려면 종목·방향·수량·시각으로 찾아야 한다(reconcile). 조회 실패는 throw한다.
 */
export async function listBrokerOrders(
    symbol: string,
    fromKst: string,
    toKst: string,
): Promise<BrokerOrderSummary[]> {
    const byId = new Map<string, BrokerOrderSummary>();
    const push = (res: OrderListRaw) => {
        for (const o of res.orders ?? []) {
            const orderedAt = new Date(o.orderedAt);
            if (Number.isNaN(orderedAt.getTime())) continue;
            const filledQuantity = parseDecimal(o.execution?.filledQuantity, 0);
            // 두 목록을 읽는 사이에 끝난 주문은 양쪽에 다 있다. 더 체결된 쪽이 나중 것이다.
            if ((byId.get(o.orderId)?.filledQuantity ?? -1) >= filledQuantity) continue;
            byId.set(o.orderId, {
                orderId: o.orderId,
                symbol: o.symbol,
                side: o.side,
                quantity: parseDecimal(o.quantity, NaN),
                filledQuantity,
                avgFilledPrice: positiveOrNull(o.execution?.averageFilledPrice),
                status: o.status,
                orderedAt,
                filledAt: dateOrNull(o.execution?.filledAt),
            });
        }
    };
    push(
        await tossFetch<OrderListRaw>('GET', '/api/v1/orders', {
            account: true,
            query: { status: 'OPEN', symbol },
        }),
    );
    let cursor: string | null | undefined;
    for (let page = 0; ; page++) {
        // 다 못 본 채로 "없다"고 답하면 호출부가 주문을 종료 처리한다 — 잘린 목록은 실패다.
        if (page >= ORDER_LIST_MAX_PAGES) throw new Error('Toss order list: too many pages');
        const res = await tossFetch<OrderListRaw>('GET', '/api/v1/orders', {
            account: true,
            query: {
                status: 'CLOSED',
                symbol,
                from: fromKst,
                to: toKst,
                limit: '100',
                ...(cursor ? { cursor } : {}),
            },
        });
        push(res);
        if (!res.hasNext || !res.nextCursor) break;
        cursor = res.nextCursor;
    }
    return [...byId.values()];
}
