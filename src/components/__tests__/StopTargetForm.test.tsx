import { render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StopTargetForm } from '../StopTargetForm';
import { api, ApiError, type ConditionalOrder } from '@/lib/api';
import { EMPTY_EXIT, shortDate, withExitPrice, type ExitDraft } from '@/lib/trade';
import { humanUser } from '@/test-utils/human-user';

vi.mock('lightweight-charts', () => ({}));

vi.mock('@/lib/api', async (orig) => {
    const real = await orig<typeof import('@/lib/api')>();
    return { ...real, api: { createCondition: vi.fn(), amendCondition: vi.fn() } };
});
const mockedApi = vi.mocked(api);

/** 걸고 나면 부모가 접고, 이 문장을 보여준다. */
const onDone = vi.fn();
type Props = Omit<Parameters<typeof StopTargetForm>[0], 'draft' | 'onDraft' | 'onDone'>;
/** 적은 것은 부모가 들고 있다. */
function Harness({ first = EMPTY_EXIT, ...props }: Props & { first?: ExitDraft }) {
    const [draft, setDraft] = useState(first);
    return <StopTargetForm {...props} draft={draft} onDraft={setDraft} onDone={onDone} />;
}
function renderForm(over: Partial<Props> & { first?: ExitDraft } = {}) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidate = vi.spyOn(client, 'invalidateQueries');
    const props = {
        broker: 'toss',
        symbol: 'AAPL',
        avgPrice: 100,
        price: 104,
        maxQuantity: 3,
        exits: [],
        levels: [],
        ...over,
    };
    const view = render(
        <QueryClientProvider client={client}>
            <Harness {...props} />
        </QueryClientProvider>,
    );
    const rerender = (next: Partial<Props>) =>
        view.rerender(
            <QueryClientProvider client={client}>
                <Harness {...props} {...next} />
            </QueryClientProvider>,
        );
    return { invalidate, rerender };
}
const submitButton = () =>
    screen.getByRole('button', { name: /걸기|바꾸기|정하세요|바꾼 것이 없|거는 중/ });

afterEach(() => vi.useRealTimers());
beforeEach(() => {
    vi.resetAllMocks();
    mockedApi.createCondition.mockResolvedValue({ order: {} as never });
    mockedApi.amendCondition.mockResolvedValue({ order: {} as never });
});

