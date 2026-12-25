import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SheetFrame } from '../Sheet';
import { StopTargetForm } from '../StopTargetForm';
import { api, ApiError, type ConditionalOrder } from '@/lib/api';
import { EMPTY_EXIT, rememberExitBasis, withExitPrice, type ExitDraft } from '@/lib/trade';
import { humanUser } from '@/test-utils/human-user';
import { memoryStorage } from '@/lib/__tests__/memory-storage';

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
    // 화면에서처럼 창의 틀 안에 놓는다.
    const wrap = (next: Partial<Props> = {}) => (
        <QueryClientProvider client={client}>
            <SheetFrame onClose={vi.fn()}>
                <Harness {...props} {...next} />
            </SheetFrame>
        </QueryClientProvider>
    );
    const view = render(wrap());
    const rerender = (next: Partial<Props>) => view.rerender(wrap(next));
    return { client, invalidate, rerender, unmount: view.unmount };
}
const submitButton = () =>
    screen.getByRole('button', { name: /걸기|바꾸기|정하세요|바꾼 것이 없|거는 중/ });

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
});
beforeEach(() => {
    vi.resetAllMocks();
    vi.stubGlobal('localStorage', memoryStorage());
    // 여기 시험들은 평단 100에서 잰다. 고른 적이 없을 때(현재가)와 바꾸는 것은 "기준"에서 따로 본다.
    for (const side of ['stop', 'target'] as const) rememberExitBasis(side, 'avg');
    mockedApi.createCondition.mockResolvedValue({ order: {} as never });
    mockedApi.amendCondition.mockResolvedValue({ order: {} as never });
});

