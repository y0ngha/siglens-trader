import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BotBudgets } from '../BotBudgets';
import { api, ApiError } from '@/lib/api';

vi.mock('@/lib/api', async (orig) => ({
    ...(await orig<typeof import('@/lib/api')>()),
    api: { updateConfig: vi.fn() },
}));
const mocked = vi.mocked(api);
const onMessage = vi.fn();

type Props = Parameters<typeof BotBudgets>[0];
function renderBudgets(over: Partial<Props> = {}) {
    const client = new QueryClient();
    const invalidate = vi.spyOn(client, 'invalidateQueries');
    render(
        <QueryClientProvider client={client}>
            <BotBudgets
                accounts={[
                    { broker: 'toss', saved: null, limit: null, cash: 812.5 },
                    { broker: 'meritz', saved: 5000, limit: 5000, cash: 9000 },
                ]}
                only={{ etf: true, lev: true }}
                onMessage={onMessage}
                {...over}
            />
        </QueryClientProvider>,
    );
    return { invalidate };
}
const field = (name: string) => screen.getByRole('textbox', { name });
const type = (name: string, value: string) => fireEvent.change(field(name), { target: { value } });
const save = () => screen.queryByRole('button', { name: '저장' });
/** 그 계좌의 칸 아래에 적힌 말. */
const noteOf = (name: string) => {
    const id = field(name).getAttribute('aria-describedby');
    return (id && document.getElementById(id)?.textContent) || '';
};

beforeEach(() => {
    vi.resetAllMocks();
    mocked.updateConfig.mockResolvedValue({});
});

describe('BotBudgets: 계좌별 봇 예산', () => {
    it('저장된 금액과 계좌의 달러를 보여준다. 저장한 적이 없으면 제한 없음이다', () => {
        renderBudgets();
        expect(field('토스')).toHaveValue('');
        expect(field('토스')).toHaveAttribute('placeholder', '제한 없음');
        expect(field('메리츠')).toHaveValue('5000');
        const toss = field('토스').closest('li')!;
        expect(within(toss).getByText('현금 $812.50')).toBeInTheDocument();
        expect(save()).not.toBeInTheDocument();
    });

    it('바꾼 계좌만 저장하고, 새 값을 읽은 뒤 적던 것을 지운다', async () => {
        const { invalidate } = renderBudgets();
        type('토스', '4000');
        fireEvent.click(save()!);
        await waitFor(() => expect(save()).not.toBeInTheDocument());
        expect(mocked.updateConfig.mock.calls).toEqual([
            [{ type: 'config', key: 'bot_budget_toss', value: 4000 }],
        ]);
        expect(invalidate).toHaveBeenCalledWith({ queryKey: ['config'] });
        expect(invalidate).toHaveBeenCalledWith({ queryKey: ['status'] });
        expect(onMessage).toHaveBeenLastCalledWith('설정이 저장되었습니다');
    });

    it('worst: 비우면 null을 보낸다. 0으로 보내면 봇이 멈춘다', async () => {
        renderBudgets();
        type('메리츠', '');
        fireEvent.click(save()!);
        await waitFor(() => expect(mocked.updateConfig).toHaveBeenCalled());
        expect(mocked.updateConfig.mock.calls[0]![0]).toEqual({
            type: 'config',
            key: 'bot_budget_meritz',
            value: null,
        });
    });

    it('worst: 읽지 못하는 글자가 빈칸(제한 없음)으로 저장되지 않는다', async () => {
        renderBudgets();
        type('메리츠', '3,000');
        expect(field('메리츠')).toHaveValue('3000');
        type('메리츠', '.');
        expect(noteOf('메리츠')).toBe('숫자를 입력하세요');
        expect(save()).toBeDisabled();
        type('메리츠', '1000001');
        expect(noteOf('메리츠')).toBe('$1,000,000까지 적을 수 있습니다');
        expect(save()).toBeDisabled();
        expect(mocked.updateConfig).not.toHaveBeenCalled();
    });

    it('작은 예산이면 무엇만 사는지, 0이면 사지 않는다고 적는다', () => {
        renderBudgets();
        const noteFor = (value: string) => {
            type('메리츠', value);
            return noteOf('메리츠');
        };
        expect(noteFor('0')).toBe('새로 사지 않습니다. 봇이 든 주식의 손절과 청산은 계속합니다.');
        expect(noteFor('1')).toBe('3배 ETF만 삽니다. 손절이 없습니다.');
        expect(noteFor('1499.99')).toBe('3배 ETF만 삽니다. 손절이 없습니다.');
        expect(noteFor('1500')).toBe('1배 ETF만 삽니다.');
        expect(noteFor('2999.99')).toBe('1배 ETF만 삽니다.');
        expect(noteFor('3000')).toBe('');
        expect(noteFor('')).toBe('');
    });

    it('현금 구간이 꺼져 있거나 그 묶음이 주문을 내지 않으면 그렇게 적지 않는다', () => {
        renderBudgets({ only: { etf: true, lev: false } });
        type('메리츠', '1000');
        expect(noteOf('메리츠')).toBe('');
        type('메리츠', '2000');
        expect(noteOf('메리츠')).toBe('1배 ETF만 삽니다.');
    });

    it('손익이 반영된 지금 예산을 적는다. 무엇만 사는지도 그 금액으로 본다', () => {
        renderBudgets({
            accounts: [{ broker: 'meritz', saved: 3000, limit: 2700, cash: null }],
        });
        expect(noteOf('메리츠')).toBe('손익을 반영해 지금 $2,700.00입니다. 1배 ETF만 삽니다.');
        // 고치는 중이면 새로 적은 금액의 이야기다.
        type('메리츠', '4000');
        expect(noteOf('메리츠')).toBe('');
        expect(screen.queryByText(/^현금/)).not.toBeInTheDocument();
    });

    it('취소하면 저장된 금액으로 돌아간다', () => {
        renderBudgets();
        type('메리츠', '1');
        fireEvent.click(screen.getByRole('button', { name: '취소' }));
        expect(field('메리츠')).toHaveValue('5000');
        expect(save()).not.toBeInTheDocument();
    });

    it('worst: 저장에 실패하면 적은 금액을 두고 서버의 말을 알린다', async () => {
        mocked.updateConfig.mockRejectedValue(new ApiError(400, '{"error":"DB가 멈췄습니다"}'));
        renderBudgets();
        type('메리츠', '4000');
        fireEvent.click(save()!);
        await waitFor(() => expect(onMessage).toHaveBeenLastCalledWith('오류: DB가 멈췄습니다'));
        expect(field('메리츠')).toHaveValue('4000');
        expect(save()).toBeEnabled();
    });
});
