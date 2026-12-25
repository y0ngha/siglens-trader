import { useState } from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Waiting } from '../MyOrders';
import { OrderPanel } from '../OrderPanel';
import { PercentField, PriceField, QuantityField } from '../PriceField';
import { StopTargetForm } from '../StopTargetForm';
import { api, type Account, type ManualOrder, type Quote } from '@/lib/api';
import { memoryStorage } from '@/lib/__tests__/memory-storage';
import {
    EMPTY_EXIT,
    readExitBasis,
    rememberExitBasis,
    toDailyPct,
    type DailyPct,
} from '@/lib/trade';

vi.mock('lightweight-charts', () => ({}));
vi.mock('@/lib/api', async (orig) => ({
    ...(await orig<typeof import('@/lib/api')>()),
    api: { getQuote: vi.fn() },
}));

beforeEach(() => vi.stubGlobal('localStorage', memoryStorage()));
afterEach(() => void vi.unstubAllGlobals());

const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const box = () => screen.getByRole<HTMLInputElement>('textbox', { name: '가격' });

describe('PriceField', () => {
    type Props = Partial<Parameters<typeof PriceField>[0]>;
    function Harness({ first = '', ...props }: Props & { first?: string }) {
        const [text, setText] = useState(first);
        return (
            <PriceField
                label="가격"
                value={text}
                price={200}
                avgPrice={180}
                basisOf="target"
                presets={[{ percents: [5, 10], levels: [] }]}
                onType={setText}
                {...props}
            />
        );
    }

    it('이름 아래에 평단에서의 손익과 현재가에서의 거리를 적는다', () => {
        const { unmount } = render(<Harness first="198" shares={3} />);
        expect(screen.getByText('+$54.00 (+10.0%)')).toHaveClass('text-green-400');
        expect(screen.getByText('현재가에서 -1.0%')).toBeInTheDocument();
        fireEvent.change(box(), { target: { value: '171' } });
        expect(screen.getByText('-$27.00 (-5.0%)')).toHaveClass('text-red-400');
        fireEvent.change(box(), { target: { value: '200' } });
        expect(screen.getAllByText('현재가')).toHaveLength(2);
        // 비었으면 지어내지 않는다.
        fireEvent.change(box(), { target: { value: '' } });
        expect(screen.queryByText(/현재가에서|\$/)).not.toBeInTheDocument();
        unmount();
        // 수량을 지운 동안에는 금액 없이 몇 %인지만.
        render(<Harness first="198" shares={0} />);
        expect(screen.getByText('+10.0%')).toBeInTheDocument();
    });

    it('사는 가격이거나 평단을 모르면 손익이 없다', () => {
        const { container, rerender } = render(<Harness first="198" />);
        const row = container.querySelector('.\\@container')!;
        expect(row).toHaveTextContent(/^가격 현재가에서 -1\.0%−\+$/);
        rerender(<Harness first="198" shares={3} avgPrice={null} />);
        expect(row).toHaveTextContent(/^가격 현재가에서 -1\.0%−\+$/);
    });

    it('손익은 한 줄을 넘지 않게 천 달러부터 센트를 뺀다. 두 줄이 되면 아래의 버튼이 밀려난다', () => {
        const { rerender } = render(<Harness first="198.01" shares={55} />);
        expect(screen.getByText('+$990.55 (+10.0%)')).toBeInTheDocument();
        rerender(<Harness first="198.01" shares={100} />);
        expect(screen.getByText('+$1,801 (+10.0%)')).toBeInTheDocument();
        fireEvent.change(box(), { target: { value: '161.99' } });
        expect(screen.getByText('-$1,801 (-10.0%)')).toBeInTheDocument();
    });

    it('+, −는 고른 기준에서 1%씩, 정수 %에 맞춘다. 기준을 바꾸면 바로 그 기준이다', () => {
        render(<Harness first="200" />);
        press('가격 늘리기');
        expect(box()).toHaveValue('202.00');
        // worst: 적힌 가격은 그대로인데 버튼이 앞의 기준으로 움직이면 안 된다.
        fireEvent.click(screen.getByRole('radio', { name: '평단' }));
        expect(box()).toHaveValue('202.00');
        press('가격 늘리기');
        // $202는 평단 $180에서 +12.2%다.
        expect(box()).toHaveValue('203.40');
        press('가격 줄이기');
        press('가격 줄이기');
        expect(box()).toHaveValue('199.80');
        expect(readExitBasis('target')).toBe('avg');
    });

    it('worst: 같은 기준을 쓰는 칸은 함께 바뀐다. 보이는 기준과 다른 데서 움직이면 안 된다', () => {
        render(
            <>
                <Harness first="190" />
                <Harness label="마지막 가격" first="210" presets={undefined} />
            </>,
        );
        fireEvent.click(screen.getByRole('radio', { name: '평단' }));
        press('마지막 가격 늘리기');
        // $210은 평단 $180에서 +16.7%다.
        expect(screen.getByRole('textbox', { name: '마지막 가격' })).toHaveValue('210.60');
    });

    it('비었으면 현재가에서, 따로 정한 가격이 있으면 거기서 시작한다', () => {
        const { unmount } = render(<Harness />);
        press('가격 줄이기');
        expect(box()).toHaveValue('198.00');
        unmount();
        render(<Harness start={190} />);
        press('가격 줄이기');
        // $190은 현재가에서 -5%다.
        expect(box()).toHaveValue('188.00');
    });

    it('worst: 시세를 못 읽어도 적은 가격에서는 움직인다. 적은 것도 없으면 가만히 있는다', () => {
        render(<Harness price={null} avgPrice={null} />);
        press('가격 늘리기');
        expect(box()).toHaveValue('');
        fireEvent.change(box(), { target: { value: '50' } });
        press('가격 늘리기');
        expect(box()).toHaveValue('50.50');
        expect(screen.queryByRole('button', { name: /^현재가/ })).not.toBeInTheDocument();
    });

    it('worst: 평단이 없으면 흐리게 두고 현재가에서 잰다. 앞에서 평단을 골랐어도 그렇다', () => {
        rememberExitBasis('target', 'avg');
        const { rerender } = render(<Harness avgPrice={null} />);
        expect(screen.getByRole('radio', { name: '평단' })).toBeDisabled();
        expect(screen.getByRole('radio', { name: '현재가' })).toBeChecked();
        press('현재가 +10%');
        expect(box()).toHaveValue('220.00');
        // 사고 나면 고른 기준으로 돌아온다.
        rerender(<Harness />);
        expect(screen.getByRole('radio', { name: '평단' })).toBeChecked();
        press('평단 +10%');
        expect(box()).toHaveValue('198.00');
    });

    it('적고, 옮기고, 고르는 것을 따로 알린다. 고를 수 없는 배지는 흐리다', () => {
        const [onType, onStep, onPick] = [vi.fn(), vi.fn(), vi.fn()];
        const level = { price: 190, kind: 'support', name: '지지' } as const;
        render(
            <Harness
                {...{ first: '200', onType, onStep, onPick }}
                presets={[{ percents: [5, 10], levels: [level], isBlocked: (to) => to > 215 }]}
            />,
        );
        fireEvent.change(box(), { target: { value: '201' } });
        press('가격 늘리기');
        press('현재가 +5%');
        press('지지 $190.00');
        expect(onType.mock.calls).toEqual([['201']]);
        expect(onStep.mock.calls).toEqual([['202.00']]);
        expect(onPick.mock.calls).toEqual([['210.00'], ['190.00']]);
        expect(screen.getByRole('button', { name: '현재가 +10%' })).toBeDisabled();
    });

    it('1달러 미만은 소수 넷째 자리까지다', () => {
        render(<Harness first="0.52" price={0.52} avgPrice={0.5} shares={100} />);
        press('가격 늘리기');
        expect(box()).toHaveValue('0.5252');
    });

    it('현재가에서 30% 넘게 떨어진 가격은 노란색이다. 배지로 고르는 만큼은 아니다', () => {
        render(<Harness first="240" />);
        expect(screen.getByText('현재가에서 +20.0%')).not.toHaveClass('text-yellow-500');
        fireEvent.change(box(), { target: { value: '20' } });
        expect(screen.getByText('현재가에서 -90.0%')).toHaveClass('text-yellow-500');
    });
});

