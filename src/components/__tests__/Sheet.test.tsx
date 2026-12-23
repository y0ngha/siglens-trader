import { act, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Sheet } from '../Sheet';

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

function open(onClose = vi.fn()) {
    const view = render(
        <Sheet label="주문" head="NVDA" onClose={onClose}>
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