describe('StopTargetForm', () => {
    it('평단 대비 %: 버튼으로 고르면 가격을 보여주고, 두 번 눌러 손절과 익절을 한 짝으로 건다', async () => {
        const user = humanUser();
        const { invalidate } = renderForm();
        expect(submitButton()).toBeDisabled();
        expect(submitButton()).toHaveTextContent('손절이나 익절을 정하세요');

        await user.click(screen.getByRole('button', { name: '-5%' }));
        await user.click(screen.getByRole('button', { name: '+10%' }));
        expect(screen.getByText('$95.00')).toBeInTheDocument();
        expect(screen.getByText('$110.00')).toBeInTheDocument();

        await user.click(submitButton());
        // 첫 누름은 확인 단계다. 아직 아무것도 걸리지 않았다.
        expect(mockedApi.createCondition).not.toHaveBeenCalled();
        expect(submitButton()).toHaveTextContent(
            '한 번 더 누르면 3주 손절 $95.00, 익절 $110.00 걸기',
        );
        await user.click(submitButton());

        await waitFor(() => expect(mockedApi.createCondition).toHaveBeenCalledTimes(2));
        const [stop, target] = mockedApi.createCondition.mock.calls.map((c) => c[0]);
        expect(stop).toMatchObject({
            broker: 'toss',
            symbol: 'AAPL',
            side: 'sell',
            quantity: 3,
            validDays: 30,
            condition: 'price_lte',
            triggerPrice: 95,
        });
        expect(target).toMatchObject({ condition: 'price_gte', triggerPrice: 110, quantity: 3 });
        // 둘은 같은 묶음이다: 하나가 나가면 서버가 나머지를 취소한다.
        expect(stop.groupId).toMatch(/^[a-z0-9-]{8,40}$/);
        expect(target.groupId).toBe(stop.groupId);
        await waitFor(() =>
            expect(onDone).toHaveBeenCalledWith(
                expect.stringContaining('걸었습니다. AAPL 3주, 손절 $95.00, 익절 $110.00.'),
            ),
        );
        expect(invalidate).toHaveBeenCalledWith({ queryKey: ['conditions'] });
    });

    it('worst: 확인하는 사이 평단이 바뀌면 다시 확인받는다. %로 적은 손절의 가격이 달라진다', async () => {
        const user = humanUser();
        const { rerender } = renderForm();
        await user.click(screen.getByRole('button', { name: '-10%' }));
        await user.click(submitButton());
        expect(submitButton()).toHaveTextContent('한 번 더 누르면 3주 손절 $90.00 걸기');
        rerender({ avgPrice: 90, blended: true });
        expect(submitButton()).toHaveTextContent(/^3주 손절 \$81\.00 걸기$/);
        expect(screen.getByRole('radio', { name: '봇 포함 평단 대비 %' })).toBeChecked();
        expect(mockedApi.createCondition).not.toHaveBeenCalled();
    });

    it('worst: 하나만 걸린 뒤 다시 누르면 나머지만 건다. 걸린 손절이 두 개가 되면 정한 것의 두 배가 팔린다', async () => {
        const user = humanUser();
        mockedApi.createCondition
            .mockResolvedValueOnce({ order: {} as never })
            .mockRejectedValueOnce(new ApiError(409, JSON.stringify({ error: '한도 초과' })));
        renderForm({ maxQuantity: 4 });
        await user.click(screen.getByRole('button', { name: '절반' }));
        await user.click(screen.getByRole('button', { name: '-5%' }));
        await user.click(screen.getByRole('button', { name: '+10%' }));
        await user.click(submitButton());
        await user.click(submitButton());
        expect(await screen.findByRole('alert')).toHaveTextContent(
            '손절만 걸렸습니다. 나머지는 실패했습니다: 한도 초과',
        );
        expect(submitButton()).toHaveTextContent(/^2주 익절 \$110\.00 걸기$/);
        await user.click(submitButton());
        await user.click(submitButton());
        await waitFor(() => expect(onDone).toHaveBeenCalled());
        expect(mockedApi.createCondition.mock.calls.map(([c]) => c.condition)).toEqual([
            'price_lte',
            'price_gte',
            'price_gte',
        ]);
    });

    it('언제까지인지와 정규장에서만 나간다는 것을 적는다', () => {
        renderForm();
        expect(
            screen.getByText(
                `${shortDate(Date.now() + 30 * 86_400_000)}까지, 정규장에서만 나갑니다.`,
            ),
        ).toBeInTheDocument();
    });

    it('하나만 걸 수도 있다. 나중에 반대쪽과 짝이 될 수 있게 묶음 번호는 갖는다', async () => {
        const user = humanUser();
        renderForm();
        await user.type(screen.getByRole('textbox', { name: '손절 퍼센트' }), '2.5');
        await user.clear(screen.getByRole('textbox', { name: '손절, 익절 수량' }));
        await user.type(screen.getByRole('textbox', { name: '손절, 익절 수량' }), '2');
        await user.click(submitButton());
        await user.click(submitButton());
        await waitFor(() => expect(mockedApi.createCondition).toHaveBeenCalledTimes(1));
        const sent = mockedApi.createCondition.mock.calls[0][0];
        expect(sent).toMatchObject({ condition: 'price_lte', triggerPrice: 97.5, quantity: 2 });
        expect(sent.groupId).toMatch(/^[a-z0-9-]{8,40}$/);
        await waitFor(() =>
            expect(onDone).toHaveBeenCalledWith(
                expect.stringContaining('걸었습니다. AAPL 2주, 손절 $97.50.'),
            ),
        );
    });

    it('가격: 적은 가격 그대로 건다. 기준을 바꾸면 입력이 지워진다', async () => {
        const user = humanUser();
        renderForm();
        await user.type(screen.getByRole('textbox', { name: '익절 퍼센트' }), '10');
        await user.click(screen.getByRole('radio', { name: '가격' }));
        expect(screen.queryByRole('button', { name: '+10%' })).not.toBeInTheDocument();
        expect(screen.getByRole('textbox', { name: '익절 가격' })).toHaveValue('');
        // 글자는 받지 않는다.
        await user.type(screen.getByRole('textbox', { name: '익절 가격' }), '12x3.4');
        await user.click(submitButton());
        await user.click(submitButton());
        await waitFor(() => expect(mockedApi.createCondition).toHaveBeenCalledTimes(1));
        expect(mockedApi.createCondition.mock.calls[0][0]).toMatchObject({
            condition: 'price_gte',
            triggerPrice: 123.4,
        });
    });

    it('확인 단계에서 값을 바꾸면 확인이 풀린다. 확인한 것과 다른 조건이 걸리지 않는다', async () => {
        const user = humanUser();
        renderForm();
        await user.click(screen.getByRole('button', { name: '-5%' }));
        await user.click(submitButton());
        expect(submitButton()).toHaveTextContent('한 번 더 누르면 3주 손절 $95.00 걸기');
        await user.click(screen.getByRole('button', { name: '-10%' }));
        expect(submitButton()).toHaveTextContent(/^3주 손절 \$90\.00 걸기$/);
        expect(mockedApi.createCondition).not.toHaveBeenCalled();
    });

    it.each([
        [
            '손절가가 현재가 이상',
            'price',
            '손절 가격',
            '104',
            /손절 가격은 현재가\(\$104\.00\)보다 낮아야 합니다/,
        ],
        [
            '익절가가 현재가 이하',
            'price',
            '익절 가격',
            '104',
            /익절 가격은 현재가\(\$104\.00\)보다 높아야 합니다/,
        ],
        ['손절 100% 이상(가격 0 이하)', 'pct', '손절 퍼센트', '100', /가격을 확인하세요/],
        ['숫자가 아님', 'price', '손절 가격', '.', /가격을 확인하세요/],
        ['0', 'price', '익절 가격', '0', /가격을 확인하세요/],
    ])(
        'worst: %s이면 걸 수 없다(곧바로 팔리는 조건을 막는다)',
        async (_n, mode, field, value, message) => {
            const user = humanUser();
            renderForm();
            if (mode === 'price') await user.click(screen.getByRole('radio', { name: '가격' }));
            await user.type(screen.getByRole('textbox', { name: field }), value);
            expect(screen.getByRole('alert')).toHaveTextContent(message);
            expect(submitButton()).toBeDisabled();
        },
    );

    it.each([
        ['0', '수량을 입력하세요.'],
        ['4', '3주까지 걸 수 있습니다.'],
        ['', '수량을 입력하세요.'],
    ])('worst: 수량 "%s"은 걸 수 없다(수동 몫 1 ~ 3주)', async (qty, problem) => {
        const user = humanUser();
        renderForm();
        await user.click(screen.getByRole('button', { name: '-5%' }));
        const input = screen.getByRole('textbox', { name: '손절, 익절 수량' });
        await user.clear(input);
        if (qty) await user.type(input, qty);
        expect(screen.getByRole('alert')).toHaveTextContent(problem);
        expect(submitButton()).toBeDisabled();
    });

    it('worst: 현재가를 못 읽으면 걸 수 없다. 지금 가격을 모르면 곧바로 팔릴지 알 수 없다', async () => {
        const user = humanUser();
        renderForm({ price: null });
        expect(screen.getByRole('alert')).toHaveTextContent('시세를 읽지 못해 걸 수 없습니다.');
        await user.click(screen.getByRole('button', { name: '-5%' }));
        expect(submitButton()).toBeDisabled();
    });

    it('worst: 손절은 걸리고 익절이 실패하면 그렇게 말한다(걸린 쪽은 목록에 남는다)', async () => {
        mockedApi.createCondition
            .mockResolvedValueOnce({ order: {} as never })
            .mockRejectedValueOnce(new ApiError(409, '예약은 50개까지 걸 수 있습니다.'));
        const user = humanUser();
        const { invalidate } = renderForm();
        await user.click(screen.getByRole('button', { name: '-3%' }));
        await user.click(screen.getByRole('button', { name: '+5%' }));
        await user.click(submitButton());
        await user.click(submitButton());
        expect(await screen.findByRole('alert')).toHaveTextContent(
            '손절만 걸렸습니다. 나머지는 실패했습니다: 예약은 50개까지 걸 수 있습니다.',
        );
        expect(invalidate).toHaveBeenCalledWith({ queryKey: ['conditions'] });
    });

    it('worst: 처음부터 실패하면 사유만 보여준다(ApiError가 아닌 오류도)', async () => {
        mockedApi.createCondition.mockRejectedValueOnce(new Error('network down'));
        const user = humanUser();
        renderForm();
        await user.click(screen.getByRole('button', { name: '+20%' }));
        await user.click(submitButton());
        await user.click(submitButton());
        expect(await screen.findByRole('alert')).toHaveTextContent('network down');
        expect(onDone).not.toHaveBeenCalled();
    });

    it('worst: 답을 받지 못했으면 실패했다고 하지 않는다. 걸렸을 수 있다', async () => {
        mockedApi.createCondition.mockRejectedValueOnce(new TypeError('Failed to fetch'));
        const user = humanUser();
        renderForm();
        await user.click(screen.getByRole('button', { name: '+20%' }));
        await user.click(submitButton());
        await user.click(submitButton());
        expect(await screen.findByRole('alert')).toHaveTextContent(
            '답을 받지 못했습니다. 걸렸을 수 있으니 대기 목록을 확인하세요.',
        );
    });

    it('가격으로 정할 때는 현재가에서 몇 %인지로 고른다. 이미 손실이 큰 종목도 지금부터 막을 수 있다', async () => {
        const user = humanUser();
        // 평단 100, 현재가 60: 평단 대비 손절은 모두 지났다.
        renderForm({ price: 60, first: { ...EMPTY_EXIT, mode: 'price' } });
        await user.click(screen.getByRole('button', { name: '현재가 -5%' }));
        expect(screen.getByRole('textbox', { name: '손절 가격' })).toHaveValue('57.00');
        expect(screen.getByText('현재가에서 -5.0%')).toBeInTheDocument();
        expect(submitButton()).toBeEnabled();
    });

    it('팔 수 있는 수량이 바뀌면(일부 체결) 수량을 그 보유로 맞춘다', async () => {
        const user = humanUser();
        const { rerender } = renderForm();
        await user.click(screen.getByRole('button', { name: '-5%' }));
        rerender({ maxQuantity: 7 });
        expect(screen.getByRole('textbox', { name: '손절, 익절 수량' })).toHaveValue('7');
        // 적던 가격은 그대로다.
        expect(screen.getByRole('textbox', { name: '손절 퍼센트' })).toHaveValue('5');
    });

    it('그 가격에 팔리면 남는 손익을 보여준다. 수량을 모르면 비율만', async () => {
        const user = humanUser();
        renderForm();
        await user.click(screen.getByRole('button', { name: '-5%' }));
        await user.click(screen.getByRole('button', { name: '+10%' }));
        expect(screen.getByText('-$15.00 (-5.0%)')).toHaveClass('text-red-400');
        expect(screen.getByText('+$30.00 (+10.0%)')).toHaveClass('text-green-400');
        await user.clear(screen.getByRole('textbox', { name: '손절, 익절 수량' }));
        expect(screen.getByText('-5.0%')).toBeInTheDocument();
    });

    it('현재가가 이미 지난 비율은 누를 수 없다(걸면 곧바로 팔린다)', () => {
        // 평단 100, 현재가 94: -3%(97)와 -5%(95)는 이미 지났다.
        renderForm({ price: 94 });
        for (const [name, enabled] of [
            ['-3%', false],
            ['-5%', false],
            ['-10%', true],
            ['+5%', true],
        ] as const) {
            const button = screen.getByRole('button', { name });
            if (enabled) expect(button).toBeEnabled();
            else expect(button).toBeDisabled();
        }
    });

    describe('이미 걸어 둔 것이 있을 때', () => {
        const placed = (over: Partial<ConditionalOrder> = {}) =>
            ({
                id: 7,
                symbol: 'AAPL',
                side: 'sell',
                quantity: 3,
                condition: 'price_lte',
                triggerPrice: '97',
                triggerBasis: null,
                groupId: 'group-aaaa',
                ...over,
            }) as ConditionalOrder;
        const put = async (label: string, price: string) => {
            const user = humanUser();
            await user.click(screen.getByRole('radio', { name: '가격' }));
            await user.type(screen.getByRole('textbox', { name: `${label} 가격` }), price);
            return user;
        };

        it('손절이 이미 있으면 하나 더 걸지 않고 그것을 옮긴다. 누르기 전에 무엇이 바뀌는지 말한다', async () => {
            const { invalidate } = renderForm({ exits: [placed()] });
            const user = await put('손절', '95');
            expect(screen.getByText('걸어 둔 손절을 바꿉니다: $97.00 → $95.00')).toBeVisible();
            await user.click(screen.getByRole('button', { name: '3주 손절 $95.00 바꾸기' }));
            await user.click(screen.getByRole('button', { name: /한 번 더 누르면/ }));
            await waitFor(() =>
                expect(mockedApi.amendCondition).toHaveBeenCalledWith(7, {
                    triggerPrice: 95,
                    quantity: 3,
                    // 주문칸에서 오늘까지로 건 것이어도 여기서 옮기면 30일이다.
                    validDays: 30,
                }),
            );
            expect(mockedApi.createCondition).not.toHaveBeenCalled();
            await waitFor(() =>
                expect(onDone).toHaveBeenCalledWith('바꿨습니다. AAPL 3주, 손절 $95.00.'),
            );
            expect(invalidate).toHaveBeenCalledWith({ queryKey: ['conditions'] });
        });

        it('반대쪽을 따로 걸면 먼저 건 것과 짝이 된다', async () => {
            renderForm({ exits: [placed()] });
            const user = await put('익절', '120');
            expect(screen.queryByText(/바꿉니다/)).not.toBeInTheDocument();
            await user.click(submitButton());
            await user.click(submitButton());
            await waitFor(() => expect(mockedApi.createCondition).toHaveBeenCalledTimes(1));
            expect(mockedApi.createCondition.mock.calls[0]![0]).toMatchObject({
                condition: 'price_gte',
                triggerPrice: 120,
                groupId: 'group-aaaa',
            });
            expect(mockedApi.amendCondition).not.toHaveBeenCalled();
        });

        it('일부에만 걸려 있으면 남은 주식에 새로 건다. 수량이 다르면 짝도 아니다', async () => {
            renderForm({
                exits: [
                    placed({ quantity: 1 }),
                    placed({ id: 8, quantity: 1, condition: 'price_gte' }),
                ],
            });
            const user = await put('손절', '95');
            const quantity = screen.getByRole('textbox', { name: '손절, 익절 수량' });
            await user.clear(quantity);
            await user.type(quantity, '2');
            await user.click(submitButton());
            await user.click(submitButton());
            await waitFor(() => expect(mockedApi.createCondition).toHaveBeenCalledTimes(1));
            const sent = mockedApi.createCondition.mock.calls[0]![0];
            expect(sent).toMatchObject({ condition: 'price_lte', triggerPrice: 95, quantity: 2 });
            expect(sent.groupId).not.toBe('group-aaaa');
        });

        it('수량도 같이 바뀌면 그것도 적는다. 한쪽은 옮기고 한쪽은 새로 걸 수 있다', async () => {
            renderForm({ exits: [placed({ quantity: 2 })] });
            const user = await put('손절', '95');
            await user.type(screen.getByRole('textbox', { name: '익절 가격' }), '120');
            expect(
                screen.getByText('걸어 둔 손절을 바꿉니다: $97.00 2주 → $95.00 3주'),
            ).toBeVisible();
            await user.click(submitButton());
            expect(submitButton()).toHaveTextContent(/손절 \$95\.00, 익절 \$120\.00 걸기$/);
            await user.click(submitButton());
            await waitFor(() => expect(mockedApi.createCondition).toHaveBeenCalledTimes(1));
            // 수량이 달랐어도 이번에 같이 건 둘은 짝이다. 하나가 나가면 나머지는 취소된다.
            expect(mockedApi.createCondition.mock.calls[0]![0].groupId).toBe('group-aaaa');
            expect(mockedApi.amendCondition.mock.calls).toEqual([
                [7, { triggerPrice: 95, quantity: 3, validDays: 30 }],
            ]);
        });

        const setBoth = async () => {
            const user = await put('손절', '95');
            await user.type(screen.getByRole('textbox', { name: '익절 가격' }), '120');
            return user;
        };
        const confirm = async (user: Awaited<ReturnType<typeof put>>) => {
            await user.click(submitButton());
            await user.click(submitButton());
            await waitFor(() => expect(onDone).toHaveBeenCalled());
        };

        it('worst: 이미 한 짝이 있는데 또 한 짝을 걸면 새 묶음이다. 한 묶음에 넷이면 하나가 나갈 때 남은 주식의 손절까지 취소된다', async () => {
            const pair = [
                placed({ quantity: 1 }),
                placed({ id: 8, quantity: 1, condition: 'price_gte', triggerPrice: '130' }),
            ];
            renderForm({ exits: pair });
            const quantity = screen.getByRole('textbox', { name: '손절, 익절 수량' });
            const user = await setBoth();
            await user.clear(quantity);
            await user.type(quantity, '1');
            await confirm(user);
            const groups = mockedApi.createCondition.mock.calls.map(([o]) => o.groupId);
            expect(groups).toHaveLength(2);
            expect(groups[0]).toBe(groups[1]);
            expect(groups[0]).not.toBe('group-aaaa');
        });

        it('짝이 아니던 둘을 같은 수량으로 옮기면 한 짝이 된다. 이미 짝이면 묶음은 그대로다', async () => {
            renderForm({
                exits: [
                    placed({ quantity: 2 }),
                    placed({ id: 8, condition: 'price_gte', triggerPrice: '130', groupId: null }),
                ],
            });
            await confirm(await setBoth());
            expect(mockedApi.amendCondition.mock.calls).toEqual([
                [7, { triggerPrice: 95, quantity: 3, validDays: 30 }],
                [8, { triggerPrice: 120, quantity: 3, validDays: 30, groupId: 'group-aaaa' }],
            ]);
        });

        it('worst: 옮기는 손절이 다른 익절과 이미 짝이면 새 익절을 그 묶음에 넣지 않는다', async () => {
            renderForm({
                maxQuantity: 10,
                exits: [
                    placed({ quantity: 6 }),
                    placed({ id: 8, quantity: 4, condition: 'price_gte', triggerPrice: '130' }),
                ],
            });
            const quantity = screen.getByRole('textbox', { name: '손절, 익절 수량' });
            const user = await setBoth();
            await user.clear(quantity);
            await user.type(quantity, '6');
            await confirm(user);
            expect(mockedApi.amendCondition.mock.calls).toEqual([
                [7, { triggerPrice: 95, quantity: 6, validDays: 30 }],
            ]);
            expect(mockedApi.createCondition.mock.calls[0]![0].groupId).not.toBe('group-aaaa');
        });

        it('worst: 시세가 와서 화면이 다시 그려져도 확인이 풀리지 않는다. 걸어 둔 것이 바뀌면 풀린다', async () => {
            const { rerender } = renderForm({ exits: [placed()] });
            const user = await put('손절', '95');
            await user.click(submitButton());
            // 부모는 그려질 때마다 새 배열을 넘긴다.
            rerender({ exits: [placed()], price: 104.2 });
            expect(submitButton()).toHaveTextContent('한 번 더 누르면');
            rerender({ exits: [placed({ triggerPrice: '96' })] });
            expect(submitButton()).not.toHaveTextContent('한 번 더 누르면');
        });

        it.each([
            [
                '여럿',
                [placed({ quantity: 2 }), placed({ id: 8, quantity: 1, triggerPrice: '90' })],
                '95',
                '손절이 이미 보유 수량만큼 걸려 있습니다. 위에서 고치거나 취소하세요.',
            ],
            [
                '시가 대비 %',
                [placed({ triggerPrice: null, triggerBasis: 'open', triggerPct: '-3' })],
                '95',
                '손절이 이미 보유 수량만큼 걸려 있습니다. 위에서 고치거나 취소하세요.',
            ],
        ])(
            'worst: %s이면 어느 것을 옮길지 알 수 없어 막는다',
            async (_n, exits, price, problem) => {
                renderForm({ exits });
                await put('손절', price);
                expect(screen.getByRole('alert')).toHaveTextContent(problem);
                expect(submitButton()).toBeDisabled();
            },
        );

        describe('걸어 둔 가격이 칸에 채워져 있다', () => {
            const inPrice: ExitDraft = { ...EMPTY_EXIT, mode: 'price' };
            const pair = [
                placed(),
                placed({ id: 8, condition: 'price_gte', triggerPrice: '120.5' }),
            ];
            const box = (label: string) => screen.getByRole('textbox', { name: `${label} 가격` });

            it('열면 걸어 둔 값과 그때의 손익이 보인다. 바꾼 쪽만 고친다', async () => {
                const user = humanUser();
                renderForm({ exits: pair, first: inPrice });
                expect(box('손절')).toHaveValue('97.00');
                expect(box('익절')).toHaveValue('120.50');
                expect(screen.getByText('+$61.50 (+20.5%)')).toBeVisible();
                expect(submitButton()).toHaveTextContent('바꾼 것이 없습니다');
                expect(submitButton()).toBeDisabled();

                await user.type(box('익절'), '125');
                expect(screen.getAllByText(/바꿉니다/)).toHaveLength(1);
                await user.click(screen.getByRole('button', { name: '3주 익절 $125.00 바꾸기' }));
                await user.click(submitButton());
                await waitFor(() => expect(onDone).toHaveBeenCalled());
                expect(mockedApi.amendCondition.mock.calls).toEqual([
                    [8, { triggerPrice: 125, quantity: 3, validDays: 30 }],
                ]);
                expect(mockedApi.createCondition).not.toHaveBeenCalled();
            });

            it('분석의 가격을 한쪽에 넣어도 다른 쪽은 걸어 둔 그대로다', () => {
                renderForm({ exits: pair, first: withExitPrice(EMPTY_EXIT, 'stop', 95, 100) });
                expect(box('손절')).toHaveValue('95.00');
                expect(box('익절')).toHaveValue('120.50');
                expect(submitButton()).toHaveTextContent(/^3주 손절 \$95\.00 바꾸기$/);
            });

            it('worst: 절반만 익절하려고 수량을 줄여도, 손대지 않은 손절은 그대로다. 같이 줄면 남은 주식에 손절이 없다', async () => {
                const user = humanUser();
                renderForm({ exits: [pair[0]!], first: inPrice });
                await user.click(screen.getByRole('button', { name: '절반' }));
                // 손절의 예상 손익은 걸어 둔 3주의 것이다: (97 - 100) × 3.
                expect(screen.getByText('-$9.00 (-3.0%)')).toBeVisible();
                expect(submitButton()).toHaveTextContent('걸어 둔 수량은 위에서 수정하세요');
                expect(submitButton()).toBeDisabled();
                await user.type(box('익절'), '125');
                expect(screen.getByText('걸어 둔 손절 $97.00 3주는 그대로입니다.')).toBeVisible();
                expect(screen.getByText('+$25.00 (+25.0%)')).toBeVisible();
                expect(submitButton()).toHaveTextContent(/^1주 익절 \$125\.00 걸기$/);
                await user.click(submitButton());
                await user.click(submitButton());
                await waitFor(() => expect(onDone).toHaveBeenCalled());
                expect(mockedApi.amendCondition).not.toHaveBeenCalled();
                const [sent] = mockedApi.createCondition.mock.calls[0]!;
                expect(sent).toMatchObject({ condition: 'price_gte', quantity: 1 });
                // 수량이 다르면 짝이 아니다. 익절이 나가도 남은 주식의 손절은 남는다.
                expect(sent.groupId).not.toBe('group-aaaa');
            });

            it('수량을 줄여 손절을 직접 고치면 그 손절은 그 수량이 된다', async () => {
                const user = humanUser();
                renderForm({ exits: pair, first: inPrice });
                await user.type(screen.getByRole('textbox', { name: '손절, 익절 수량' }), '2');
                await user.type(box('손절'), '96');
                expect(screen.getByText(/\$97\.00 3주 → \$96\.00 2주/)).toBeVisible();
                expect(screen.getByText('걸어 둔 익절 $120.50 3주는 그대로입니다.')).toBeVisible();
                await user.click(submitButton());
                await user.click(submitButton());
                await waitFor(() => expect(onDone).toHaveBeenCalled());
                expect(mockedApi.amendCondition.mock.calls).toEqual([
                    [7, { triggerPrice: 96, quantity: 2, validDays: 30 }],
                ]);
            });

            it('worst: 위 목록에서 취소했으면 칸도 빈다. 익절만 바꾸려다 취소한 손절이 다시 걸리면 안 된다', async () => {
                const user = humanUser();
                const { rerender } = renderForm({ exits: pair, first: inPrice });
                rerender({ exits: [pair[1]!] });
                expect(box('손절')).toHaveValue('');
                expect(box('손절')).toHaveAttribute('placeholder', '없음');
                await user.type(box('익절'), '125');
                expect(submitButton()).toHaveTextContent(/^3주 익절 \$125\.00 바꾸기$/);
            });

            it('worst: 바꾸지 않은 쪽은 따지지 않는다. 시간외에 손절가 아래로 내려온 가격이 익절을 고치는 것을 막으면 안 된다', async () => {
                const user = humanUser();
                renderForm({ exits: pair, price: 96, first: inPrice });
                expect(screen.queryByRole('alert')).not.toBeInTheDocument();
                await user.type(box('익절'), '125');
                expect(submitButton()).toBeEnabled();
                await user.type(box('손절'), '98');
                expect(screen.getByRole('alert')).toHaveTextContent('손절 가격은 현재가');
            });

            it('칸을 비우면 그쪽은 그대로 둔다', async () => {
                const user = humanUser();
                renderForm({ exits: pair, first: inPrice });
                await user.clear(box('손절'));
                expect(box('손절')).toHaveValue('');
                expect(box('손절')).toHaveAttribute('placeholder', '그대로');
                expect(submitButton()).toHaveTextContent('바꾼 것이 없습니다');
            });

            it('worst: 평단 대비 %로 바꾸면 걸어 둔 가격을 채우지 않는다. $97이 97%로 읽히면 안 된다', async () => {
                renderForm({ exits: pair, first: inPrice });
                await humanUser().click(screen.getByRole('radio', { name: '평단 대비 %' }));
                const input = screen.getByRole('textbox', { name: '손절 퍼센트' });
                expect(input).toHaveValue('');
                expect(input).toHaveAttribute('placeholder', '그대로');
                expect(submitButton()).toBeDisabled();
            });

            it.each([
                ['보유의 일부에만 걸었다', [placed({ quantity: 2 })]],
                [
                    '둘로 나눠 걸었다',
                    [placed({ quantity: 3 }), placed({ id: 9, quantity: 3, triggerPrice: '90' })],
                ],
                ['시가 대비 %다', [placed({ triggerPrice: null, triggerPct: '-3' })]],
            ])('어느 것을 고칠지 정할 수 없으면 비워 두고 그렇게 적는다: %s', (_name, exits) => {
                renderForm({ exits, first: inPrice });
                expect(box('손절')).toHaveValue('');
                expect(box('손절')).toHaveAttribute('placeholder', '그대로');
                expect(box('익절')).toHaveAttribute('placeholder', '없음');
            });

            it('센트보다 잘게 건 가격도 그대로 적는다. 반올림하면 바꾸지 않았는데 바꾼 것이 된다', () => {
                renderForm({ exits: [placed({ triggerPrice: '97.125' })], first: inPrice });
                expect(box('손절')).toHaveValue('97.125');
                expect(submitButton()).toHaveTextContent('바꾼 것이 없습니다');
            });
        });

        it('worst: 걸어 둔 것을 아직 못 읽었으면 걸 수 없다. 이미 있는지 모른다', async () => {
            renderForm({ exits: null });
            for (const input of screen.getAllByPlaceholderText('확인 중')) {
                expect(input).toHaveValue('');
            }
            expect(screen.queryByPlaceholderText('없음')).not.toBeInTheDocument();
            await put('손절', '95');
            expect(screen.getByRole('alert')).toHaveTextContent(
                '걸어 둔 예약을 확인하고 있습니다.',
            );
            expect(submitButton()).toBeDisabled();
        });
    });

    describe('분석이 낸 가격', () => {
        const levels: Props['levels'] = [
            { price: 98, kind: 'support', note: '매물대 하단' },
            { price: 112.5, kind: 'resistance', note: '전고점' },
            { price: 91, kind: 'stop' },
            { price: 120, kind: 'target' },
            { price: 101, kind: 'entry' },
        ];

        it('손절에는 아래의 지지와 손절가, 익절에는 위의 저항과 목표가를 내놓는다', () => {
            renderForm({ levels });
            const names = screen.getAllByRole('button').map((b) => b.textContent);
            expect(names.filter((n) => n!.includes('$'))).toEqual([
                '지지 $98.00',
                'AI 손절 $91.00',
                '저항 $112.50',
                'AI 목표 $120.00',
            ]);
        });

        it('누르면 가격으로 들어가고, 다른 쪽에 %로 적은 것은 가격으로 남아 같이 걸린다', async () => {
            const user = humanUser();
            renderForm({ levels });
            await user.click(screen.getByRole('button', { name: '+10%' }));
            await user.click(screen.getByRole('button', { name: '지지 $98.00' }));
            expect(screen.getByRole('radio', { name: '가격' })).toBeChecked();
            expect(screen.getByRole('textbox', { name: '손절 가격' })).toHaveValue('98.00');
            expect(screen.getByRole('textbox', { name: '익절 가격' })).toHaveValue('110.00');
            await user.click(submitButton());
            expect(submitButton()).toHaveTextContent(
                '한 번 더 누르면 3주 손절 $98.00, 익절 $110.00 걸기',
            );
            await user.click(submitButton());
            await waitFor(() => expect(mockedApi.createCondition).toHaveBeenCalledTimes(2));
            expect(mockedApi.createCondition.mock.calls.map((c) => c[0].triggerPrice)).toEqual([
                98, 110,
            ]);
        });

        it('worst: 시세를 모르면 내놓지 않는다. 위인지 아래인지 알 수 없다', () => {
            renderForm({ levels, price: null });
            expect(screen.queryByRole('button', { name: /\$/ })).not.toBeInTheDocument();
        });
    });
});
