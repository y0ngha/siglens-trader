import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MyPosition } from '../MyPosition';
import { api, type AccountHolding, type ConditionalOrder } from '@/lib/api';
import { EMPTY_EXIT } from '@/lib/trade';

vi.mock('lightweight-charts', () => ({}));
vi.mock('@/lib/api', async (orig) => ({
    ...(await orig<typeof import('@/lib/api')>()),
    api: {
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
        // 끝나기 7일 전부터는 언제까지인지도 적는다. 날짜를 박아 두면 그때부터 시험이 실패한다.
        expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
        createdAt: new Date().toISOString(),
        note: null,
        ...over,
    }) as ConditionalOrder;

const onExit = vi.fn();
function renderPosition(over: Partial<Parameters<typeof MyPosition>[0]> = {}) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
        <QueryClientProvider client={client}>
            <MyPosition
                broker="meritz"
                holding={holding()}
                price={2.62}
                exits={[]}
                onExit={onExit}
                {...over}
            />
        </QueryClientProvider>,
    );
    return screen.getByRole('region', { name: '내 보유' });
}

beforeEach(() => {
    vi.resetAllMocks();
    mocked.getPositions.mockResolvedValue([]);
    mocked.getStatus.mockResolvedValue({ tradingEnabled: true } as never);
});

describe('MyPosition', () => {
    it('수량, 평단, 손익과 걸어 둔 것이 없다는 것을 보여준다. 누르면 거는 창을 연다', async () => {
        const box = renderPosition();
        expect(box).toHaveTextContent('메리츠 100주, 평단 $2.90-$28.00 (-9.66%)');
        expect(within(box).getByText('-$28.00').parentElement).toHaveClass('text-red-400');
        await userEvent.click(within(box).getByRole('button', { name: '손절, 익절 없음 걸기' }));
        // 이미 평단 대비 손절이 지난 가격이라, 가격으로 정하는 칸이 열린다.
        expect(onExit).toHaveBeenCalledWith({ ...EMPTY_EXIT, mode: 'price' });
    });

    it('걸어 둔 손절, 익절은 한 줄로 보이고 고칠 수 있다', () => {
        const box = renderPosition({
            exits: [exit(), exit({ id: 8, condition: 'price_gte', triggerPrice: '3' })],
        });
        expect(
            within(box).getByRole('button', { name: '손절 $2.37, 익절 $3.00 수정' }),
        ).toBeInTheDocument();
    });

    it('봇 몫이 섞여 있으면 내 몫만 센다. 수량도 평단도 손익도', () => {
        const mixed = { botQuantity: 40, manualQuantity: 60, manualAvgPrice: 2.5 };
        const box = renderPosition({ holding: holding(mixed) });
        expect(box).toHaveTextContent('메리츠 60주, 평단 $2.50+$7.20 (+4.80%)');
        expect(
            within(box).getByRole('button', { name: '내 60주: 손절, 익절 없음 걸기' }),
        ).toBeInTheDocument();
    });

    it('1주가 안 되는 내 주식을 봇의 것이라고 하지 않는다', () => {
        const box = renderPosition({
            holding: holding({
                quantity: 5.4,
                botQuantity: 5,
                manualQuantity: 0,
                manualAvgPrice: 2.5,
            }),
        });
        expect(box).toHaveTextContent('메리츠 0.4주, 평단 $2.50');
        expect(box).not.toHaveTextContent('(봇)');
    });

    it('내 평단을 셀 수 없으면 계좌 전체로 적고 그렇다고 말한다', () => {
        const box = renderPosition({
            holding: holding({ botQuantity: 40, manualQuantity: 60, manualAvgPrice: null }),
        });
        expect(box).toHaveTextContent('메리츠 100주 (내 60주, 봇 40주), 봇 포함 평단 $2.90-$28.00');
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
            const facts = (await within(box).findByText('마감 때 매도')).closest('dl')!;
            expect(facts).toHaveTextContent(
                /^봇40주마감 때 매도\$2\.75 넘으면손절\$2\.10보유 기한3 \/ 10거래일$/,
            );
        });

        it('자동매매가 꺼져 있으면 봇이 손절도 하지 않는다고 말한다', async () => {
            mocked.getPositions.mockResolvedValue([position]);
            mocked.getStatus.mockResolvedValue({ tradingEnabled: false } as never);
            const box = renderPosition({ holding: mixed });
            expect(await within(box).findByText(/자동매매가 꺼져 있어/)).toBeInTheDocument();
            expect(box).not.toHaveTextContent('마감 때 매도');
        });
    });

    it('평단에서 멀지 않으면 평단 대비 %로 정하는 칸이 열린다. 걸어 둔 것이 있으면 그 가격이 보이게 연다', async () => {
        const box = renderPosition({ price: 2.88 });
        await userEvent.click(within(box).getByRole('button'));
        expect(onExit).toHaveBeenCalledWith(EMPTY_EXIT);
        cleanup();
        const placed = renderPosition({ price: 2.88, exits: [exit()] });
        await userEvent.click(within(placed).getByRole('button', { name: /수정$/ }));
        expect(onExit).toHaveBeenLastCalledWith({ ...EMPTY_EXIT, mode: 'price' });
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
