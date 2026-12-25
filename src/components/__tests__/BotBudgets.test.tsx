import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BotBudgets, type BudgetAccount } from '../BotBudgets';
import { api, ApiError } from '@/lib/api';

vi.mock('@/lib/api', async (orig) => ({
    ...(await orig<typeof import('@/lib/api')>()),
    api: { updateConfig: vi.fn() },
}));
const mocked = vi.mocked(api);
const onMessage = vi.fn();

const account = (over: Partial<BudgetAccount> = {}): BudgetAccount => ({
    broker: 'meritz',
    saved: 5000,
    limit: 5000,
    realized: 0,
    invested: 0,
    cash: 9000,
    ...over,
});
const toss = account({ broker: 'toss', saved: null, limit: null, cash: 4000 });
type Props = Parameters<typeof BotBudgets>[0];
function renderBudgets(accounts: BudgetAccount[] = [toss, account()], over: Partial<Props> = {}) {
    const client = new QueryClient();
    const invalidate = vi.spyOn(client, 'invalidateQueries');
    const card = (shown: BudgetAccount[]) => (
        <QueryClientProvider client={client}>
            <BotBudgets
                accounts={shown}
                only={{ etf: true, lev: true }}
                onMessage={onMessage}
                {...over}
            />
        </QueryClientProvider>
    );
    const { rerender } = render(card(accounts));
    return { invalidate, show: (next: BudgetAccount[]) => rerender(card(next)) };
}
const field = (name: string) => screen.getByRole('textbox', { name });
const type = (name: string, value: string) => fireEvent.change(field(name), { target: { value } });
const save = () => screen.queryByRole('button', { name: '저장' });
/** 그 계좌의 칸 아래에 적힌 말. */
const noteOf = (name: string) => {
    const id = field(name).getAttribute('aria-describedby');
    return (id && document.getElementById(id)?.textContent) || '';
};
const sent = () => mocked.updateConfig.mock.calls.map(([body]) => body);
const change = (broker: string, value: number | null) => ({
    type: 'config',
    key: `bot_budget_${broker}`,
    value,
});

beforeEach(() => {
    vi.resetAllMocks();
    mocked.updateConfig.mockResolvedValue({});
});

