import { afterEach, describe, expect, it, vi } from 'vitest';
import { brokerKey, perBroker } from '../brokers';
import { currentBroker, runWithBroker } from '../../../lib/broker-context';

const req = new Request('http://localhost/api/cron/execute');

afterEach(() => {
    delete process.env.BROKER;
    vi.restoreAllMocks();
});

describe('brokerKey', () => {
    it('지금 계좌를 키 끝에 붙인다', () => {
        expect(brokerKey('cron:execute:lock')).toBe('cron:execute:lock:toss');
        expect(runWithBroker('meritz', () => brokerKey('mail:x:2026-12-22'))).toBe(
            'mail:x:2026-12-22:meritz',
        );
    });
});

describe('perBroker', () => {
    it('계좌가 하나면 핸들러 응답을 그대로 돌려주고, 그 계좌 컨텍스트에서 돈다', async () => {
        process.env.BROKER = 'meritz';
        const res = await perBroker(async () =>
            Response.json({ broker: currentBroker() }, { status: 201 }),
        )(req);
        expect(res.status).toBe(201);
        expect(await res.json()).toEqual({ broker: 'meritz' });
    });

    it('계좌가 여럿이면 각자의 컨텍스트에서 한 번씩 돌고 결과를 계좌별로 묶는다', async () => {
        process.env.BROKER = 'toss,meritz';
        const handler = vi.fn(async () => Response.json({ ran: currentBroker() }));
        const res = await perBroker(handler)(req);
        expect(handler).toHaveBeenCalledTimes(2);
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({
            brokers: { toss: { ran: 'toss' }, meritz: { ran: 'meritz' } },
        });
    });

    it('?broker= 이면 그 계좌만 돌리고 응답을 그대로 돌려준다 — 스케줄러가 계좌별로 틱을 건다', async () => {
        process.env.BROKER = 'toss,meritz';
        const handler = vi.fn(async () => Response.json({ ran: currentBroker() }));
        const res = await perBroker(handler)(
            new Request('http://localhost/api/cron/execute?broker=meritz'),
        );
        expect(handler).toHaveBeenCalledTimes(1);
        expect(await res.json()).toEqual({ ran: 'meritz' });
    });

    it('edge: 설정에 없는 계좌는 400이고 핸들러를 부르지 않는다', async () => {
        process.env.BROKER = 'toss';
        const handler = vi.fn(async () => Response.json({}));
        const res = await perBroker(handler)(
            new Request('http://localhost/api/cron/execute?broker=meritz'),
        );
        expect(res.status).toBe(400);
        expect(handler).not.toHaveBeenCalled();
    });

    it('병렬이다 — 느린 계좌가 다른 계좌를 기다리게 하지 않는다', async () => {
        process.env.BROKER = 'toss,meritz';
        const order: string[] = [];
        let releaseToss!: () => void;
        const tossGate = new Promise<void>((r) => (releaseToss = r));
        const pending = perBroker(async () => {
            const name = currentBroker()!;
            if (name === 'toss') await tossGate;
            order.push(name);
            return Response.json({});
        })(req);
        await vi.waitFor(() => expect(order).toEqual(['meritz']));
        releaseToss();
        await pending;
        expect(order).toEqual(['meritz', 'toss']);
    });

    it('worst: 한 계좌가 던져도 다른 계좌는 끝까지 돈다 — 상태 코드는 가장 나쁜 것', async () => {
        process.env.BROKER = 'toss,meritz';
        vi.spyOn(console, 'error').mockImplementation(() => {});
        const res = await perBroker(async () => {
            if (currentBroker() === 'toss') throw new Error('toss down');
            return Response.json({ ok: true });
        })(req);
        expect(res.status).toBe(500);
        expect(await res.json()).toEqual({
            brokers: { toss: { error: 'Error: toss down' }, meritz: { ok: true } },
        });
    });

    it('edge: 본문이 JSON이 아닌 응답(401 텍스트)은 null로 담고 상태 코드는 살린다', async () => {
        process.env.BROKER = 'toss,meritz';
        const res = await perBroker(async () => new Response('Unauthorized', { status: 401 }))(req);
        expect(res.status).toBe(401);
        expect(await res.json()).toEqual({ brokers: { toss: null, meritz: null } });
    });

    it('worst: 모르는 계좌 이름이면 아무 계좌도 돌리지 않고 throw', async () => {
        process.env.BROKER = 'toss,nope';
        const handler = vi.fn();
        await expect(perBroker(handler)(req)).rejects.toThrow('Unknown BROKER "nope"');
        expect(handler).not.toHaveBeenCalled();
    });
});
