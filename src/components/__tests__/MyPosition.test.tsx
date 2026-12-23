import { render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MyPosition } from '../MyPosition';
import { api, type AccountHolding, type ConditionalOrder } from '@/lib/api';
import type { ExitDraft } from '@/lib/trade';
import { humanUser } from '@/test-utils/human-user';

vi.mock('lightweight-charts', () => ({}));
vi.mock('@/lib/api', async (orig) => ({
    ...(await orig<typeof import('@/lib/api')>()),
    api: {
        createCondition: vi.fn(),
        cancelCondition: vi.fn(),
        getPositions: vi.fn(),
        getStatus: vi.fn(),
    },
}));
const mocked = vi.mocked(api);

const holding = (over: Partial<AccountHolding> = {}): AccountHolding => ({
    symbol: 'LAES',
    quantity: 100,
    avgPrice: 2.9,
    currentPrice: 2.62,
    botQuantity: 0,
    manualQuantity: 100,
    ...over,
});
const exit = (over: Partial<ConditionalOrder> = {}) =>
    ({
        id: 7,
        broker: 'meritz',
        symbol: 'LAES',
        side: 'sell',
        quantity: 100,
        condition: 'price_lte',
        triggerPrice: '2.37',
        triggerBasis: null,
        triggerPct: null,
        status: 'active',
        expiresAt: '2027-01-22T00:30:00Z',
        createdAt: '2026-12-23T00:30:00Z',
        note: null,
        ...over,
    }) as ConditionalOrder;

type Props = Partial<Parameters<typeof MyPosition>[0]>;
function Harness(over: Props) {
    const [draft, setDraft] = useState<ExitDraft | null>(null);
    return (
        <MyPosition
            broker="meritz"
            holding={holding()}
            price={2.62}
            exits={[]}
            levels={[{ price: 2.34, kind: 'support', note: 'EMA60' }]}
            draft={draft}
            onDraft={setDraft}
            {...over}
        />
    );
}
function renderPosition(over: Props = {}) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
        <QueryClientProvider client={client}>
            <Harness {...over} />
        </QueryClientProvider>,
    );
    return screen.getByRole('region', { name: '내 보유' });
}

afterEach(() => vi.useRealTimers());
beforeEach(() => {
    vi.resetAllMocks();
    mocked.getPositions.mockResolvedValue([]);
    mocked.getStatus.mockResolvedValue({ tradingEnabled: true } as never);
    mocked.createCondition.mockResolvedValue({ order: {} as never });
    mocked.cancelCondition.mockResolvedValue({ order: {} as never });
});