describe('BotBudgets: 계좌별 봇 예산', () => {
    it('계좌마다 지금 예산과 달러를 보여준다. 저장한 적이 없으면 제한 없음이다', () => {
        renderBudgets();
        expect(field('토스')).toHaveValue('');
        expect(field('토스')).toHaveAttribute('placeholder', '제한 없음');
        expect(field('메리츠')).toHaveValue('5000');
        expect(
            within(field('토스').closest('li')!).getByText('현금 $4,000.00'),
        ).toBeInTheDocument();
        expect(save()).not.toBeInTheDocument();
    });

    it('칸에는 처음 저장한 금액이 아니라 손익을 반영한 지금 금액이 있다', () => {
        renderBudgets([account({ limit: 4700.456, realized: -299.544 })]);
        expect(field('메리츠')).toHaveValue('4700.46');
        expect(noteOf('메리츠')).toBe('$5,000.00에서 손익 -$299.54.');
    });

    it('worst: 예산보다 많이 잃었어도 손익은 잃은 만큼이다', () => {
        renderBudgets([account({ saved: 1000, limit: 0, realized: -1200 })]);
        expect(field('메리츠')).toHaveValue('0');
        expect(noteOf('메리츠')).toMatch(/^\$1,000.00에서 손익 -\$1,200.00. 새로 사지 않습니다./);
    });

    it('상태가 아직 앞의 금액을 말하면 저장된 금액을 그대로 보여준다', () => {
        renderBudgets([account({ saved: 4000, limit: null })]);
        expect(field('메리츠')).toHaveValue('4000');
        expect(noteOf('메리츠')).toBe('');
    });

    describe('저장', () => {
        it('바꾼 계좌만 보낸다', async () => {
            const { invalidate } = renderBudgets();
            type('토스', '3500');
            fireEvent.click(save()!);
            await waitFor(() => expect(save()).not.toBeInTheDocument());
            expect(sent()).toEqual([change('toss', 3500)]);
            expect(invalidate).toHaveBeenCalledWith({
                queryKey: ['status'],
                refetchType: 'active',
            });
            expect(onMessage).toHaveBeenLastCalledWith('설정이 저장되었습니다');
        });

        it('worst: 고쳤다가 되돌린 계좌는 보내지 않는다. 보내면 손익을 처음부터 다시 센다', async () => {
            renderBudgets([toss, account({ limit: 4000 })]);
            type('메리츠', '4500');
            type('메리츠', '4000');
            expect(save()).not.toBeInTheDocument();
            type('토스', '3500');
            fireEvent.click(save()!);
            await waitFor(() => expect(sent()).toEqual([change('toss', 3500)]));
        });

        it('worst: 되돌려 놓은 칸은 그 뒤의 손익을 따라간다. 옛 금액이 남아 함께 저장되지 않는다', () => {
            const { show } = renderBudgets([toss, account()]);
            type('메리츠', '4500');
            type('메리츠', '5000.');
            expect(field('메리츠')).toHaveValue('5000.'); // 적는 중에는 건드리지 않는다.
            fireEvent.blur(field('메리츠'));
            show([toss, account({ limit: 4900, realized: -100 })]);
            expect(field('메리츠')).toHaveValue('4900');
            expect(save()).not.toBeInTheDocument();
        });

        it('worst: 손익으로 0이 된 예산에도 0을 저장할 수 있다. 저장해야 다시 벌어도 사지 않는다', async () => {
            renderBudgets([account({ saved: 1000, limit: 0, realized: -1050 })]);
            expect(save()).not.toBeInTheDocument();
            type('메리츠', '');
            type('메리츠', '0');
            fireEvent.blur(field('메리츠'));
            fireEvent.click(save()!);
            await waitFor(() => expect(sent()).toEqual([change('meritz', 0)]));
        });

        it('이미 0으로 저장돼 있으면 다시 적어도 보내지 않는다', () => {
            renderBudgets([account({ saved: 0, limit: 0 })]);
            type('메리츠', '');
            type('메리츠', '0');
            expect(save()).not.toBeInTheDocument();
        });

        it('줄어든 예산을 처음 금액으로 다시 채울 수 있다', async () => {
            renderBudgets([account({ limit: 4000 })]);
            type('메리츠', '5000');
            fireEvent.click(save()!);
            await waitFor(() => expect(sent()).toEqual([change('meritz', 5000)]));
        });

        it('worst: 비우면 null을 보낸다. 0으로 보내면 봇이 멈춘다', async () => {
            renderBudgets();
            type('메리츠', '');
            fireEvent.click(save()!);
            await waitFor(() => expect(sent()).toEqual([change('meritz', null)]));
        });

        it('worst: 읽지 못하는 글자가 빈칸(제한 없음)으로 저장되지 않는다', () => {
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

        it('저장하는 동안에는 고칠 수 없고, 새 값을 읽을 때까지 적은 금액이 그대로다', async () => {
            const { invalidate } = renderBudgets();
            let read = () => {};
            invalidate.mockImplementation(({ queryKey } = {}) =>
                queryKey?.[0] === 'config'
                    ? new Promise<void>((done) => (read = done))
                    : Promise.resolve(),
            );
            type('메리츠', '4000');
            fireEvent.click(save()!);
            await waitFor(() => expect(invalidate).toHaveBeenCalledWith({ queryKey: ['config'] }));
            // 저장은 됐지만 아직 못 읽었다. 여기서 비우면 앞의 5000이 보인다.
            expect(field('메리츠')).toHaveValue('4000');
            expect(field('메리츠')).toBeDisabled();
            expect(save()).toBeDisabled();
            await act(async () => read());
            await waitFor(() => expect(field('메리츠')).toBeEnabled());
            expect(save()).not.toBeInTheDocument();
        });

        it('worst: 한 계좌만 실패하면 어느 계좌인지 말하고, 저장된 쪽은 다시 보내지 않는다', async () => {
            mocked.updateConfig.mockImplementation(async (body) => {
                if ((body as { key: string }).key === 'bot_budget_meritz') {
                    throw new ApiError(400, '{"error":"DB가 멈췄습니다"}');
                }
                return {};
            });
            renderBudgets();
            type('토스', '3500');
            type('메리츠', '4000');
            fireEvent.click(save()!);
            await waitFor(() =>
                expect(onMessage).toHaveBeenLastCalledWith('오류: 메리츠: DB가 멈췄습니다'),
            );
            expect(field('메리츠')).toHaveValue('4000');
            expect(field('토스')).toHaveValue(''); // 새 값은 설정을 다시 읽어 온다.
            mocked.updateConfig.mockReset().mockResolvedValue({});
            fireEvent.click(save()!);
            await waitFor(() => expect(sent()).toEqual([change('meritz', 4000)]));
        });

        it('취소하면 지금 금액으로 돌아간다', () => {
            renderBudgets();
            type('메리츠', '1');
            fireEvent.click(screen.getByRole('button', { name: '취소' }));
            expect(field('메리츠')).toHaveValue('5000');
            expect(save()).not.toBeInTheDocument();
        });
    });

    describe('무엇을 사는가: 서버처럼 남은 돈으로 본다', () => {
        const note = (over: Partial<BudgetAccount>, props?: Partial<Props>) => {
            renderBudgets([account(over)], props);
            return noteOf('메리츠');
        };
        const lev = (left: string) => `지금 남은 ${left}로는 3배 ETF만 삽니다. 손절이 없습니다.`;
        const etf = (left: string) => `지금 남은 ${left}로는 1배 ETF만 삽니다.`;

        it.each([
            ['넉넉하면 적지 않는다', { saved: 3000, limit: 3000 }, ''],
            ['1배만', { saved: 2999.99, limit: 2999.99 }, etf('$2,999.99')],
            ['1배만', { saved: 1500, limit: 1500 }, etf('$1,500.00')],
            ['3배만', { saved: 1499.99, limit: 1499.99 }, lev('$1,499.99')],
            // 예산은 $2,000이지만 $700어치를 이미 샀다.
            ['산 만큼 뺀다', { saved: 2000, limit: 2000, invested: 700 }, lev('$1,300.00')],
            // 예산이 커도 계좌에 그만큼 없다.
            ['계좌의 달러까지다', { cash: 1200 }, lev('$1,200.00')],
            ['예산이 없어도 같다', { saved: null, limit: null, cash: 812.5 }, lev('$812.50')],
            ['달러를 못 읽었으면 예산으로', { cash: null, invested: 3000 }, etf('$2,000.00')],
            ['둘 다 모르면 말하지 않는다', { saved: null, limit: null, cash: null }, ''],
            [
                '예산만큼 다 샀다',
                { invested: 5200 },
                '이미 $5,200.00어치를 사서 새로 사지 않습니다.',
            ],
            ['계좌에 달러가 없다', { cash: 0 }, '달러가 없어 새로 사지 않습니다.'],
        ])('%s', (_name, over, expected) => {
            expect(note(over)).toBe(expected);
        });

        it('0이면 사지 않는다. 손절과 청산은 계속한다', () => {
            expect(note({ saved: 0, limit: 0 })).toBe(
                '새로 사지 않습니다. 봇이 든 주식의 손절과 청산은 계속합니다.',
            );
        });

        it('적고 있는 금액으로 바로 바뀐다', () => {
            renderBudgets([account({ invested: 700 })]);
            type('메리츠', '2000');
            expect(noteOf('메리츠')).toBe(lev('$1,300.00'));
            type('메리츠', '4000');
            expect(noteOf('메리츠')).toBe('');
        });

        it('현금 구간이 꺼져 있거나 그 묶음이 주문을 내지 않으면 적지 않는다', () => {
            expect(note({ cash: 1000 }, { only: { etf: true, lev: false } })).toBe('');
        });

        it('손익과 함께 적는다', () => {
            expect(note({ saved: 3000, limit: 2700, realized: -300 })).toBe(
                `$3,000.00에서 손익 -$300.00. ${etf('$2,700.00')}`,
            );
        });
    });
});
