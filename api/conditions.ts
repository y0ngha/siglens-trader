import { isEtRegularSessionOpen, minutesUntilUsMarketClose } from '@y0ngha/siglens-core';
import { getDb } from './_lib/db.js';
import { isAuthenticated } from './_lib/auth.js';
import {
    CONDITIONS,
    getActiveConditionalOrders,
    getRecentConditionalOrders,
    insertConditionalOrder,
    resolveConditionalOrder,
    type Condition,
} from '../lib/db/conditional-orders.js';
import { configuredBrokers, runWithBroker } from '../lib/broker-context.js';
import { etDayStart, etMinutesOfDay } from '../lib/analysis/daily-bars.js';

/**
 * 조건 주문 — "가격이 이 값에 닿으면" 또는 "장 마감 직전에" 시장가로 내는 **수동 주문**의 예약.
 *
 * 조건은 서버가 본다(`cron/conditions.ts`, 정규장 중 1분마다) — 화면을 닫아도 유효하다. 조건이 맞으면 매매 화면의
 * 주문과 같은 함수(`submitManualOrder`)로 나가므로 같은 규칙을 탄다: 봇의 주식은 팔지 않고, 봇의 장부에 닿지 않고,
 * `trading_mode`·킬 스위치와 무관하다(가상 계좌가 아니면 실제 주문이다).
 */
const SYMBOL = /^[A-Z][A-Z0-9.-]{0,9}$/;
const MAX_QUANTITY = 100_000;
const MAX_PRICE = 1_000_000;
/** 걸어 둘 수 있는 조건 수 — 조건마다 1분에 한 번 시세를 읽는다. */
export const MAX_ACTIVE_CONDITIONS = 20;
/** 장마감 주문이 나가는 창 — 마감까지 이 분 이하로 남으면 낸다. */
export const AT_CLOSE_MINUTES = 5;
const DAY_MS = 86_400_000;
const VALID_DAYS = [1, 30];
/** 화면이 만든 묶음 번호(UUID). 손절과 익절을 한 짝으로 묶는다. */
const GROUP_ID = /^[a-z0-9-]{8,40}$/;

const json = (body: unknown, status = 200) => Response.json(body, { status });

async function create(body: Record<string, unknown>): Promise<Response> {
    const db = getDb();
    const { broker, side, quantity, condition, triggerPrice } = body;
    const symbol = typeof body.symbol === 'string' ? body.symbol.trim().toUpperCase() : '';
    if (typeof broker !== 'string' || !(configuredBrokers() as string[]).includes(broker)) {
        return json({ error: '설정되지 않은 계좌입니다.' }, 400);
    }
    if (!SYMBOL.test(symbol)) return json({ error: '종목을 확인하세요.' }, 400);
    if (side !== 'buy' && side !== 'sell') return json({ error: 'side는 buy 또는 sell' }, 400);
    if (
        typeof quantity !== 'number' ||
        !Number.isInteger(quantity) ||
        quantity <= 0 ||
        quantity > MAX_QUANTITY
    ) {
        return json({ error: '수량은 1 이상의 정수여야 합니다.' }, 400);
    }
    if (typeof condition !== 'string' || !(CONDITIONS as readonly string[]).includes(condition)) {
        return json({ error: '조건을 확인하세요.' }, 400);
    }
    const atClose = condition === 'at_close';
    if (
        !atClose &&
        (typeof triggerPrice !== 'number' ||
            !Number.isFinite(triggerPrice) ||
            triggerPrice <= 0 ||
            triggerPrice > MAX_PRICE)
    ) {
        return json({ error: '조건 가격을 확인하세요.' }, 400);
    }
    const groupId = body.groupId ?? null;
    if (groupId !== null && (typeof groupId !== 'string' || !GROUP_ID.test(groupId))) {
        return json({ error: '묶음 번호를 확인하세요.' }, 400);
    }
    // 짝 조건은 매도 가격 조건(손절, 익절)만 묶는다.
    if (groupId !== null && (side !== 'sell' || atClose)) {
        return json({ error: '짝 조건은 매도 가격 조건만 묶을 수 있습니다.' }, 400);
    }
    const validDays = body.validDays ?? 1;
    if (!atClose && !VALID_DAYS.includes(validDays as number)) {
        return json({ error: '유효 기간은 오늘 또는 30일입니다.' }, 400);
    }

    const now = new Date();
    const today = atClose || validDays === 1;
    // 오늘만 유효한 조건은 오늘 장이 열려 있어야 한다 — 닫힌 뒤에 걸면 한 번도 보지 못하고 만료된다.
    if (today && !isEtRegularSessionOpen(now)) {
        return json(
            {
                error: atClose
                    ? '장마감 주문은 미국 정규장 중에만 걸 수 있습니다.'
                    : '오늘만 유효한 조건은 미국 정규장 중에만 걸 수 있습니다. 30일을 고르세요.',
            },
            409,
        );
    }
    if (atClose && minutesUntilUsMarketClose(now, etMinutesOfDay(now)) <= AT_CLOSE_MINUTES) {
        return json({ error: '마감이 임박했습니다. 지금 시장가로 내세요.' }, 409);
    }
    if ((await getActiveConditionalOrders(db)).length >= MAX_ACTIVE_CONDITIONS) {
        return json({ error: `조건 주문은 ${MAX_ACTIVE_CONDITIONS}개까지 걸 수 있습니다.` }, 409);
    }

    const order = await runWithBroker(broker, () =>
        insertConditionalOrder(db, {
            symbol,
            side,
            quantity,
            condition: condition as Condition,
            triggerPrice: atClose ? null : (triggerPrice as number),
            groupId: groupId as string | null,
            // 오늘만: 오늘(ET) 자정까지. 30일: 지금부터 30일.
            expiresAt: today
                ? new Date(etDayStart(now).getTime() + DAY_MS)
                : new Date(now.getTime() + 30 * DAY_MS),
        }),
    );
    return json({ order });
}

async function handler(req: Request): Promise<Response> {
    if (!(await isAuthenticated(req))) return new Response('Forbidden', { status: 403 });
    if (req.method === 'GET') return json(await getRecentConditionalOrders(getDb()));
    if (req.method !== 'POST') return new Response(null, { status: 405 });

    const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body) return json({ error: 'Invalid JSON' }, 400);
    if (body.action !== 'cancel') return create(body);

    if (typeof body.id !== 'number' || !Number.isInteger(body.id)) {
        return json({ error: 'id가 필요합니다' }, 400);
    }
    const canceled = await resolveConditionalOrder(getDb(), body.id, 'canceled');
    // 이미 발동했거나 만료됐다 — 취소됐다고 답하면 운영자는 나간 주문을 모른다.
    if (!canceled) return json({ error: '이미 발동했거나 끝난 조건입니다.' }, 409);
    return json({ order: canceled });
}

export const GET = handler;
export const POST = handler;