it('시장가면 가격 없이 기준과 배지만 있다. 누르면 그 가격이다', () => {
    const onPick = vi.fn();
    render(
        <PriceField
            label="가격"
            value={null}
            price={200}
            avgPrice={180}
            basisOf="buy"
            presets={[{ percents: [-5], levels: [] }]}
            onType={vi.fn()}
            onPick={onPick}
        />,
    );
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    press('현재가 -5%');
    fireEvent.click(screen.getByRole('radio', { name: '평단' }));
    press('평단 -5%');
    expect(onPick.mock.calls).toEqual([['190.00'], ['171.00']]);
});

describe('QuantityField', () => {
    const setup = (over: Partial<Parameters<typeof QuantityField>[0]> = {}) => {
        const onChange = vi.fn();
        const field = { value: '3', max: 10, onChange, ...over };
        render(<QuantityField {...field} />);
        return onChange;
    };
    it('최대의 몇 %를 적는다. 한 주보다 적어지지 않는다', () => {
        const onChange = setup({ max: 5 });
        for (const name of ['10%', '50%', '최대 5주']) press(name);
        expect(onChange.mock.calls).toEqual([['1'], ['2'], ['5']]);
    });
    it('worst: 파는 수량은 +로 최대를 넘지 않는다. 넘게 적었으면 최대로 돌아온다', () => {
        const onChange = setup({ value: '10', isCapped: true });
        press('수량 늘리기');
        expect(onChange).toHaveBeenLastCalledWith('10');
    });
    it('사는 수량은 최대를 넘을 수 있다. 걸어 두는 매수의 현금은 나갈 때의 것이다', () => {
        const onChange = setup({ value: '10' });
        press('수량 늘리기');
        expect(onChange).toHaveBeenLastCalledWith('11');
    });
    it.each([
        [null, '최대'],
        [0, '최대 0주'],
    ])('최대를 모르거나(%s) 없으면 고를 수 없다', (max, name) => {
        setup({ max });
        for (const text of ['50%', name]) {
            expect(screen.getByRole('button', { name: text })).toBeDisabled();
        }
    });
});