describe('StopTargetForm', () => {
    it('어느 계좌의 무엇에 거는지 머리에 적혀 있다', () => {
        renderForm({ broker: 'meritz' });
        const head = screen.getByRole('button', { name: '닫기' }).parentElement;
        // 주문 창의 머리와 같은 자리에 같은 것이 있다.
        expect(head).toHaveTextContent('손절, 익절메리츠 AAPL, 평단 $100.00$104.00');
    });

    it('배지로 고르면 가격이 채워지고, 두 번 눌러 손절과 익절을 한 짝으로 건다', async () => {
        const user = humanUser();
        const { invalidate } = renderForm();
        expect(submitButton()).toBeDisabled();
        expect(submitButton()).toHaveTextContent('손절이나 익절을 정하세요');

        await user.click(screen.getByRole('button', { name: '평단 -5%' }));
        await user.click(screen.getByRole('button', { name: '평단 +10%' }));
        expect(screen.getByRole('textbox', { name: '손절 가격' })).toHaveValue('95.00');
        expect(screen.getByRole('textbox', { name: '익절 가격' })).toHaveValue('110.00');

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
                {
                    ok: true,
                    text: expect.stringContaining(
                        '걸었습니다. AAPL 3주, 손절 $95.00, 익절 $110.00.',
                    ),
                },
                true,
            ),
        );
        expect(invalidate).toHaveBeenCalledWith({
            queryKey: ['conditions'],
            refetchType: 'active',
        });
    });

    it('worst: 고른 뒤 평단이 바뀌어도 거는 가격은 확인한 그대로다', async () => {
        const user = humanUser();
        const { rerender } = renderForm();
        await user.click(screen.getByRole('button', { name: '평단 -10%' }));
        await user.click(submitButton());
        expect(submitButton()).toHaveTextContent('한 번 더 누르면 3주 손절 $90.00 걸기');
        rerender({ avgPrice: 90, blended: true });
        expect(submitButton()).toHaveTextContent('한 번 더 누르면 3주 손절 $90.00 걸기');
        expect(screen.getByText(', 봇 포함 평단 $90.00')).toBeInTheDocument();
        expect(mockedApi.createCondition).not.toHaveBeenCalled();
    });

    it('worst: 하나만 걸린 뒤 다시 누르면 나머지만 건다. 걸린 손절이 두 개가 되면 정한 것의 두 배가 팔린다', async () => {
        const user = humanUser();
        mockedApi.createCondition
            .mockResolvedValueOnce({ order: {} as never })
            .mockRejectedValueOnce(new ApiError(409, JSON.stringify({ error: '한도 초과' })));
        renderForm({ maxQuantity: 4 });
        await user.click(screen.getByRole('button', { name: '50%' }));
        await user.click(screen.getByRole('button', { name: '평단 -5%' }));
        await user.click(screen.getByRole('button', { name: '평단 +10%' }));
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

    it('익절은 증권사에 주문되고 손절은 이 앱에만 있다는 것, 언제까지인지를 거는 쪽만 적는다', () => {
        const monthUntil = new Date(2027, 0, 23, 6, 0).toISOString();
        const { rerender } = renderForm({
            broker: 'meritz',
            quote: { marketOpen: true, monthUntil },
        });
        const watched = '손절은 정규장에서 앱이 감시(메리츠 앱에는 없음)';
        // 아무것도 정하지 않았을 때 보이면 걸려 있는 줄 안다.
        const notes = submitButton().parentElement!.querySelector('p')!;
        expect(notes).toBeEmptyDOMElement();
        fireEvent.click(screen.getByRole('button', { name: '평단 -5%' }));
        expect(notes).toHaveTextContent(`${watched}, 1. 23. 06:00까지`);
        fireEvent.click(screen.getByRole('button', { name: '평단 +10%' }));
        expect(notes).toHaveTextContent(`익절은 지금 메리츠로 주문, ${watched}, 1. 23. 06:00까지`);
        // 말이 늘어도 버튼이 밀려나지 않게 자리를 비워 둔다.
        expect(notes).toHaveClass('min-h-9');
        // 장이 닫혀 있으면 언제 주문되는지 시각으로 적는다. 정규장이 아니라 다음에 열리는 데이장이다.
        const tradesAt = new Date(2026, 11, 28, 10, 0).toISOString();
        rerender({ broker: 'meritz', quote: { marketOpen: false, session: 'closed', tradesAt } });
        // 시세를 아직 못 받았으면 날짜를 지어내지 않는다.
        expect(notes).toHaveTextContent(
            new RegExp(
                `^익절은 .*10:01에 메리츠로 주문, ${watched.replace(/[()]/g, '\\$&')}, 30일 동안$`,
            ),
        );
        // 어떻게 나가는지는 이름 옆에 있다.
        expect(
            screen.getAllByTestId('price-role').map((e) => e.parentElement!.textContent),
        ).toEqual(['손절 시장가', '익절 지정가']);
    });

    it('익절이 증권사에 주문됐는지, 왜 아직인지를 서버가 말한 대로 알린다', async () => {
        const user = humanUser();
        mockedApi.createCondition.mockResolvedValueOnce({
            order: {
                broker: 'meritz',
                status: 'active',
                state: 'scheduled',
                note: '팔 수 있는 AAPL 주식이 없습니다.',
            } as ConditionalOrder,
        });
        const { invalidate } = renderForm({ broker: 'meritz' });
        await user.click(screen.getByRole('button', { name: '평단 +10%' }));
        await user.click(submitButton());
        await user.click(submitButton());
        await waitFor(() =>
            expect(onDone).toHaveBeenCalledWith(
                {
                    ok: true,
                    text: '걸었습니다. AAPL 3주, 익절 $110.00. 익절은 아직 메리츠에 주문되지 않았습니다: 팔 수 있는 AAPL 주식이 없습니다.',
                },
                true,
            ),
        );
        // 정규장이면 바로 주문되고, 이미 지난 값이면 체결된다.
        expect(invalidate).toHaveBeenCalledWith({ queryKey: ['accounts'], refetchType: 'active' });
    });

    it('하나만 걸 수도 있다. 나중에 반대쪽과 짝이 될 수 있게 묶음 번호는 갖는다', async () => {
        const user = humanUser();
        renderForm();
        await user.type(screen.getByRole('textbox', { name: '손절 가격' }), '97.5');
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
                { ok: true, text: expect.stringContaining('걸었습니다. AAPL 2주, 손절 $97.50.') },
                true,
            ),
        );
    });

    it('적은 가격 그대로 건다', async () => {
        const user = humanUser();
        renderForm();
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
        await user.click(screen.getByRole('button', { name: '평단 -5%' }));
        await user.click(submitButton());
        expect(submitButton()).toHaveTextContent('한 번 더 누르면 3주 손절 $95.00 걸기');
        await user.click(screen.getByRole('button', { name: '평단 -10%' }));
        expect(submitButton()).toHaveTextContent(/^3주 손절 \$90\.00 걸기$/);
        expect(mockedApi.createCondition).not.toHaveBeenCalled();
    });

    it.each([
        [
            '손절가가 현재가 이상',
            '손절 가격',
            '104',
            /손절 가격은 현재가\(\$104\.00\)보다 낮아야 합니다/,
        ],
        [
            '익절가가 현재가 이하',
            '익절 가격',
            '104',
            /익절 가격은 현재가\(\$104\.00\)보다 높아야 합니다/,
        ],
        ['숫자가 아님', '손절 가격', '.', /가격을 확인하세요/],
        ['0', '익절 가격', '0', /가격을 확인하세요/],
    ])(
        'worst: %s이면 걸 수 없다(곧바로 팔리는 조건을 막는다)',
        async (_n, field, value, message) => {
            const user = humanUser();
            renderForm();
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
        await user.click(screen.getByRole('button', { name: '평단 -5%' }));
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
        await user.click(screen.getByRole('button', { name: '평단 -5%' }));
        expect(submitButton()).toBeDisabled();
    });

    it('worst: 손절은 걸리고 익절이 실패하면 그렇게 말한다(걸린 쪽은 목록에 남는다)', async () => {
        mockedApi.createCondition
            .mockResolvedValueOnce({ order: {} as never })
            .mockRejectedValueOnce(new ApiError(409, '예약은 50개까지 걸 수 있습니다.'));
        const user = humanUser();
        const { invalidate } = renderForm();
        await user.click(screen.getByRole('button', { name: '평단 -3%' }));
        await user.click(screen.getByRole('button', { name: '평단 +5%' }));
        await user.click(submitButton());
        await user.click(submitButton());
        expect(await screen.findByRole('alert')).toHaveTextContent(
            '손절만 걸렸습니다. 나머지는 실패했습니다: 예약은 50개까지 걸 수 있습니다.',
        );
        expect(invalidate).toHaveBeenCalledWith({
            queryKey: ['conditions'],
            refetchType: 'active',
        });
    });

    it('worst: 걸린 것은 목록을 다시 읽기 전에 들어 있다. 뒤의 것이 실패해도 그렇다', async () => {
        const stop = { id: 5, status: 'active', resolvedAt: null } as never;
        mockedApi.createCondition
            .mockResolvedValueOnce({ order: stop })
            .mockRejectedValueOnce(new ApiError(409, '예약은 50개까지 걸 수 있습니다.'));
        const user = humanUser();
        const { client } = renderForm();
        client.setQueryData(['conditions'], []);
        await user.click(screen.getByRole('button', { name: '평단 -3%' }));
        await user.click(screen.getByRole('button', { name: '평단 +5%' }));
        await user.click(submitButton());
        await user.click(submitButton());
        await screen.findByRole('alert');
        expect(client.getQueryData(['conditions'])).toEqual([stop]);
    });

    it('worst: 처음부터 실패하면 사유만 보여준다(ApiError가 아닌 오류도)', async () => {
        mockedApi.createCondition.mockRejectedValueOnce(new Error('network down'));
        const user = humanUser();
        renderForm();
        await user.click(screen.getByRole('button', { name: '평단 +20%' }));
        await user.click(submitButton());
        await user.click(submitButton());
        expect(await screen.findByRole('alert')).toHaveTextContent('network down');
        expect(onDone).not.toHaveBeenCalled();
    });

    it('worst: 답을 받지 못했으면 실패했다고 하지 않는다. 걸렸을 수 있다', async () => {
        mockedApi.createCondition.mockRejectedValueOnce(new TypeError('Failed to fetch'));
        const user = humanUser();
        renderForm();
        await user.click(screen.getByRole('button', { name: '평단 +20%' }));
        await user.click(submitButton());
        await user.click(submitButton());
        expect(await screen.findByRole('alert')).toHaveTextContent(
            '답을 받지 못했습니다. 걸렸을 수 있으니 대기 목록을 확인하세요.',
        );
    });

    it('worst: 답을 받지 못해 다시 누르면 같은 번호로 보낸다. 짝은 앞에서 건 것의 묶음에 들어간다', async () => {
        mockedApi.createCondition
            .mockRejectedValueOnce(new TypeError('Failed to fetch'))
            // 사실은 걸려 있었다. 서버는 앞에서 건 예약을 돌려준다.
            .mockResolvedValueOnce({ order: { groupId: 'the-first-group' } as ConditionalOrder });
        const user = humanUser();
        renderForm();
        await user.click(screen.getByRole('button', { name: '평단 -3%' }));
        await user.click(screen.getByRole('button', { name: '평단 +20%' }));
        await user.click(submitButton());
        await user.click(submitButton());
        await screen.findByRole('alert');
        await user.click(submitButton());
        await user.click(submitButton());
        await waitFor(() => expect(onDone).toHaveBeenCalled());
        const sent = mockedApi.createCondition.mock.calls.map(([c]) => c);
        expect(sent.map((c) => c.condition)).toEqual(['price_lte', 'price_lte', 'price_gte']);
        expect(sent[1]!.requestId).toBe(sent[0]!.requestId);
        expect(sent[2]!.requestId).not.toBe(sent[0]!.requestId);
        expect(sent[2]!.groupId).toBe('the-first-group');
    });

    it('worst: 손절만 걸리고 익절은 답을 받지 못했으면 실패했다고 하지 않는다', async () => {
        mockedApi.createCondition
            .mockResolvedValueOnce({ order: {} as never })
            .mockRejectedValueOnce(new TypeError('Failed to fetch'));
        const user = humanUser();
        renderForm();
        await user.click(screen.getByRole('button', { name: '평단 -10%' }));
        await user.click(screen.getByRole('button', { name: '평단 +20%' }));
        await user.click(submitButton());
        await user.click(submitButton());
        expect(await screen.findByRole('alert')).toHaveTextContent(
            /^손절만 걸렸습니다\. 나머지는 답을 받지 못해 걸렸을 수 있으니 대기 목록을 확인하세요\.$/,
        );
    });

    it('worst: 답이 오기 전에 창을 닫았으면 실패를 부모가 알린다', async () => {
        let fail = (_: unknown) => {};
        mockedApi.createCondition.mockReturnValueOnce(new Promise((_, reject) => (fail = reject)));
        const user = humanUser();
        const { unmount } = renderForm();
        await user.click(screen.getByRole('button', { name: '평단 -5%' }));
        await user.click(submitButton());
        await user.click(submitButton());
        unmount();
        await act(async () => fail(new ApiError(409, '{"error":"한도 초과"}')));
        expect(onDone).toHaveBeenCalledWith(
            { ok: false, text: 'AAPL 손절, 익절: 한도 초과' },
            false,
        );
    });

    it('worst: 하나가 늦게 실패해도 닫은 창을 다시 띄우지 않는다. 그사이 다른 종목을 보고 있다', async () => {
        let fail = (_: unknown) => {};
        mockedApi.createCondition
            .mockResolvedValueOnce({ order: {} as never })
            .mockReturnValueOnce(new Promise((_, reject) => (fail = reject)));
        const onDraft = vi.fn();
        const user = humanUser();
        const draft = { stop: '95.00', target: '120.00' };
        const client = new QueryClient();
        const props = { broker: 'toss', symbol: 'AAPL', avgPrice: 100, price: 104, levels: [] };
        const { unmount } = render(
            <QueryClientProvider client={client}>
                <StopTargetForm
                    {...props}
                    maxQuantity={3}
                    exits={[]}
                    draft={draft}
                    onDraft={onDraft}
                    onDone={onDone}
                />
            </QueryClientProvider>,
        );
        await user.click(submitButton());
        await user.click(submitButton());
        await waitFor(() => expect(mockedApi.createCondition).toHaveBeenCalledTimes(2));
        unmount();
        await act(async () => fail(new ApiError(409, '{"error":"한도 초과"}')));
        expect(onDraft).not.toHaveBeenCalled();
        expect(onDone).toHaveBeenCalledWith(
            { ok: false, text: expect.stringContaining('손절만 걸렸습니다') },
            false,
        );
    });

    it('worst: 답을 못 받고 다시 누르는 사이 평단이 바뀌어도 같은 번호, 같은 가격이다', async () => {
        mockedApi.createCondition.mockRejectedValueOnce(new TypeError('Failed to fetch'));
        const user = humanUser();
        const { rerender } = renderForm();
        await user.click(screen.getByRole('button', { name: '평단 -10%' }));
        await user.click(submitButton());
        await user.click(submitButton());
        await screen.findByRole('alert');
        rerender({ avgPrice: 102 });
        await user.click(submitButton());
        await user.click(submitButton());
        await waitFor(() => expect(mockedApi.createCondition).toHaveBeenCalledTimes(2));
        const [first, second] = mockedApi.createCondition.mock.calls.map(([c]) => c);
        expect(second!.triggerPrice).toBe(first!.triggerPrice);
        expect(second!.requestId).toBe(first!.requestId);
    });

    it('적은 수량은 보유가 바뀌어도 덮지 않는다. 적지 않았으면 보유를 따라간다', async () => {
        const user = humanUser();
        const { rerender } = renderForm({ maxQuantity: 10 });
        const quantity = screen.getByRole('textbox', { name: '손절, 익절 수량' });
        rerender({ maxQuantity: 8 });
        expect(quantity).toHaveValue('8');
        await user.type(quantity, '4');
        rerender({ maxQuantity: 9 });
        expect(quantity).toHaveValue('4');
    });

    it('장이 열리거나 닫히면 다시 확인받는다. 익절이 지금 주문되는지가 달라진다', async () => {
        const user = humanUser();
        const { rerender } = renderForm({ quote: { marketOpen: false } });
        await user.click(screen.getByRole('button', { name: '평단 +20%' }));
        await user.click(submitButton());
        expect(submitButton()).toHaveTextContent('한 번 더');
        rerender({ quote: { marketOpen: true } });
        expect(submitButton()).not.toHaveTextContent('한 번 더');
    });

    describe('기준: 배지와 +, - 버튼의 %를 현재가에서 잴지 평단에서 잴지 고른다', () => {
        const box = (label: string) => screen.getByRole('textbox', { name: `${label} 가격` });
        const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
        const basis = (label: string, name: string) =>
            within(screen.getByRole('radiogroup', { name: `${label} 가격 기준` })).getByRole(
                'radio',
                {
                    name,
                },
            );

        it('고른 적이 없으면 현재가다. 이미 손실이 큰 종목도 지금부터 막을 수 있다', () => {
            localStorage.clear();
            // 평단 100, 현재가 60: 평단에서 잰 손절은 모두 지났다.
            renderForm({ price: 60 });
            expect(basis('손절', '현재가')).toBeChecked();
            press('현재가 -5%');
            expect(box('손절')).toHaveValue('57.00');
            expect(screen.getByText(/현재가에서 -5\.0%/)).toBeInTheDocument();
            expect(submitButton()).toBeEnabled();
        });

        it('바꾸면 배지가 그 기준으로 다시 잰다. 적어 둔 가격은 그대로고, 반대쪽도 그대로다', () => {
            localStorage.clear();
            renderForm({ price: 120 });
            press('현재가 -10%');
            expect(box('손절')).toHaveValue('108.00');
            fireEvent.click(basis('손절', '평단'));
            expect(box('손절')).toHaveValue('108.00');
            press('평단 -10%');
            expect(box('손절')).toHaveValue('90.00');
            expect(basis('익절', '현재가')).toBeChecked();
            press('현재가 +10%');
            expect(box('익절')).toHaveValue('132.00');
        });

        it('고른 기준은 쪽마다 기억한다', () => {
            localStorage.clear();
            const { unmount } = renderForm();
            fireEvent.click(basis('익절', '평단'));
            unmount();
            renderForm();
            expect(basis('익절', '평단')).toBeChecked();
            expect(basis('손절', '현재가')).toBeChecked();
        });

        it('지금 적힌 가격의 배지가 눌린 것으로 보인다', () => {
            renderForm();
            press('평단 -5%');
            const pressed = (name: string) =>
                screen.getByRole('button', { name }).getAttribute('aria-pressed');
            expect(pressed('평단 -5%')).toBe('true');
            expect(pressed('평단 -10%')).toBe('false');
        });

        it('+, -는 고른 기준에서 1%씩 움직인다', () => {
            renderForm({ price: 120 });
            press('평단 -5%');
            press('손절 가격 줄이기');
            expect(box('손절')).toHaveValue('94.00');
            fireEvent.click(basis('손절', '현재가'));
            // 94는 120에서 -21.7%다. 다음 정수 %로 맞춘다.
            press('손절 가격 늘리기');
            expect(box('손절')).toHaveValue('94.80');
        });

        it('비어 있으면 지금 가격에서 시작한다. 평단이 이미 멀어도 걸 수 있는 가격이 나온다', () => {
            renderForm({ price: 94 });
            press('손절 가격 줄이기');
            expect(box('손절')).toHaveValue('93.00');
            press('익절 가격 늘리기');
            expect(box('익절')).toHaveValue('95.00');
            expect(screen.queryByRole('alert')).not.toBeInTheDocument();
        });

        it('worst: 시세가 없으면 현재가 기준의 배지가 없고, 버튼을 눌러도 가격을 지어내지 않는다', () => {
            localStorage.clear();
            renderForm({ price: null });
            expect(screen.queryByRole('button', { name: '현재가 -5%' })).not.toBeInTheDocument();
            press('손절 가격 줄이기');
            expect(box('손절')).toHaveValue('');
        });
    });

    it('수량: 가진 것의 몇 %를 고르고, +, -는 팔 수 있는 수량 안에서 움직인다', () => {
        renderForm({ maxQuantity: 5 });
        const quantity = screen.getByRole('textbox', { name: '손절, 익절 수량' });
        const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
        press('50%');
        expect(quantity).toHaveValue('2');
        press('최대 5주');
        expect(quantity).toHaveValue('5');
        press('손절, 익절 수량 늘리기');
        expect(quantity).toHaveValue('5');
        press('손절, 익절 수량 줄이기');
        expect(quantity).toHaveValue('4');
        fireEvent.change(quantity, { target: { value: '1' } });
        press('손절, 익절 수량 줄이기');
        expect(quantity).toHaveValue('1');
    });

    it('worst: "최대"는 보유를 따라간다. 사이에 더 사면 그 주식에도 손절이 걸린다', () => {
        const { rerender } = renderForm({ maxQuantity: 40 });
        const quantity = screen.getByRole('textbox', { name: '손절, 익절 수량' });
        fireEvent.click(screen.getByRole('button', { name: '50%' }));
        rerender({ maxQuantity: 50 });
        // 고른 절반은 그때의 절반이다.
        expect(quantity).toHaveValue('20');
        fireEvent.click(screen.getByRole('button', { name: '50%' }));
        expect(quantity).toHaveValue('25');
        fireEvent.click(screen.getByRole('button', { name: '최대 50주' }));
        rerender({ maxQuantity: 60 });
        expect(quantity).toHaveValue('60');
    });

    it('1달러 미만은 배지와 +, - 모두 소수 넷째 자리까지다. 센트로 자르면 손절이 몇 %씩 어긋난다', () => {
        renderForm({ avgPrice: 0.5123, price: 0.52 });
        const stop = screen.getByRole('textbox', { name: '손절 가격' });
        fireEvent.click(screen.getByRole('button', { name: '평단 -5%' }));
        expect(stop).toHaveValue('0.4867');
        fireEvent.click(screen.getByRole('button', { name: '손절 가격 줄이기' }));
        expect(stop).toHaveValue('0.4816');
    });

    it('한 주뿐이면 몇 %를 골라도 한 주다', () => {
        renderForm({ maxQuantity: 1 });
        for (const name of ['10%', '50%', '최대 1주']) {
            fireEvent.click(screen.getByRole('button', { name }));
            expect(screen.getByRole('textbox', { name: '손절, 익절 수량' })).toHaveValue('1');
        }
    });

    it('팔 수 있는 수량이 바뀌면(일부 체결) 수량을 그 보유로 맞춘다', async () => {
        const user = humanUser();
        const { rerender } = renderForm();
        await user.click(screen.getByRole('button', { name: '평단 -5%' }));
        rerender({ maxQuantity: 7 });
        expect(screen.getByRole('textbox', { name: '손절, 익절 수량' })).toHaveValue('7');
        // 적던 가격은 그대로다.
        expect(screen.getByRole('textbox', { name: '손절 가격' })).toHaveValue('95.00');
    });

    it('그 가격에 팔리면 남는 손익을 보여준다. 수량을 모르면 비율만', async () => {
        const user = humanUser();
        renderForm();
        await user.click(screen.getByRole('button', { name: '평단 -5%' }));
        await user.click(screen.getByRole('button', { name: '평단 +10%' }));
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
            const button = screen.getByRole('button', { name: `평단 ${name}` });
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
            await user.type(screen.getByRole('textbox', { name: `${label} 가격` }), price);
            return user;
        };

        it('손절이 이미 있으면 하나 더 걸지 않고 그것을 옮긴다. 누르기 전에 바꾸는 것이라고 말한다', async () => {
            const { invalidate } = renderForm({ exits: [placed()] });
            const user = await put('손절', '95');
            await user.click(screen.getByRole('button', { name: '3주 손절 $95.00 바꾸기' }));
            await user.click(screen.getByRole('button', { name: /한 번 더 누르면/ }));
            await waitFor(() =>
                expect(mockedApi.amendCondition).toHaveBeenCalledWith(7, {
                    triggerPrice: 95,
                    quantity: 3,
                    filled: 0,
                    // 주문칸에서 오늘까지로 건 것이어도 여기서 옮기면 30일이다.
                    validDays: 30,
                }),
            );
            expect(mockedApi.createCondition).not.toHaveBeenCalled();
            await waitFor(() =>
                expect(onDone).toHaveBeenCalledWith(
                    { ok: true, text: '바꿨습니다. AAPL 3주, 손절 $95.00.' },
                    true,
                ),
            );
            expect(invalidate).toHaveBeenCalledWith({
                queryKey: ['conditions'],
                refetchType: 'active',
            });
        });

        it('worst: 바꾸는 사이 목록이 새 가격으로 다시 읽혀도, 무엇을 바꿨는지 확인한 그대로 말한다', async () => {
            let answer = (_: { order: ConditionalOrder }) => {};
            mockedApi.amendCondition.mockReturnValueOnce(
                new Promise((resolve) => (answer = resolve)),
            );
            const { rerender } = renderForm({ exits: [placed()] });
            const user = await put('손절', '95');
            await user.click(submitButton());
            await user.click(submitButton());
            const moved = placed({ triggerPrice: '95' });
            rerender({ exits: [moved] });
            await act(async () => answer({ order: moved }));
            expect(onDone).toHaveBeenCalledWith(
                { ok: true, text: '바꿨습니다. AAPL 3주, 손절 $95.00.' },
                true,
            );
        });

        it.each([
            ['canceled', '익절은 그사이 바꾸려던 만큼 체결돼 나머지를 취소했습니다.'],
            ['triggered', '익절은 바로 체결됐습니다.'],
        ])('worst: 고치는 사이 예약이 끝났으면(%s) 그렇게 말한다', async (status, text) => {
            const target = placed({ condition: 'price_gte', triggerPrice: '120' });
            mockedApi.amendCondition.mockResolvedValue({ order: { ...target, status } });
            renderForm({ exits: [target] });
            const user = await put('익절', '125');
            await user.click(submitButton());
            await user.click(submitButton());
            await waitFor(() => expect(onDone).toHaveBeenCalled());
            expect(onDone.mock.calls[0]![0].text).toContain(text);
        });

        it.each([
            ['일부만 걸렸다', 3, '익절은 3주만 메리츠에 주문됐습니다.'],
            ['다 걸렸다', 6, '익절은 메리츠에 주문됐습니다.'],
        ])(
            'worst: 앞서 4주가 체결된 익절을 옮겼다. 그 4주를 이번에 걸린 것으로 세지 않는다. %s',
            async (_name, quantity, text) => {
                const target = placed({
                    broker: 'meritz',
                    condition: 'price_gte',
                    triggerPrice: '120',
                    quantity: 6,
                    filledQuantity: 4,
                    state: 'placed',
                });
                mockedApi.amendCondition.mockResolvedValue({ order: { ...target, quantity } });
                renderForm({ broker: 'meritz', maxQuantity: 6, exits: [target] });
                const user = await put('익절', '125');
                await user.click(submitButton());
                await user.click(submitButton());
                await waitFor(() => expect(onDone).toHaveBeenCalled());
                expect(onDone.mock.calls[0]![0].text).toContain(text);
            },
        );

        it('worst: 10주 가운데 3주를 직접 판 뒤 옮겨 남은 7주가 모두 걸렸다. 일부만 걸렸다고 하지 않는다', async () => {
            const target = placed({
                broker: 'meritz',
                condition: 'price_gte',
                triggerPrice: '120',
                quantity: 10,
                filledQuantity: 0,
                state: 'placed',
            });
            mockedApi.amendCondition.mockResolvedValue({ order: { ...target, quantity: 7 } });
            renderForm({ broker: 'meritz', maxQuantity: 7, exits: [target] });
            const user = await put('익절', '125');
            await user.click(submitButton());
            await user.click(submitButton());
            await waitFor(() => expect(onDone).toHaveBeenCalled());
            expect(onDone.mock.calls[0]![0].text).toContain('익절은 메리츠에 주문됐습니다.');
        });

        it('worst: 예약은 아직 10주인데 보유는 체결을 먼저 알아 7주면, 7주에서 센 것이라고 보낸다', async () => {
            const target = placed({ condition: 'price_gte', triggerPrice: '120', quantity: 10 });
            renderForm({ maxQuantity: 7, exits: [target] });
            const user = await put('익절', '125');
            await user.click(submitButton());
            await user.click(submitButton());
            await waitFor(() => expect(mockedApi.amendCondition).toHaveBeenCalled());
            // 3주의 체결은 이미 알고 적은 것이다. 모른다고 하면 서버가 또 뺀다.
            expect(mockedApi.amendCondition.mock.calls[0]![1]).toMatchObject({
                quantity: 7,
                filled: 3,
            });
        });

        it('반대쪽을 따로 걸면 먼저 건 것과 짝이 된다', async () => {
            renderForm({ exits: [placed()] });
            const user = await put('익절', '120');
            expect(submitButton()).toHaveTextContent(/^3주 익절 \$120\.00 걸기$/);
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
            // 옮기는 것까지 "걸기"라고 하면 손절이 두 개 걸리는 줄 안다.
            expect(screen.getByText('걸어 둔 손절 2주는 3주가 됩니다.')).toHaveClass(
                'text-neutral-200',
            );
            await user.click(submitButton());
            expect(submitButton()).toHaveTextContent(
                /3주 손절 \$95\.00 바꾸고 익절 \$120\.00 걸기$/,
            );
            await user.click(submitButton());
            await waitFor(() => expect(mockedApi.createCondition).toHaveBeenCalledTimes(1));
            // 수량이 달랐어도 이번에 같이 건 둘은 짝이다. 하나가 나가면 나머지는 취소된다.
            expect(mockedApi.createCondition.mock.calls[0]![0].groupId).toBe('group-aaaa');
            expect(mockedApi.amendCondition.mock.calls).toEqual([
                [7, { triggerPrice: 95, quantity: 3, filled: 0, validDays: 30 }],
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
                [7, { triggerPrice: 95, quantity: 3, filled: 0, validDays: 30 }],
                [
                    8,
                    {
                        triggerPrice: 120,
                        quantity: 3,
                        filled: 0,
                        validDays: 30,
                        groupId: 'group-aaaa',
                    },
                ],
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
                [7, { triggerPrice: 95, quantity: 6, filled: 0, validDays: 30 }],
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
            const pair = [
                placed(),
                placed({ id: 8, condition: 'price_gte', triggerPrice: '120.5' }),
            ];
            const box = (label: string) => screen.getByRole('textbox', { name: `${label} 가격` });

            it('열면 걸어 둔 값과 그때의 손익이 보인다. 바꾼 쪽만 고친다', async () => {
                const user = humanUser();
                renderForm({ exits: pair });
                expect(box('손절')).toHaveValue('97.00');
                expect(box('익절')).toHaveValue('120.50');
                expect(screen.getByText('+$61.50 (+20.5%)')).toBeVisible();
                expect(submitButton()).toHaveTextContent('바꾼 것이 없습니다');
                expect(submitButton()).toBeDisabled();

                await user.type(box('익절'), '125');
                expect(screen.queryByText(/가 됩니다/)).not.toBeInTheDocument();
                await user.click(screen.getByRole('button', { name: '3주 익절 $125.00 바꾸기' }));
                await user.click(submitButton());
                await waitFor(() => expect(onDone).toHaveBeenCalled());
                expect(mockedApi.amendCondition.mock.calls).toEqual([
                    [8, { triggerPrice: 125, quantity: 3, filled: 0, validDays: 30 }],
                ]);
                expect(mockedApi.createCondition).not.toHaveBeenCalled();
            });

            it('분석의 가격을 한쪽에 넣어도 다른 쪽은 걸어 둔 그대로다', () => {
                renderForm({ exits: pair, first: withExitPrice(EMPTY_EXIT, 'stop', 95) });
                expect(box('손절')).toHaveValue('95.00');
                expect(box('익절')).toHaveValue('120.50');
                expect(submitButton()).toHaveTextContent(/^3주 손절 \$95\.00 바꾸기$/);
            });

            it('worst: 절반만 익절하려고 수량을 줄여도, 손대지 않은 손절은 그대로다. 같이 줄면 남은 주식에 손절이 없다', async () => {
                const user = humanUser();
                renderForm({ exits: [pair[0]!] });
                await user.click(screen.getByRole('button', { name: '50%' }));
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
                renderForm({ exits: pair });
                await user.type(screen.getByRole('textbox', { name: '손절, 익절 수량' }), '2');
                await user.type(box('손절'), '96');
                expect(
                    screen.getByText(
                        '걸어 둔 손절 3주는 2주가 됩니다. 걸어 둔 익절 $120.50 3주는 그대로입니다.',
                    ),
                ).toBeVisible();
                await user.click(submitButton());
                await user.click(submitButton());
                await waitFor(() => expect(onDone).toHaveBeenCalled());
                expect(mockedApi.amendCondition.mock.calls).toEqual([
                    [7, { triggerPrice: 96, quantity: 2, filled: 0, validDays: 30 }],
                ]);
            });

            it('worst: 위 목록에서 취소했으면 칸도 빈다. 익절만 바꾸려다 취소한 손절이 다시 걸리면 안 된다', async () => {
                const user = humanUser();
                const { rerender } = renderForm({ exits: pair });
                rerender({ exits: [pair[1]!] });
                expect(box('손절')).toHaveValue('');
                expect(box('손절')).toHaveAttribute('placeholder', '없음');
                await user.type(box('익절'), '125');
                expect(submitButton()).toHaveTextContent(/^3주 익절 \$125\.00 바꾸기$/);
            });

            it('worst: 바꾸지 않은 쪽은 따지지 않는다. 시간외에 손절가 아래로 내려온 가격이 익절을 고치는 것을 막으면 안 된다', async () => {
                const user = humanUser();
                renderForm({ exits: pair, price: 96 });
                expect(screen.queryByRole('alert')).not.toBeInTheDocument();
                await user.type(box('익절'), '125');
                expect(submitButton()).toBeEnabled();
                await user.type(box('손절'), '98');
                expect(screen.getByRole('alert')).toHaveTextContent('손절 가격은 현재가');
            });

            it('칸을 비우면 그쪽은 그대로 둔다', async () => {
                const user = humanUser();
                renderForm({ exits: pair });
                await user.clear(box('손절'));
                expect(box('손절')).toHaveValue('');
                expect(box('손절')).toHaveAttribute('placeholder', '그대로');
                expect(submitButton()).toHaveTextContent('바꾼 것이 없습니다');
            });

            it('worst: 손대지 않은 쪽에는 어떻게 걸리는지 적지 않는다. 증권사가 거절해 앱이 지켜보는 익절에 "주문"이라고 하면 안 된다', () => {
                renderForm({ exits: pair, quote: { marketOpen: true } });
                expect(screen.queryByText(/로 주문/)).not.toBeInTheDocument();
                // 고치면 그 가격으로 다시 낸다.
                fireEvent.click(screen.getByRole('button', { name: '익절 가격 늘리기' }));
                expect(
                    screen.getByText(/^익절은 지금 토스로 주문, 30일 동안$/),
                ).toBeInTheDocument();
            });

            it('worst: 버튼 위의 칸은 고쳐도 줄이 늘지 않는다. 자라면 위의 +를 덮는다', () => {
                renderForm({ exits: pair });
                const foot = submitButton().parentElement!;
                const count = foot.children.length;
                fireEvent.click(screen.getByRole('button', { name: '손절 가격 줄이기' }));
                fireEvent.click(screen.getByRole('button', { name: '익절 가격 늘리기' }));
                expect(submitButton()).toHaveTextContent(/^3주 손절 .+, 익절 .+ 바꾸기$/);
                fireEvent.click(screen.getByRole('button', { name: '손절, 익절 수량 줄이기' }));
                expect(foot.children).toHaveLength(count);
            });

            it('worst: 증권사가 받지 않아 시장가로 나갈 익절을 지정가라고 적지 않는다. 고치면 지정가로 다시 낸다', () => {
                renderForm({ exits: [{ ...pair[1]!, state: 'watching' }] });
                const how = () => screen.getAllByTestId('price-role')[1]!.parentElement;
                expect(how()).toHaveTextContent('익절 시장가');
                fireEvent.click(screen.getByRole('button', { name: '익절 가격 늘리기' }));
                expect(how()).toHaveTextContent('익절 지정가');
            });

            it('기준을 바꿔도 걸어 둔 가격은 그대로다. +, -는 거기서부터 움직인다', () => {
                renderForm({ exits: pair });
                const group = screen.getByRole('radiogroup', { name: '손절 가격 기준' });
                fireEvent.click(within(group).getByRole('radio', { name: '현재가' }));
                expect(box('손절')).toHaveValue('97.00');
                expect(submitButton()).toHaveTextContent('바꾼 것이 없습니다');
                fireEvent.click(within(group).getByRole('radio', { name: '평단' }));
                fireEvent.click(screen.getByRole('button', { name: '손절 가격 줄이기' }));
                expect(submitButton()).toHaveTextContent(/^3주 손절 \$96\.00 바꾸기$/);
            });

            it.each([
                ['보유의 일부에만 걸었다', [placed({ quantity: 2 })]],
                [
                    '둘로 나눠 걸었다',
                    [placed({ quantity: 3 }), placed({ id: 9, quantity: 3, triggerPrice: '90' })],
                ],
                ['시가 대비 %다', [placed({ triggerPrice: null, triggerPct: '-3' })]],
            ])('어느 것을 고칠지 정할 수 없으면 비워 두고 그렇게 적는다: %s', (_name, exits) => {
                renderForm({ exits });
                expect(box('손절')).toHaveValue('');
                expect(box('손절')).toHaveAttribute('placeholder', '그대로');
                expect(box('익절')).toHaveAttribute('placeholder', '없음');
            });

            it('센트보다 잘게 건 가격도 그대로 적는다. 반올림하면 바꾸지 않았는데 바꾼 것이 된다', () => {
                renderForm({ exits: [placed({ triggerPrice: '97.125' })] });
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

        it('누르면 그쪽 칸에 들어가고, 다른 쪽에 적은 것은 남아 같이 걸린다', async () => {
            const user = humanUser();
            renderForm({ levels });
            await user.click(screen.getByRole('button', { name: '평단 +10%' }));
            await user.click(screen.getByRole('button', { name: '지지 $98.00' }));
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
