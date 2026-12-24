import { act, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Sheet, SheetFrame, SheetHead } from '../Sheet';

const viewport = (over: Partial<VisualViewport>) => {
    const target = Object.assign(new EventTarget(), {
        height: window.innerHeight,
        offsetTop: 0,
        ...over,
    });
    vi.stubGlobal('visualViewport', target);
    return target;
};
afterEach(() => vi.unstubAllGlobals());

function open({
    onClose = vi.fn(),
    beside = false,
    onHeight,
}: { onClose?: () => void; beside?: boolean; onHeight?: (height: number) => void } = {}) {
    const view = render(
        <Sheet label="주문" head="NVDA" onClose={onClose} beside={beside} onHeight={onHeight}>
            <input aria-label="가격" />
        </Sheet>,
    );
    return { onClose, view, dialog: screen.getByRole<HTMLDialogElement>('dialog') };
}

describe('Sheet', () => {
    it('뜨면 창에 초점이 간다. 이름을 읽어 주고, 닫기 버튼에 테두리가 생기지 않는다', () => {
        const { dialog } = open();
        expect(dialog).toHaveAccessibleName('주문');
        expect(dialog).toHaveFocus();
    });

    it('닫기, 바깥, Esc로 닫는다. 안쪽을 눌러서는 닫히지 않는다', () => {
        const { dialog, onClose } = open();
        fireEvent.click(screen.getByLabelText('가격'));
        fireEvent.click(screen.getByText('NVDA'));
        expect(onClose).not.toHaveBeenCalled();
        fireEvent.click(screen.getByRole('button', { name: '닫기' }));
        fireEvent.click(dialog);
        const esc = new Event('cancel', { cancelable: true });
        fireEvent(dialog, esc);
        expect(onClose).toHaveBeenCalledTimes(3);
        // 부모가 지운다. 브라우저가 먼저 닫으면 열려 있다고 아는 부모와 어긋난다.
        expect(esc.defaultPrevented).toBe(true);
    });

    it('자판이 올라오면 그 위로 올라가고 남은 높이에 맞춘다. 내려가면 되돌아온다', () => {
        const keyboard = viewport({ height: window.innerHeight - 300 });
        const { dialog, view } = open();
        expect(dialog.style.bottom).toBe('300px');
        expect(parseFloat(dialog.style.maxHeight)).toBeLessThan(window.innerHeight - 300);
        // 사파리는 입력칸을 보이려고 화면을 밀어 올린다. 그만큼은 이미 올라와 있다.
        act(() => {
            keyboard.offsetTop = 100;
            keyboard.dispatchEvent(new Event('scroll'));
        });
        expect(dialog.style.bottom).toBe('200px');
        act(() => {
            Object.assign(keyboard, { height: window.innerHeight, offsetTop: 0 });
            keyboard.dispatchEvent(new Event('resize'));
        });
        expect(dialog.style.bottom).toBe('0px');
        // 닫은 뒤에는 듣지 않는다.
        view.unmount();
        keyboard.height = 100;
        keyboard.dispatchEvent(new Event('resize'));
        expect(dialog.style.bottom).toBe('0px');
    });

    describe('뒤 화면을 보면서 쓰는 창(beside)', () => {
        it('뒤를 막지 않는다. 바깥을 눌러도 닫히지 않고, Esc와 닫기로 닫는다', () => {
            const modal = vi.spyOn(HTMLDialogElement.prototype, 'showModal');
            const { dialog, onClose } = open({ beside: true });
            expect(dialog).toHaveAttribute('open');
            expect(modal).not.toHaveBeenCalled();
            modal.mockRestore();
            fireEvent.click(dialog);
            fireEvent.click(document.body);
            fireEvent.keyDown(document.body, { key: 'a' });
            expect(onClose).not.toHaveBeenCalled();
            // 검색칸이 제 목록을 닫으려고 쓴 Esc면 창은 그대로 둔다.
            const used = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true });
            used.preventDefault();
            document.dispatchEvent(used);
            expect(onClose).not.toHaveBeenCalled();
            fireEvent.keyDown(document.body, { key: 'Escape' });
            fireEvent.click(screen.getByRole('button', { name: '닫기' }));
            expect(onClose).toHaveBeenCalledTimes(2);
        });

        it('차트가 보이게 낮게 뜬다. 자판이 올라와 있으면 적는 칸이 먼저라 다 쓴다', () => {
            const screenHeight = window.innerHeight;
            const keyboard = viewport({});
            const { dialog } = open({ beside: true });
            const ratio = () => parseFloat(dialog.style.maxHeight) / keyboard.height;
            expect(ratio()).toBeLessThan(0.7);
            act(() => {
                keyboard.height = screenHeight - 300;
                keyboard.dispatchEvent(new Event('resize'));
            });
            expect(ratio()).toBeGreaterThan(0.9);
        });

        it('덮은 만큼 페이지 끝을 늘리고, 닫으면 되돌린다', () => {
            const height = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get');
            height.mockReturnValue(480);
            let resized = () => {};
            vi.stubGlobal(
                'ResizeObserver',
                class {
                    constructor(callback: () => void) {
                        resized = callback;
                    }
                    observe() {}
                    disconnect() {}
                },
            );
            const onHeight = vi.fn();
            const { view } = open({ beside: true, onHeight });
            const extra = () => document.documentElement.style.getPropertyValue('--sheet');
            expect(extra()).toBe('480px');
            expect(onHeight).toHaveBeenCalledWith(480);
            height.mockReturnValue(520);
            resized();
            expect(extra()).toBe('520px');
            expect(onHeight).toHaveBeenLastCalledWith(520);
            view.unmount();
            expect(extra()).toBe('');
            height.mockRestore();
            // 뒤를 덮는 창은 페이지를 늘리지 않는다.
            onHeight.mockClear();
            open({ onHeight });
            expect(extra()).toBe('');
            expect(onHeight).not.toHaveBeenCalled();
        });
    });

    it('지우기 전에 닫는다. 그래야 초점이 연 버튼으로 돌아간다', () => {
        const close = vi.spyOn(HTMLDialogElement.prototype, 'close');
        const connected: boolean[] = [];
        close.mockImplementation(function (this: HTMLDialogElement) {
            connected.push(this.isConnected);
        });
        function Parent() {
            const [shown, setShown] = useState(true);
            return (
                shown && (
                    <Sheet label="주문" head="" onClose={() => setShown(false)}>
                        내용
                    </Sheet>
                )
            );
        }
        render(<Parent />);
        fireEvent.click(screen.getByRole('button', { name: '닫기' }));
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
        expect(connected).toEqual([true]);
        close.mockRestore();
    });
});

describe('SheetHead: 안의 칸이 창의 머리에 놓는 것', () => {
    const inside = (
        <div data-testid="body">
            <SheetHead>
                <button type="button">매도</button>
            </SheetHead>
            <p>가격</p>
        </div>
    );
    const head = () => screen.getByRole('button', { name: '닫기' }).parentElement!;

    it.each([
        ['창', <Sheet key="s" label="주문" onClose={vi.fn()} children={inside} />],
        ['넓은 화면의 틀', <SheetFrame key="f" onClose={vi.fn()} children={inside} />],
    ])('%s에서는 닫기 옆에 있다', (_name, view) => {
        render(view);
        const button = screen.getByRole('button', { name: '매도' });
        expect(head()).toContainElement(button);
        expect(screen.getByTestId('body')).not.toContainElement(button);
    });

    it('창이 아니면 그 자리에 그대로 있다', () => {
        render(inside);
        expect(screen.getByTestId('body')).toContainElement(
            screen.getByRole('button', { name: '매도' }),
        );
    });
});