describe('종가나 시가에서 몇 %', () => {
    type Props = Partial<Parameters<typeof PriceField>[0]>;
    type Daily = NonNullable<Props['daily']>;
    const onDaily = vi.fn();
    beforeEach(() => onDaily.mockReset());
    function useDaily(first: number, over: Partial<Daily> = {}): Daily {
        const [value, onChange] = useState<DailyPct>(() => toDailyPct(first));
        return { basis: 'prev_close', at: 210, isOpen: true, value, onChange, ...over };
    }
    function Harness({
        first = 5,
        over,
        ...props
    }: Props & { first?: number; over?: Partial<Daily> }) {
        return (
            <PriceField
                label="가격"
                name="익절"
                value="195.00"
                price={200}
                avgPrice={180}
                basisOf="target"
                shares={3}
                presets={[
                    { percents: [5, 10], levels: [] },
                    { percents: [-3], levels: [] },
                ]}
                onType={vi.fn()}
                daily={useDaily(first, over)}
                onDaily={onDaily}
                {...props}
            />
        );
    }
    /** 걸어 둔 % 예약을 고치는 칸. */
    function Placed({ first }: { first: number }) {
        const daily = useDaily(first);
        return <PercentField name="손절" daily={daily} avgPrice={180} percents={[-3, -5]} />;
    }
    const field = () => screen.getByRole<HTMLInputElement>('textbox', { name: '퍼센트' });
    const shown = () => field().parentElement!.textContent!.replace('%', `${field().value}%`);

    it('가격칸과 같은 자리에 같은 것이 있다: 하는 일, 손익, 지금 기준의 가격', () => {
        render(<Harness how="지정가" />);
        expect(screen.getByTestId('price-role')).toHaveClass('text-green-400');
        expect(screen.getByText('지정가')).toBeInTheDocument();
        expect(screen.getByText('+$90.00 (+16.7%)')).toBeInTheDocument();
        expect(screen.getByText('지금 기준 $210.00')).toBeInTheDocument();
        expect(shown()).toBe('+5%');
        // 가격은 그동안 보이지 않는다.
        expect(screen.queryByRole('textbox', { name: '가격' })).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: '종가 +5%' })).toHaveAttribute(
            'aria-pressed',
            'true',
        );
    });

    it('부호와 단위는 고치지 않는다. 그 옆을 눌러도 숫자를 고칠 수 있다', async () => {
        const user = userEvent.setup();
        render(<Harness first={-3} />);
        expect(shown()).toBe('-3%');
        // 화면을 읽을 때도 방향이 들린다.
        expect(field()).toHaveAccessibleDescription('-3%');
        await user.click(field().parentElement!);
        expect(field()).toHaveFocus();
        await user.keyboard('12.5');
        expect(shown()).toBe('-12.5%');
        expect(field()).toHaveStyle({ width: '4ch' });
    });

    it('배지와 +, −로 방향까지 바꾼다', () => {
        render(<Harness first={1} />);
        press('퍼센트 줄이기');
        expect(shown()).toBe('-1%');
        press('퍼센트 늘리기');
        expect(shown()).toBe('+1%');
        press('종가 -3%');
        expect(shown()).toBe('-3%');
    });

    it('기준을 바꾸면 알린다. 현재가와 평단은 고른 것까지 기억한다', () => {
        render(<Harness />);
        expect(screen.getByRole('radio', { name: '종가' })).toBeChecked();
        fireEvent.click(screen.getByRole('radio', { name: '시가' }));
        expect(onDaily).toHaveBeenLastCalledWith('open');
        fireEvent.click(screen.getByRole('radio', { name: '평단' }));
        expect(onDaily).toHaveBeenLastCalledWith(null);
        expect(readExitBasis('target')).toBe('avg');
    });

    it('worst: 이미 건 예약이면 기준도 방향도 바꿀 수 없다', () => {
        render(<Placed first={-1} />);
        expect(screen.queryByRole('radio')).not.toBeInTheDocument();
        press('퍼센트 늘리기');
        expect(shown()).toBe('-1%');
        press('퍼센트 줄이기');
        expect(shown()).toBe('-2%');
        press('종가 -5%');
        expect(shown()).toBe('-5%');
    });

    it('기준을 모르면 가격과 손익을 지어내지 않는다', () => {
        const { rerender } = render(<Harness over={{ at: null }} />);
        expect(screen.getByText('종가 확인 중')).toBeInTheDocument();
        rerender(<Harness over={{ at: null, basis: 'open' }} />);
        expect(screen.getByText('시가 확인 중')).toBeInTheDocument();
        rerender(<Harness over={{ at: null, basis: 'open', isOpen: false }} />);
        expect(screen.getByText('시가는 개장 때 정해짐')).toBeInTheDocument();
        expect(screen.queryByText(/\$/)).not.toBeInTheDocument();
    });

    it('사는 것이거나 평단을 모르면 손익이 없다. 평단은 흐리다', () => {
        const { rerender } = render(<Harness shares={undefined} />);
        expect(screen.queryByText(/16\.7%/)).not.toBeInTheDocument();
        rerender(<Harness avgPrice={null} />);
        expect(screen.queryByText(/16\.7%/)).not.toBeInTheDocument();
        expect(screen.getByRole('radio', { name: '평단' })).toBeDisabled();
    });
});

