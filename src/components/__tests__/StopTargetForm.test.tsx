import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { StopTargetForm } from '../StopTargetForm';
import { api, ApiError } from '@/lib/api';

vi.mock('@/lib/api', async (orig) => {
    const real = await orig<typeof import('@/lib/api')>();
    return { ...real, api: { createCondition: vi.fn() } };
});
const mockedApi = vi.mocked(api);

type Props = Parameters<typeof StopTargetForm>[0];
function renderForm(over: Partial<Props> = {}) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidate = vi.spyOn(client, 'invalidateQueries');
    const props: Props = {
        broker: 'toss',
        symbol: 'AAPL',
        avgPrice: 100,
        price: 104,
        maxQuantity: 3,
        ...over,
    };
    const view = render(
        <QueryClientProvider client={client}>
            <StopTargetForm {...props} />
        </QueryClientProvider>,
    );
    const rerender = (next: Partial<Props>) =>
        view.rerender(
            <QueryClientProvider client={client}>
                <StopTargetForm {...props} {...next} />
            </QueryClientProvider>,
        );
    return { invalidate, rerender };
}
const submitButton = () => screen.getByRole('button', { name: /걸기|정하세요|거는 중/ });

beforeEach(() => {
    vi.resetAllMocks();
    mockedApi.createCondition.mockResolvedValue({ order: {} as never });
});

