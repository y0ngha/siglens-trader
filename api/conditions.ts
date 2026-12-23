import { isEtRegularSessionOpen } from '@y0ngha/siglens-core';
import { getDb } from './_lib/db.js';
import { isAuthenticated } from './_lib/auth.js';
import { isConditionMet } from './_lib/condition-trigger.js';
import { tradedPrice } from './_lib/extended-price.js';
import { nextSession } from './_lib/session.js';
import { markPrice, splitRefusal } from './_lib/stock-splits.js';
import {
    amendConditionalOrder,
    CONDITIONS,
    getActiveConditionalOrders,
    getConditionalOrder,
    getRecentConditionalOrders,
    insertConditionalOrder,
    resolveConditionalOrder,
    TRIGGER_BASES,
    type Condition,
    type TriggerBasis,
} from '../lib/db/conditional-orders.js';
import { configuredBrokers, runWithBroker } from '../lib/broker-context.js';
import { fetchLivePriceDetail } from '../lib/data/live-price.js';

/**
 * 예약 주문(조건 주문) — 가격이 닿으면, 장이 열리면, 장 마감 직전에 시장가로 내는 **수동 주문**의 예약.
 *
 * 조건은 서버가 본다(`cron/conditions.ts`, 정규장 중 1분마다) — 화면을 닫아도 유효하다. 조건이 맞으면 매매 화면의
 * 주문과 같은 함수(`submitManualOrder`)로 나가므로 같은 규칙을 탄다: 봇의 주식은 팔지 않고, 봇의 장부에 닿지 않고,
 * `trading_mode`·킬 스위치와 무관하다(가상 계좌가 아니면 실제 주문이다).
 */
const SYMBOL = /^[A-Z][A-Z0-9.-]{0,9}$/;
const MAX_QUANTITY = 100_000;
const MAX_PRICE = 1_000_000;
/** 걸어 둘 수 있는 조건 수. 시세는 종목마다 1분에 한 번 읽는다. */
export const MAX_ACTIVE_CONDITIONS = 50;
/** 장마감 주문이 나가는 창 — 마감까지 이 분 이하로 남으면 낸다. */
export const AT_CLOSE_MINUTES = 5;
/** 장시작 주문을 낼 수 있는 시간. 서버가 멈췄다가 한낮에 살아나 "장 시작" 주문을 내면 안 된다. */
const AT_OPEN_MINUTES = 15;
const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
const VALID_DAYS = [1, 30];
const PCT_MIN = -90;
const PCT_MAX = 100;
/** 화면이 만든 묶음 번호(UUID). 손절과 익절을 한 짝으로 묶는다. */
const GROUP_ID = /^[a-z0-9-]{8,40}$/;

const json = (body: unknown, status = 200) => Response.json(body, { status });
const validQuantity = (n: unknown): n is number =>
    typeof n === 'number' && Number.isInteger(n) && n > 0 && n <= MAX_QUANTITY;
const validPrice = (n: unknown): n is number =>
    typeof n === 'number' && Number.isFinite(n) && n > 0 && n <= MAX_PRICE;
/** 0%는 방향이 없다. 소수 둘째 자리까지 본다. */
const validPct = (n: unknown): n is number =>
    typeof n === 'number' &&
    Number.isFinite(n) &&
    n >= PCT_MIN &&
    n <= PCT_MAX &&
    Math.round(n * 100) !== 0;
const round2 = (n: number) => Math.round(n * 100) / 100;
/** 오르면(+) "이상이 되면", 내리면(−) "이하가 되면". */
const directionOf = (pct: number): Condition => (pct > 0 ? 'price_gte' : 'price_lte');

/** 가격 예약의 끝: 30일, 아니면 지금 열려 있는 장이나 다음에 열리는 장의 마감. */
const priceExpiry = (validDays: unknown, now: Date) =>
    validDays === 30 ? new Date(now.getTime() + 30 * DAY_MS) : nextSession(now, 'close');

const BAD_PCT = `비율은 ${PCT_MIN}%에서 ${PCT_MAX}% 사이로 입력하세요(0 제외).`;

