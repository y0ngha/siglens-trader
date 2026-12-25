import { cleanup, fireEvent, render, screen } from '@testing-library/react';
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
        // worst: 이미 고른 칸을 또 눌러도 다시 시작하지 않는다.
        fireEvent.click(buy!);
        expect(onChange.mock.calls).toEqual([['sell']]);
    });

    it('아직 정하지 않았으면 떠 있는 칸이 없고, 어느 쪽이든 고를 수 있다', () => {
        const onChange = vi.fn();
        const options = [
            ['market', '시장가'],
            ['limit', '지정가'],
        ] as const;
        render(<Choices label="주문 방식" options={options} value={null} onChange={onChange} />);
        for (const radio of screen.getAllByRole('radio')) {
            expect(radio).not.toBeChecked();
            fireEvent.click(radio);
        }
        expect(onChange.mock.calls).toEqual([['market'], ['limit']]);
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
    // 폭 300인 줄에 배지가 여럿이다. jsdom은 자리를 재지 않는다.
    const NAMES = ['가', '나', '다', '라', '마'];
    const setup = (width = 100, names = NAMES, lead?: ReactNode) => {
        const place = (name: string, value: (this: HTMLElement) => number) =>
            vi.spyOn(HTMLElement.prototype, name as 'offsetLeft', 'get').mockImplementation(value);
        vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(300);
        place('offsetWidth', () => width);
        // 줄의 안쪽 여백 12.
        place('offsetLeft', function () {
            return 12 + names.indexOf(this.textContent ?? '') * width;
        });
        render(
            <ChipRow label="가격" lead={lead}>
                {names.map((name) => (
                    <Chip key={name} onClick={vi.fn()}>
                        {name}
                    </Chip>
                ))}
            </ChipRow>,
        );
        const row = screen
            .getByRole('group', { name: '가격' })
            .querySelector<HTMLElement>('.overflow-x-auto')!;
        const tail = () => row.style.getPropertyValue('--tail');
        const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
        return { row, tail, press };
    };
    afterEach(() => vi.restoreAllMocks());

    it('worst: 끝까지 밀어도 배지의 처음에서 멈추게 뒤를 비운다. 왼쪽이 잘린 가격은 다른 가격으로 읽힌다', () => {
        // 마지막 배지의 끝(512)과 흐려지는 폭 20까지 보이는 자리는 232고, 그 뒤 첫 배지의 처음은 300이다.
        expect(setup().tail()).toBe('68px');
    });

    it('넘길 것이 없거나, 마지막 배지가 칸보다 넓거나, 배지가 없으면 비우지 않는다', () => {
        expect(setup(50, ['가', '나']).tail()).toBe('0px');
        cleanup();
        expect(setup(320).tail()).toBe('0px');
        cleanup();
        expect(setup(100, []).tail()).toBe('');
    });

    it('끝에서 흐려진 배지를 누르면 다 보이게 넘긴다. 이미 다 보이면 그대로 둔다', () => {
        const { row, press } = setup();
        press('나');
        expect(row.scrollLeft).toBe(0);
        // 끝(312)이 흐려지는 자리에 있다.
        press('다');
        expect(row.scrollLeft).toBe(100);
        press('나');
        expect(row.scrollLeft).toBe(100);
        // 배지 사이를 누른 것은 아무것도 아니다.
        fireEvent.click(row);
        expect(row.scrollLeft).toBe(100);
    });

    it('worst: 칸보다 넓은 배지를 눌러도 다음 배지로 지나치지 않는다', () => {
        const { row, press } = setup(320);
        press('나');
        expect(row.scrollLeft).toBe(320);
    });

    it('배지를 정하는 것(기준)은 넘기는 줄 밖에 있다', () => {
        const { row } = setup(100, NAMES, <span>기준</span>);
        expect(screen.getByRole('group', { name: '가격' })).toHaveTextContent('기준가나다라마');
        expect(row).not.toHaveTextContent('기준');
    });
});

describe('Row와 Stepper', () => {
    it('이름, 사정, 조작하는 것을 한 줄에 놓는다', () => {
        const onStep = vi.fn();
        const onChange = vi.fn();
        render(
            <Row name="수량" hint="최대 3주">
                <Stepper label="수량" value="2" onChange={onChange} onStep={onStep} />
            </Row>,
        );
        expect(screen.getByText('최대 3주')).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: '수량 줄이기' }));
        fireEvent.click(screen.getByRole('button', { name: '수량 늘리기' }));
        expect(onStep.mock.calls).toEqual([[-1], [1]]);
        fireEvent.change(screen.getByRole('textbox', { name: '수량' }), {
            target: { value: '07x' },
        });
        expect(onChange).toHaveBeenCalledWith('7');
    });
});
