import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { LevelChips, PriceLadder } from '../PriceLadder';

vi.mock('lightweight-charts', () => ({}));

type Props = Parameters<typeof PriceLadder>[0];
const levels: Props['levels'] = [
    { price: 2.37, kind: 'support', note: '매물대 하단' },
    { price: 2.05, kind: 'stop' },
    { price: 2.55, kind: 'entry' },
    { price: 2.75, kind: 'resistance', note: '20일선' },
    { price: 3.01, kind: 'resistance', note: '피벗 R2' },
    { price: 3.2, kind: 'target' },
];
function renderLadder(over: Partial<Props> = {}) {
    const onPick = vi.fn();
    render(
        <PriceLadder
            price={2.62}
            levels={levels}
            orders={[]}
            avgPrice={2.9}
            quantity={100}
            canSell
            onPick={onPick}
            {...over}
        />,
    );
    const rows = within(screen.getByRole('list', { name: '지지와 저항' })).getAllByRole('listitem');
    return { onPick, rows: rows.map((r) => r.textContent) };
}

describe('PriceLadder', () => {
    it('높은 가격부터 한 줄씩: 분석이 낸 가격 사이에 현재가, 내 평단, 걸어 둔 주문이 놓인다', () => {
        const { rows } = renderLadder({
            orders: [
                { price: 2.4, side: 'sell', text: '손절 예약', quantity: 100 },
                { price: 2.5, side: 'buy', text: '매수', quantity: 3 },
            ],
        });
        expect(rows).toEqual([
            'AI 목표$3.20+22.1%익절',
            // 저항을 뚫으면 사는 예약도 여기서 건다. 목표가에서는 사지 않는다.
            '저항$3.01+14.9%피벗 R2매수익절',
            '내 평단$2.90+10.7%100주',
            // 평단보다 낮은 저항에서 파는 것은 익절이 아니다.
            '저항$2.75+5.0%20일선매수매도',
            '현재가$2.62',
            'AI 진입$2.55-2.7%매수',
            '매수$2.50-4.6%3주',
            '손절 예약$2.40-8.4%100주',
            // 들고 있어도 지지선에서 더 살 수 있다.
            '지지$2.37-9.5%매물대 하단매수손절',
            'AI 손절$2.05-21.8%손절',
        ]);
    });

    it('누르면 할 일과 가격을 넘긴다. 내 평단, 현재가, 걸어 둔 주문은 버튼이 아니다', async () => {
        const { onPick } = renderLadder({
            orders: [{ price: 2.4, side: 'sell', text: '손절 예약', quantity: 100 }],
        });
        const user = userEvent.setup();
        const buttons = screen.getAllByRole('button');
        expect(buttons).toHaveLength(levels.length + 3);
        // 한 줄에 둘이면 버튼마다 무엇을 얼마에 하는지 이름을 갖는다.
        expect(screen.getByRole('button', { name: '지지 $2.37 매수' })).toBeVisible();
        for (const button of buttons) await user.click(button);
        expect(onPick.mock.calls).toEqual([
            ['target', 3.2],
            ['buy', 3.01],
            ['target', 3.01],
            ['buy', 2.75],
            ['target', 2.75],
            ['buy', 2.55],
            ['buy', 2.37],
            ['stop', 2.37],
            ['stop', 2.05],
        ]);
    });

    it('팔 주식이 없으면 저항, 지지, 진입에서 매수만 할 수 있다', async () => {
        const { onPick, rows } = renderLadder({ canSell: false, avgPrice: null, quantity: 0 });
        expect(rows.some((r) => r!.includes('내 평단'))).toBe(false);
        const user = userEvent.setup();
        for (const button of screen.getAllByRole('button')) await user.click(button);
        expect(onPick.mock.calls).toEqual([
            ['buy', 3.01],
            ['buy', 2.75],
            ['buy', 2.55],
            ['buy', 2.37],
        ]);
    });

    it('평단보다 높은 지지에서 파는 것은 손절이 아니다', () => {
        const { rows } = renderLadder({ avgPrice: 2, levels: [levels[0]!] });
        expect(rows).toContain('지지$2.37-9.5%매물대 하단매수매도');
    });

    it('edge: 이미 지난 진입가, 손절가, 목표가로는 할 수 있는 것이 없다', () => {
        renderLadder({
            levels: [
                { price: 2.8, kind: 'entry' },
                { price: 2.7, kind: 'stop' },
                { price: 2.5, kind: 'target' },
            ],
        });
        expect(screen.queryByRole('button')).not.toBeInTheDocument();
    });

    it('edge: 분석이 낸 가격이 없으면 내 것과 현재가만 보인다', () => {
        expect(renderLadder({ levels: [] }).rows).toEqual([
            '내 평단$2.90+10.7%100주',
            '현재가$2.62',
        ]);
    });
});

describe('LevelChips', () => {
    it('이름과 가격을 적고, 누르면 가격을 넘긴다', async () => {
        const onPick = vi.fn();
        render(
            <LevelChips
                levels={[{ price: 2.37, kind: 'support', name: '지지' }]}
                onPick={onPick}
            />,
        );
        await userEvent.setup().click(screen.getByRole('button', { name: '지지 $2.37' }));
        expect(onPick).toHaveBeenCalledWith(2.37);
    });
});