describe('MyPosition', () => {
    it('수량, 평단, 손익과 걸어 둔 것이 없다는 것을 보여준다', () => {
        const box = renderPosition();
        expect(box).toHaveTextContent('메리츠 100주 평단 $2.90');
        expect(within(box).getByText('-$28.00 (-9.66%)')).toHaveClass('text-red-400');
        expect(box).toHaveTextContent('걸어 둔 손절, 익절 없음');
        // 접혀 있으면 칸을 만들지 않는다.
        expect(within(box).queryByRole('textbox')).not.toBeInTheDocument();
    });

    it('누르면 그 자리에서 열리고, 분석의 가격으로 손절을 건다', async () => {
        const user = humanUser();
        const box = renderPosition();
        const toggle = within(box).getByRole('button', { name: /손절, 익절 걸기/ });
        expect(toggle).toHaveAttribute('aria-expanded', 'false');
        await user.click(toggle);
        expect(toggle).toHaveAttribute('aria-expanded', 'true');
        await user.click(within(box).getByRole('button', { name: '지지 $2.34' }));
        await user.click(within(box).getByRole('button', { name: '손절 $2.34 걸기' }));
        await user.click(within(box).getByRole('button', { name: /한 번 더 누르면/ }));
        expect(mocked.createCondition).toHaveBeenCalledWith(
            expect.objectContaining({
                broker: 'meritz',
                symbol: 'LAES',
                quantity: 100,
                condition: 'price_lte',
                triggerPrice: 2.34,
            }),
        );
        // 걸고 나면 접는다. 걸린 것은 위의 한 줄에 보인다.
        expect(await within(box).findByRole('status')).toHaveTextContent('걸었습니다.');
        expect(within(box).queryByRole('textbox')).not.toBeInTheDocument();
    });

    it('걸어 둔 손절, 익절은 접힌 채로도 보이고, 열면 그 자리에서 취소한다', async () => {
        const user = humanUser();
        const box = renderPosition({
            exits: [exit(), exit({ id: 8, condition: 'price_gte', triggerPrice: '3' })],
        });
        expect(box).toHaveTextContent('손절 $2.37, 익절 $3.00수정');
        expect(within(box).queryByRole('list')).not.toBeInTheDocument();
        await user.click(within(box).getByRole('button', { name: /수정$/ }));
        const rows = within(box).getAllByRole('listitem');
        expect(rows).toHaveLength(2);
        expect(rows[0]).toHaveTextContent('$2.37 이하가 되면');
        // 이미 이 종목을 보고 있으니 행은 버튼이 아니다.
        expect(within(box).queryByRole('button', { name: 'LAES 열기' })).not.toBeInTheDocument();
        await user.click(within(rows[0]!).getByRole('button', { name: /취소$/ }));
        expect(mocked.cancelCondition).toHaveBeenCalledWith(7);
    });

    it('봇 몫이 섞여 있으면 따로 적고, 손절과 익절은 내 몫까지만 건다', async () => {
        const box = renderPosition({ holding: holding({ botQuantity: 40, manualQuantity: 60 }) });
        // 증권사의 평단은 계좌 전체의 것이다.
        expect(box).toHaveTextContent('메리츠 100주 (봇 40주) 봇 포함 평단 $2.90');
        await humanUser().click(within(box).getByRole('button'));
        expect(box).toHaveTextContent('최대 60주');
    });

    it.each([
        ['봇이 산 주식뿐', { botQuantity: 100, manualQuantity: 0 }],
        ['평단을 모름', { avgPrice: 0 }],
    ])('worst: %s이면 걸 수 없다. 수량만 보여준다', (_name, over) => {
        const box = renderPosition({ holding: holding(over) });
        expect(box).toHaveTextContent('메리츠 100주');
        expect(within(box).queryByRole('button')).not.toBeInTheDocument();
    });

    describe('봇이 산 주식', () => {
        const mixed = holding({ botQuantity: 40, manualQuantity: 60 });
        const position = {
            symbol: 'LAES',
            broker: 'meritz',
            targetPrice: '2.75',
            stopPrice: '2.10',
            exitRule: 'mr',
            maxHoldDays: 10,
            holdDays: 3,
        } as never;

        it('봇이 언제 파는지 같이 적는다. 손절을 따로 걸어야 하는지 헷갈리지 않게', async () => {
            mocked.getPositions.mockResolvedValue([position]);
            const box = renderPosition({ holding: mixed });
            expect(
                await within(box).findByText(
                    '봇 40주: 마감 전 $2.75(5일선) 위면 매도, 늦어도 10거래일째(오늘 3일째), 손절 $2.10',
                ),
            ).toBeInTheDocument();
        });

        it('자동매매가 꺼져 있으면 봇이 손절도 하지 않는다고 말한다', async () => {
            mocked.getPositions.mockResolvedValue([position]);
            mocked.getStatus.mockResolvedValue({ tradingEnabled: false } as never);
            const box = renderPosition({ holding: mixed });
            expect(await within(box).findByText(/자동매매가 꺼져 있어/)).toBeInTheDocument();
            expect(box).not.toHaveTextContent('5일선');
        });
    });

    it('이미 평단 대비 손절이 지난 가격이면 가격으로 정하는 칸이 열린다', async () => {
        const box = renderPosition({ price: 2.1 });
        await humanUser().click(within(box).getByRole('button'));
        expect(within(box).getByRole('radio', { name: /가격/ })).toBeChecked();
    });

    it('손절이 내 주식보다 적게 걸려 있으면 수량을 적고 눈에 띄게 한다', () => {
        const box = renderPosition({ exits: [exit({ quantity: 30 })] });
        expect(within(box).getByText('손절 $2.37 (30주)')).toHaveClass('text-yellow-500');
    });

    it('worst: 예약을 아직 못 읽었으면 "없음"이라고 하지 않는다', () => {
        const box = renderPosition({ exits: null });
        expect(box).toHaveTextContent('예약 확인 중…');
        expect(box).not.toHaveTextContent('없음');
    });

    it('worst: 시세를 못 읽으면 손익을 적지 않는다', () => {
        const box = renderPosition({ price: null });
        expect(box).toHaveTextContent('평단 $2.90');
        expect(box).not.toHaveTextContent('%');
    });
});