describe('세 곳이 같다: 매도 창, 손절과 익절 창, 대기 목록의 정정', () => {
    const quote = { symbol: 'AAPL', price: 200, marketOpen: true, session: 'regular' } as Quote;
    const holding = {
        symbol: 'AAPL',
        quantity: 10,
        avgPrice: 180,
        currentPrice: 200,
        botQuantity: 0,
        manualQuantity: 10,
        manualAvgPrice: 180,
    };
    const account: Account = { broker: 'toss', cash: 1000, error: null, holdings: [holding] };
    const wrap = (node: React.ReactNode) =>
        render(<QueryClientProvider client={new QueryClient()}>{node}</QueryClientProvider>);
    const places = {
        '매도 창': () => {
            wrap(
                <OrderPanel
                    account={account}
                    symbol="AAPL"
                    holding={holding}
                    pendingSell={0}
                    quote={quote}
                    firstSide="sell"
                    book={false}
                    start={{ price: 210, reads: 'limit' }}
                    onResult={vi.fn()}
                />,
            );
            fireEvent.change(screen.getByRole('textbox', { name: '수량' }), {
                target: { value: '10' },
            });
            return '가격';
        },
        '손절과 익절 창': () => {
            wrap(
                <StopTargetForm
                    broker="toss"
                    symbol="AAPL"
                    avgPrice={180}
                    price={200}
                    maxQuantity={10}
                    exits={[]}
                    levels={[]}
                    quote={quote}
                    draft={{ ...EMPTY_EXIT, target: '210.00' }}
                    onDraft={vi.fn()}
                    onDone={vi.fn()}
                />,
            );
            return '익절 가격';
        },
        '대기 목록의 정정': async () => {
            vi.mocked(api).getQuote.mockResolvedValue(quote);
            const order = {
                id: 1,
                broker: 'toss',
                symbol: 'AAPL',
                side: 'sell',
                quantity: 10,
                limitPrice: '210',
                status: 'pending',
                filledQuantity: 0,
            } as ManualOrder;
            wrap(<Waiting orders={[order]} reservations={[]} accounts={[account]} />);
            press('AAPL 매도 10주 정정');
            await screen.findByText('현재가에서 +5.0%');
            return '가격';
        },
    };

    it.each(Object.keys(places) as Array<keyof typeof places>)('%s', async (name) => {
        const label = await places[name]();
        const input = screen.getByRole('textbox', { name: label });
        expect(input).toHaveValue('210.00');
        const chips = within(screen.getByRole('group', { name: `${label} 고르기` }));
        // 날마다 바뀌는 기준은 새로 거는 주문에만 있다. 걸어 둔 가격을 옮기는 두 곳에서는 % 예약으로 바꿀 수 없다.
        expect(chips.getAllByRole('radio').map((r) => r.textContent)).toEqual([
            '현재가',
            '평단',
            ...(name === '매도 창' ? ['종가', '시가'] : []),
        ]);
        const texts = chips.getAllByRole('button').map((b) => b.textContent);
        expect(texts.slice(0, 3)).toEqual(['+5%', '+10%', '+20%']);
        const row = input.closest('.\\@container')!;
        expect(row).toHaveTextContent('+$300.00 (+16.7%)현재가에서 +5.0%');
    });
});
