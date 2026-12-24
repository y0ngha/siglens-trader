import { fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Chip, ChipRow, Choices, Row, Stepper } from '../Stepper';

describe('Choices: 하나만 고르는 띠', () => {
    it('고른 칸만 떠 보이고, 색을 준 칸은 골랐을 때 그 색이다', () => {
        const onChange = vi.fn();
        render(
            <Choices
                label="매수, 매도"
                options={[
                    ['buy', '매수', 'bg-green-500'],
                    ['sell', '매도', 'bg-red-500'],
                ]}
                value="buy"
                onChange={onChange}
            />,
        );
        const [buy, sell] = screen.getAllByRole('radio');
        expect(buy).toBeChecked();
        expect(buy!.firstChild).toHaveClass('bg-green-500');
        expect(sell).not.toBeChecked();
        expect(sell!.firstChild).not.toHaveClass('bg-red-500');
        fireEvent.click(sell!);
        expect(onChange).toHaveBeenCalledWith('sell');
    });

    it('배지 줄에 놓는 작은 모양도 누르는 자리는 줄지 않는다', () => {
        render(
            <Choices
                small
                label="기준"
                options={[
                    ['now', '현재가'],
                    ['avg', '평단'],
                ]}
                value="now"
                onChange={vi.fn()}
            />,
        );
        for (const radio of screen.getAllByRole('radio')) expect(radio).toHaveClass('min-h-11');
    });
});

describe('Chip: 대신 적어 주는 값', () => {
    it('지금 적힌 값이면 눌린 것으로 알린다. 상태가 남지 않는 것은 그냥 버튼이다', () => {
        render(
            <>
                <Chip active onClick={vi.fn()}>
                    -5%
                </Chip>
                <Chip active={false} onClick={vi.fn()}>
                    -10%
                </Chip>
                <Chip onClick={vi.fn()}>절반</Chip>
            </>,
        );
        const pressed = (name: string) =>
            screen.getByRole('button', { name }).getAttribute('aria-pressed');
        expect([pressed('-5%'), pressed('-10%'), pressed('절반')]).toEqual(['true', 'false', null]);
    });
});

describe('ChipRow: 옆으로 넘기는 배지들', () => {
    // 폭 300인 줄에 100짜리 배지가 여럿이다. jsdom은 자리를 재지 않는다.
    const place = (name: string, value: number | ((this: HTMLElement) => number)) =>
        vi
            .spyOn(HTMLElement.prototype, name as 'offsetLeft', 'get')
            .mockImplementation(typeof value === 'number' ? () => value : value);
    afterEach(() => vi.restoreAllMocks());
    const names = ['가', '나', '다', '라', '마'];
    /** `active`를 따로 주지 않으면 적힌 값이 곧 고른 배지다. */
    const row = (value: string | null, active = value, lead?: ReactNode) => (
        <ChipRow label="가격" value={value} lead={lead}>
            {names.map((name) => (
                <Chip key={name} active={name === active} onClick={vi.fn()}>
                    {name}
                </Chip>
            ))}
        </ChipRow>
    );
    const setup = (value: string | null, lead?: ReactNode) => {
        vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(300);
        place('offsetWidth', 100);
        place('offsetLeft', function () {
            return names.indexOf(this.textContent ?? '') * 100;
        });
        const view = render(row(value, value, lead));
        return { ...view, group: screen.getByRole('group', { name: '가격' }) };
    };

    it('적힌 값이 바뀌어 고른 것이 가려지면 보이는 데까지 넘긴다. 이미 보이면 그대로 둔다', () => {
        const { group, rerender } = setup('마');
        // 끝(500)과 여백 12까지 보이려면 212를 넘긴다.
        expect(group.scrollLeft).toBe(212);
        rerender(row('라'));
        expect(group.scrollLeft).toBe(212);
        rerender(row('가'));
        expect(group.scrollLeft).toBeLessThanOrEqual(0);
    });

    it('왼쪽에 남는 것이 있으면 그 밑으로 들어간 것도 가려진 것이다', () => {
        const lead = <span>기준</span>;
        const { group, rerender } = setup('마', lead);
        expect(group.scrollLeft).toBe(212);
        rerender(row('다', '다', lead));
        // 200에 있는 것이 폭 100인 기준의 오른쪽에서 시작한다.
        expect(group.scrollLeft).toBe(100);
    });

    it('worst: 시세가 오가며 고른 것이 됐다가 아니게 돼도, 손으로 넘겨 둔 자리는 그대로다', () => {
        const { group, rerender } = setup('마');
        group.scrollLeft = 40;
        // 적힌 가격은 그대로인데 "현재가 -3%"의 가격이 움직였다가 돌아온다.
        rerender(row('마', null));
        expect(group.scrollLeft).toBe(40);
        rerender(row('마', '마'));
        expect(group.scrollLeft).toBe(40);
    });
});

describe('Row와 Stepper', () => {
    it('이름, 사정, 사이의 버튼, 조작하는 것을 한 줄에 놓는다', () => {
        const onStep = vi.fn();
        const onChange = vi.fn();
        render(
            <Row name="수량" hint="최대 3주" aside={<button type="button">절반</button>}>
                <Stepper label="수량" value="2" onChange={onChange} onStep={onStep} />
            </Row>,
        );
        expect(screen.getByText('최대 3주')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: '절반' })).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: '수량 줄이기' }));
        fireEvent.click(screen.getByRole('button', { name: '수량 늘리기' }));
        expect(onStep.mock.calls).toEqual([[-1], [1]]);
        fireEvent.change(screen.getByRole('textbox', { name: '수량' }), {
            target: { value: '07x' },
        });
        expect(onChange).toHaveBeenCalledWith('7');
    });
});
