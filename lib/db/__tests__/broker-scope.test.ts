import { describe, expect, it } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { brokerScope } from '../broker-scope';
import { positions } from '../schema';
import { runWithBroker } from '../../broker-context';

describe('brokerScope', () => {
    it('컨텍스트 밖이면 조건이 없다 — 대시보드 조회는 전 계좌를 본다', () => {
        expect(brokerScope(positions.broker)).toBeUndefined();
    });

    it('컨텍스트 안이면 그 계좌 조건을 낸다', () => {
        const cond = runWithBroker('meritz', () => brokerScope(positions.broker))!;
        const { sql, params } = new PgDialect().sqlToQuery(cond);
        expect(sql).toBe('"positions"."broker" = $1');
        expect(params).toEqual(['meritz']);
    });
});
