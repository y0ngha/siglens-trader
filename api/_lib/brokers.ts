import { activeBroker, configuredBrokers, runWithBroker } from '../../lib/broker-context.js';

/** 계좌별 Redis 키(락·하루 한 번 메일). 두 계좌의 런이 같은 키를 다투면 한쪽 계좌가 통째로 건너뛰어진다. */
export const brokerKey = (base: string): string => `${base}:${activeBroker()}`;

/**
 * 크론 핸들러를 설정된 계좌마다 한 번씩, 각자의 계좌 컨텍스트에서 돌린다.
 *
 * **병렬이고 서로 격리된다.** 한 계좌의 throw가 다른 계좌의 청산을 막아서는 안 된다(원칙 7).
 * FMP 호출은 프로세스 전역 세마포어(`lib/data/fmp-http.ts`)가 묶는다.
 *
 * `?broker=<name>`이면 그 계좌만 돌린다 — 스케줄러(`server/app.ts`)는 계좌마다 따로 틱을 건다. 한 틱에 묶으면
 * node-cron의 `noOverlap`이 느린 계좌의 런이 끝날 때까지 **다른 계좌의 다음 틱까지** 버린다(손절 확인이 사라진다).
 *
 * 계좌가 하나면 핸들러의 응답을 그대로 돌려준다. 여럿이면 `{ brokers: { toss: …, meritz: … } }`이고
 * 상태 코드는 그중 가장 나쁜 것이다.
 */
export function perBroker(
    handler: (req: Request) => Promise<Response>,
): (req: Request) => Promise<Response> {
    return async (req) => {
        const only = new URL(req.url, 'http://localhost').searchParams.get('broker');
        const names = only ? configuredBrokers().filter((n) => n === only) : configuredBrokers();
        if (names.length === 0) {
            return Response.json({ error: `설정되지 않은 계좌입니다: ${only}` }, { status: 400 });
        }
        if (names.length === 1) return runWithBroker(names[0], () => handler(req));

        const results = await Promise.all(
            names.map(async (name) => {
                try {
                    const res = await runWithBroker(name, () => handler(req));
                    return { name, status: res.status, body: await res.json().catch(() => null) };
                } catch (err) {
                    console.error(`[cron:${name}] failed`, err);
                    return { name, status: 500, body: { error: String(err) } };
                }
            }),
        );
        return Response.json(
            { brokers: Object.fromEntries(results.map((r) => [r.name, r.body])) },
            { status: Math.max(...results.map((r) => r.status)) },
        );
    };
}