describe('StopTargetForm', () => {
    it('평단 대비 %: 버튼으로 고르면 가격을 보여주고, 두 번 눌러 손절과 익절을 한 짝으로 건다', async () => {
        const user = userEvent.setup();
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
            '한 번 더 누르면 걸기: $95.00 이하 손절, $110.00 이상 익절, 3주 매도',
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
        expect(await screen.findByRole('status')).toHaveTextContent(
            '손절, 익절 조건을 걸었습니다: AAPL 3주, $95.00 이하 손절, $110.00 이상 익절. 30일 동안 유효합니다.',
        );
        expect(invalidate).toHaveBeenCalledWith({ queryKey: ['conditions'] });
        // 걸고 나면 입력을 비운다(같은 것을 또 걸지 않게).
        expect(screen.getByRole('textbox', { name: '손절 퍼센트' })).toHaveValue('');
    });

    it('하나만 걸 수도 있다: 묶음 없이 그 조건만 간다', async () => {
        const user = userEvent.setup();
        renderForm();
        await user.type(screen.getByRole('textbox', { name: '손절 퍼센트' }), '2.5');
        await user.clear(screen.getByRole('textbox', { name: '손절, 익절 수량' }));
        await user.type(screen.getByRole('textbox', { name: '손절, 익절 수량' }), '2');
        await user.click(submitButton());
        await user.click(submitButton());
        await waitFor(() => expect(mockedApi.createCondition).toHaveBeenCalledTimes(1));
        const sent = mockedApi.createCondition.mock.calls[0][0];
        expect(sent).toMatchObject({ condition: 'price_lte', triggerPrice: 97.5, quantity: 2 });
        expect(sent.groupId).toBeUndefined();
        expect(await screen.findByRole('status')).toHaveTextContent('손절 조건을 걸었습니다');
    });

    it('가격 직접: 적은 가격 그대로 건다. 기준을 바꾸면 입력이 지워진다', async () => {
        const user = userEvent.setup();
        renderForm();
        await user.type(screen.getByRole('textbox', { name: '익절 퍼센트' }), '10');
        await user.click(screen.getByRole('radio', { name: '가격 직접' }));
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
        const user = userEvent.setup();
        renderForm();
        await user.click(screen.getByRole('button', { name: '-5%' }));
        await user.click(submitButton());
        expect(submitButton()).toHaveTextContent('한 번 더 누르면 걸기');
        await user.click(screen.getByRole('button', { name: '-10%' }));
        expect(submitButton()).toHaveTextContent('$90.00 이하 손절 걸기');
        expect(mockedApi.createCondition).not.toHaveBeenCalled();
    });

    it.each([
        [
            '손절가가 현재가 이상',
            'price',
            '손절 가격',
            '104',
            /손절가 \$104\.00가 현재가 \$104\.00 이상입니다/,
        ],
        [
            '익절가가 현재가 이하',
            'price',
            '익절 가격',
            '104',
            /익절가 \$104\.00가 현재가 \$104\.00 이하입니다/,
        ],
        ['손절 100% 이상(가격 0 이하)', 'pct', '손절 퍼센트', '100', /숫자를 확인하세요/],
        ['숫자가 아님', 'price', '손절 가격', '1.2.3', /숫자를 확인하세요/],
        ['0', 'price', '익절 가격', '0', /숫자를 확인하세요/],
    ])(
        'worst: %s이면 걸 수 없다(곧바로 팔리는 조건을 막는다)',
        async (_n, mode, field, value, message) => {
            const user = userEvent.setup();
            renderForm();
            if (mode === 'price')
                await user.click(screen.getByRole('radio', { name: '가격 직접' }));
            await user.type(screen.getByRole('textbox', { name: field }), value);
            expect(screen.getByRole('alert')).toHaveTextContent(message);
            expect(submitButton()).toBeDisabled();
        },
    );

    it.each([['0'], ['4'], ['']])('worst: 수량 "%s"은 걸 수 없다(수동 몫 1 ~ 3주)', async (qty) => {
        const user = userEvent.setup();
        renderForm();
        await user.click(screen.getByRole('button', { name: '-5%' }));
        const input = screen.getByRole('textbox', { name: '손절, 익절 수량' });
        await user.clear(input);
        if (qty) await user.type(input, qty);
        expect(screen.getByRole('alert')).toHaveTextContent('수량은 1 ~ 3주입니다.');
        expect(submitButton()).toBeDisabled();
    });

    it('worst: 현재가를 못 읽으면 걸 수 없다. 지금 가격을 모르면 곧바로 팔릴지 알 수 없다', async () => {
        const user = userEvent.setup();
        renderForm({ price: null });
        expect(screen.getByRole('alert')).toHaveTextContent('현재가를 읽지 못해 걸 수 없습니다.');
        await user.click(screen.getByRole('button', { name: '-5%' }));
        expect(submitButton()).toBeDisabled();
    });

    it('worst: 손절은 걸리고 익절이 실패하면 그렇게 말한다(걸린 쪽은 목록에 남는다)', async () => {
        mockedApi.createCondition
            .mockResolvedValueOnce({ order: {} as never })
            .mockRejectedValueOnce(new ApiError(409, '조건 주문은 20개까지 걸 수 있습니다.'));
        const user = userEvent.setup();
        const { invalidate } = renderForm();
        await user.click(screen.getByRole('button', { name: '-3%' }));
        await user.click(screen.getByRole('button', { name: '+5%' }));
        await user.click(submitButton());
        await user.click(submitButton());
        expect(await screen.findByRole('alert')).toHaveTextContent(
            '손절만 걸렸습니다. 나머지 실패: 조건 주문은 20개까지 걸 수 있습니다.',
        );
        expect(invalidate).toHaveBeenCalledWith({ queryKey: ['conditions'] });
    });

    it('worst: 처음부터 실패하면 사유만 보여준다(ApiError가 아닌 오류도)', async () => {
        mockedApi.createCondition.mockRejectedValueOnce(new Error('network down'));
        const user = userEvent.setup();
        renderForm();
        await user.click(screen.getByRole('button', { name: '+20%' }));
        await user.click(submitButton());
        await user.click(submitButton());
        expect(await screen.findByRole('alert')).toHaveTextContent('network down');
    });

    it('종목이나 계좌가 바뀌면 입력과 안내를 지우고 수량을 그 보유로 맞춘다', async () => {
        const user = userEvent.setup();
        const { rerender } = renderForm();
        await user.click(screen.getByRole('button', { name: '-5%' }));
        rerender({ symbol: 'NVDA', avgPrice: 200, price: 210, maxQuantity: 7 });
        expect(screen.getByRole('heading', { name: 'NVDA 손절, 익절 걸기' })).toBeInTheDocument();
        expect(screen.getByRole('textbox', { name: '손절 퍼센트' })).toHaveValue('');
        expect(screen.getByRole('textbox', { name: '손절, 익절 수량' })).toHaveValue('7');
        expect(screen.getByText(/내 평단 \$200\.00 기준/)).toBeInTheDocument();
    });
});
