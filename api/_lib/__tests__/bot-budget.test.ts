// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runWithBroker } from '../../../lib/broker-context';
import type { Db } from '../../../lib/db';

const q = vi.hoisted(() => ({ getConfigRow: vi.fn(), getRealizedPnlSince: vi.fn() }));
vi.mock('../../../lib/db/queries', () => q);

import { BOT_BUDGET_KEYS, readBotBudget } from '../bot-budget';

const db = {} as Db;
const savedAt = new Date('2026-12-24T05:00:00Z');
const read = (broker = 'meritz', mode = 'auto') =>
    runWithBroker(broker, () => readBotBudget(db, mode));

beforeEach(() => {
    vi.resetAllMocks();
    q.getRealizedPnlSince.mockResolvedValue(0);
    vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe('readBotBudget: 계좌의 봇 예산', () => {
    it('계좌마다 제 행을 읽는다. 행이 없으면 제한이 없다', async () => {
        q.getConfigRow.mockResolvedValue(null);
        expect(await read('meritz')).toBeNull();
        expect(await read('toss')).toBeNull();
        expect(q.getConfigRow.mock.calls.map(([, key]) => key)).toEqual([
            'bot_budget_meritz',
            'bot_budget_toss',
        ]);
        expect([...BOT_BUDGET_KEYS]).toEqual([
            'bot_budget_toss',
            'bot_budget_meritz',
            'bot_budget_paper',
        ]);
    });

    it('손익은 금액을 저장한 때부터, 그 모드의 것만 센다', async () => {
        q.getConfigRow.mockResolvedValue({ value: 3000, updatedAt: savedAt });
        q.getRealizedPnlSince.mockResolvedValue(-300);
        expect(await read('meritz', 'dry_run')).toEqual({
            usd: 3000,
            realized: -300,
            since: savedAt,
        });
        expect(q.getRealizedPnlSince).toHaveBeenCalledWith(db, 'dry_run', savedAt);
    });

    it('0은 0이다. 제한 없음이 아니다', async () => {
        q.getConfigRow.mockResolvedValue({ value: 0, updatedAt: savedAt });
        expect(await read()).toMatchObject({ usd: 0 });
    });

    it.each([['3000'], [null], [-1], [NaN], [{ usd: 3000 }]])(
        'worst: 읽을 수 없는 값(%j)은 0으로 본다. 제한 없음으로 떨어지면 달러를 전부 쓴다',
        async (value) => {
            q.getConfigRow.mockResolvedValue({ value, updatedAt: savedAt });
            expect(await read()).toMatchObject({ usd: 0 });
            expect(console.error).toHaveBeenCalled();
        },
    );

    it('worst: 조회가 실패하면 던진다. 예산이 있는지 모르는 채로 사면 안 된다', async () => {
        q.getConfigRow.mockRejectedValueOnce(new Error('db down'));
        await expect(read()).rejects.toThrow('db down');
        q.getConfigRow.mockResolvedValue({ value: 3000, updatedAt: savedAt });
        q.getRealizedPnlSince.mockRejectedValue(new Error('db down'));
        await expect(read()).rejects.toThrow('db down');
    });
});