async function create(body: Record<string, unknown>): Promise<Response> {
    const db = getDb();
    const { broker, side, quantity, condition, triggerPrice, triggerPct } = body;
    const triggerBasis = body.triggerBasis ?? null;
    const symbol = typeof body.symbol === 'string' ? body.symbol.trim().toUpperCase() : '';
    if (typeof broker !== 'string' || !(configuredBrokers() as string[]).includes(broker)) {
        return json({ error: '설정되지 않은 계좌입니다.' }, 400);
    }
    if (!SYMBOL.test(symbol)) return json({ error: '종목을 확인하세요.' }, 400);
    if (side !== 'buy' && side !== 'sell') return json({ error: '매수나 매도를 고르세요.' }, 400);
    if (!validQuantity(quantity)) return json({ error: '수량은 1 이상의 정수여야 합니다.' }, 400);
    if (typeof condition !== 'string' || !(CONDITIONS as readonly string[]).includes(condition)) {
        return json({ error: '조건을 확인하세요.' }, 400);
    }
    const timed = condition === 'at_open' || condition === 'at_close';
    if (!timed && triggerBasis === null && !validPrice(triggerPrice)) {
        return json({ error: '조건 가격을 확인하세요.' }, 400);
    }
    if (!timed && triggerBasis !== null) {
        if (!(TRIGGER_BASES as readonly unknown[]).includes(triggerBasis)) {
            return json({ error: '기준을 확인하세요.' }, 400);
        }
        if (!validPct(triggerPct)) return json({ error: BAD_PCT }, 400);
        if (condition !== directionOf(triggerPct))
            return json({ error: '조건을 확인하세요.' }, 400);
    }
    const groupId = body.groupId ?? null;
    if (groupId !== null && (typeof groupId !== 'string' || !GROUP_ID.test(groupId))) {
        return json({ error: '묶음 번호를 확인하세요.' }, 400);
    }
    // 짝 조건은 매도 가격 조건(손절, 익절)만 묶는다.
    if (groupId !== null && (side !== 'sell' || timed)) {
        return json({ error: '손절과 익절만 함께 묶을 수 있습니다.' }, 400);
    }
    const validDays = body.validDays ?? 1;
    if (!timed && !VALID_DAYS.includes(validDays as number)) {
        return json({ error: '유효 기간은 당일 또는 30일입니다.' }, 400);
    }

    const now = new Date();
    // "당일"은 지금 열려 있는 장이고, 닫혀 있으면 다음에 열리는 장이다. 한국 낮에 오늘 밤 장을 예약할 수 있다.
    const close = nextSession(now, 'close');
    if (
        condition === 'at_close' &&
        close.getTime() - now.getTime() <= AT_CLOSE_MINUTES * MINUTE_MS
    ) {
        return json({ error: '장 마감이 얼마 남지 않았습니다. 시장가로 주문하세요.' }, 409);
    }
    const expiresAt =
        condition === 'at_open'
            ? new Date(nextSession(now, 'open').getTime() + AT_OPEN_MINUTES * MINUTE_MS)
            : timed
              ? close
              : priceExpiry(validDays, now);
    if ((await getActiveConditionalOrders(db)).length >= MAX_ACTIVE_CONDITIONS) {
        return json({ error: `예약은 ${MAX_ACTIVE_CONDITIONS}개까지 걸 수 있습니다.` }, 409);
    }

    const refusal = await runWithBroker(broker, () => splitRefusal(db, symbol, side, now));
    if (refusal) return json({ error: refusal }, 409);
    const order = await runWithBroker(broker, () =>
        insertConditionalOrder(db, {
            symbol,
            side,
            quantity,
            condition: condition as Condition,
            triggerPrice: timed || triggerBasis !== null ? null : (triggerPrice as number),
            triggerBasis: timed ? null : (triggerBasis as TriggerBasis | null),
            triggerPct: timed || triggerBasis === null ? null : round2(triggerPct as number),
            // 손절과 익절은 늘 묶음 번호를 갖는다. 나중에 반대쪽을 따로 걸어도 짝이 될 수 있다.
            groupId:
                (groupId as string | null) ??
                (side === 'sell' && !timed ? crypto.randomUUID() : null),
            expiresAt,
        }),
    );
    // 밤에 건 예약이 다음 날 분할을 만나도 견줄 가격이 있어야 한다. 못 적어도 예약은 걸렸다.
    await fetchLivePriceDetail(symbol, { log: false })
        .then((quote) => markPrice(db, symbol, quote))
        .catch((err) => console.warn('[conditions] 가격을 적지 못함', symbol, String(err)));
    return json({ order });
}

/** 이미 발동했거나 끝난 예약 — 고쳤다거나 취소했다고 답하면 운영자는 나간 주문을 모른다. */
const tooLate = () => json({ error: '이미 주문이 나갔거나 끝난 예약입니다.' }, 409);

async function amend(id: number, body: Record<string, unknown>): Promise<Response> {
    const db = getDb();
    const { quantity, triggerPrice, triggerPct, validDays, groupId } = body;
    if (quantity === undefined && triggerPrice === undefined && triggerPct === undefined) {
        return json({ error: '바꿀 내용이 없습니다.' }, 400);
    }
    if (quantity !== undefined && !validQuantity(quantity)) {
        return json({ error: '수량은 1 이상의 정수여야 합니다.' }, 400);
    }
    const row = await getConditionalOrder(db, id);
    if (!row) return json({ error: '없는 예약입니다.' }, 404);
    if (row.status !== 'active') return tooLate();
    if (triggerPrice !== undefined && (row.triggerPrice == null || !validPrice(triggerPrice))) {
        return json({ error: '조건 가격을 확인하세요.' }, 400);
    }
    if (triggerPct !== undefined && (row.triggerBasis == null || !validPct(triggerPct))) {
        return json({ error: BAD_PCT }, 400);
    }
    const timed = row.condition === 'at_open' || row.condition === 'at_close';
    if (validDays !== undefined && (timed || !VALID_DAYS.includes(validDays as number))) {
        return json({ error: '유효 기간은 당일 또는 30일입니다.' }, 400);
    }
    if (
        groupId !== undefined &&
        (typeof groupId !== 'string' || !GROUP_ID.test(groupId) || row.side !== 'sell' || timed)
    ) {
        return json({ error: '손절과 익절만 함께 묶을 수 있습니다.' }, 400);
    }
    const now = new Date();
    const refusal = await runWithBroker(row.broker, () =>
        splitRefusal(db, row.symbol, row.side, now),
    );
    if (refusal) return json({ error: refusal }, 409);
    const changes = {
        quantity,
        triggerPrice,
        groupId,
        expiresAt: validDays === undefined ? undefined : priceExpiry(validDays, now),
        // 가격이 없는 예약은 수량이 전부라, 수량만 고쳐도 새로 정한 것이다.
        setAt:
            triggerPrice !== undefined || triggerPct !== undefined || row.triggerPrice == null
                ? now
                : undefined,
        ...(triggerPct === undefined
            ? {}
            : { triggerPct: round2(triggerPct), condition: directionOf(triggerPct) }),
    };
    if (triggerPrice !== undefined || triggerPct !== undefined) {
        // 방향은 그대로라, 현재가 너머로 고치면 1분 안에(장이 닫혀 있으면 열리자마자) 시장가 주문이 나간다. 걸 때처럼
        // 여기서도 막는다.
        const quote = await fetchLivePriceDetail(row.symbol, { log: false }).catch(() => null);
        if (quote?.price == null) {
            return json({ error: '시세를 읽지 못해 수정하지 않았습니다. 다시 시도하세요.' }, 502);
        }
        const next = {
            condition: changes.condition ?? row.condition,
            triggerPrice: triggerPrice === undefined ? row.triggerPrice : String(triggerPrice),
            triggerBasis: row.triggerBasis,
            triggerPct:
                changes.triggerPct === undefined ? row.triggerPct : String(changes.triggerPct),
        };
        const price = await tradedPrice(row.symbol, row.broker, quote.price, now);
        // 시가와 전일 종가는 날마다 다시 정해진다. 장이 끝났으면 지금 아는 것은 지난 장의 기준이다.
        const knowable = row.triggerBasis == null || isEtRegularSessionOpen(now);
        if (knowable && isConditionMet(next, { ...quote, price }, now)) {
            return json(
                { error: '현재가가 이미 그 조건에 맞습니다. 바로 주문하려면 시장가를 쓰세요.' },
                409,
            );
        }
    }
    const order = await amendConditionalOrder(db, id, changes);
    return order ? json({ order }) : tooLate();
}

async function handler(req: Request): Promise<Response> {
    if (!(await isAuthenticated(req))) return new Response('Forbidden', { status: 403 });
    if (req.method === 'GET') return json(await getRecentConditionalOrders(getDb()));
    if (req.method !== 'POST') return new Response(null, { status: 405 });

    const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body) return json({ error: 'Invalid JSON' }, 400);
    if (body.action !== 'cancel' && body.action !== 'amend') return create(body);

    if (typeof body.id !== 'number' || !Number.isInteger(body.id)) {
        return json({ error: 'id가 필요합니다' }, 400);
    }
    if (body.action === 'amend') return amend(body.id, body);
    const canceled = await resolveConditionalOrder(getDb(), body.id, 'canceled');
    return canceled ? json({ order: canceled }) : tooLate();
}

export const GET = handler;
export const POST = handler;
