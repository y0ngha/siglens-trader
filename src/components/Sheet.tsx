import {
    createContext,
    useContext,
    useEffect,
    useLayoutEffect,
    useRef,
    useState,
    type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';

const HeadSlot = createContext<HTMLElement | null>(null);
/** 안의 칸이 창의 머리에 놓는 것(방향, 단위). 창이 아니면 그 자리에 그대로 그린다. */
export function SheetHead({ children }: { children: ReactNode }) {
    const slot = useContext(HeadSlot);
    return slot ? createPortal(children, slot) : children;
}

/** 창의 안쪽: 머리와, 바탕 위에 놓는 상자들. 넓은 화면에서는 창 없이 오른쪽에 그대로 놓는다. */
export function SheetFrame({
    head,
    onClose,
    className = '',
    children,
}: {
    /** 머리에 적는 것. 안의 칸이 `SheetHead`로 채우면 비워 둔다. */
    head?: ReactNode;
    onClose: () => void;
    className?: string;
    children: ReactNode;
}) {
    const [slot, setSlot] = useState<HTMLElement | null>(null);
    return (
        <>
            <div className="flex min-h-14 items-center justify-between gap-2 pl-4">
                <div ref={setSlot} className="min-w-0 flex-1">
                    {head}
                </div>
                <button
                    type="button"
                    aria-label="닫기"
                    onClick={onClose}
                    className="min-h-12 min-w-12 shrink-0 text-neutral-400"
                >
                    ✕
                </button>
            </div>
            {/* 창에서는 높이를 내용이 정하고, 넘치면 줄여서 스크롤한다. flex-1(기준 높이 0%)은 아이폰에서 내용의 높이를 0으로 만든다. */}
            <div className={`border-line bg-page border-t ${className}`}>
                {/* 여백은 안쪽에 둔다. 스크롤하는 칸에 두면 붙어 있는 버튼이 그만큼 떠서 아래로 글자가 샌다. */}
                <div className="px-3 pt-2.5 pb-3">
                    <HeadSlot.Provider value={slot}>{children}</HeadSlot.Provider>
                </div>
            </div>
        </>
    );
}

/** 화면 가장자리에 붙지 않고 뒤 화면이 조금 보이게 남기는 비율. */
const HEIGHT_RATIO = 0.92;
/** 뒤 화면을 보면서 쓰는 창의 비율. 종목 머리와 차트가 창 위로 보인다. */
const BESIDE_RATIO = 0.68;
/** 화면이 이만큼 줄었으면 자판이 올라온 것이다. 그때는 적는 칸이 먼저다. */
const KEYBOARD_PX = 120;

/**
 * 보던 화면 위로 아래에서 올라오는 창. 닫으면 보던 자리 그대로다. Esc로도 닫는다.
 *
 * `beside`면 뒤 화면을 멈추지 않는다: 분석을 읽고, 차트를 옮기고, 거기서 고른 가격을 이 창에 넣으면서 주문한다. 아니면 뒤를 어둡게
 * 덮고 바깥을 눌러 닫는다.
 */
export function Sheet({
    label,
    head,
    onClose,
    beside = false,
    onHeight,
    children,
}: {
    label: string;
    head?: ReactNode;
    onClose: () => void;
    beside?: boolean;
    /** 뒤 화면의 아래를 덮은 높이. `beside`인 창이 뜰 때와 높이가 바뀔 때 부른다. */
    onHeight?: (height: number) => void;
    children: ReactNode;
}) {
    const ref = useRef<HTMLDialogElement>(null);
    // 부모가 다시 그릴 때마다 창을 여닫지 않고 새 함수를 부른다.
    const latest = useRef({ onClose, onHeight });
    useLayoutEffect(() => {
        latest.current = { onClose, onHeight };
    });
    // 그리기 전에 열고, 지우기 전에 닫는다. 닫힌 창을 지우면 초점이 이 창을 연 버튼으로 돌아가지 않는다.
    useLayoutEffect(() => {
        const dialog = ref.current!;
        if (beside) dialog.show();
        else dialog.showModal();
        // 그냥 두면 첫 버튼(닫기)에 초점 테두리가 생긴다.
        dialog.focus();
        // 자판이 올라오면 그 위로 올린다. iOS는 화면 높이를 줄여 주지 않아 주문 버튼이 자판 밑에 깔린다.
        const viewport = window.visualViewport;
        const fit = () => {
            if (!viewport) return;
            const covered = window.innerHeight - viewport.height - viewport.offsetTop;
            const typing = window.innerHeight - viewport.height > KEYBOARD_PX;
            const ratio = beside && !typing ? BESIDE_RATIO : HEIGHT_RATIO;
            dialog.style.bottom = `${Math.max(0, covered)}px`;
            dialog.style.maxHeight = `${viewport.height * ratio}px`;
        };
        fit();
        viewport?.addEventListener('resize', fit);
        viewport?.addEventListener('scroll', fit);
        // 창이 덮은 만큼 페이지 끝을 늘린다(`--sheet`). 그러지 않으면 맨 아래의 분석은 창 위로 끌어올릴 수 없다.
        const page = document.documentElement;
        const measure = () => {
            page.style.setProperty('--sheet', `${dialog.offsetHeight}px`);
            latest.current.onHeight?.(dialog.offsetHeight);
        };
        const watcher =
            beside && typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null;
        if (beside) measure();
        watcher?.observe(dialog);
        return () => {
            viewport?.removeEventListener('resize', fit);
            viewport?.removeEventListener('scroll', fit);
            watcher?.disconnect();
            page.style.removeProperty('--sheet');
            dialog.close();
        };
    }, [beside]);

    // 뒤 화면을 쓸 수 있는 창은 브라우저가 Esc로 닫아 주지 않는다.
    useEffect(() => {
        if (!beside) return;
        const onKey = (e: KeyboardEvent) => {
            if (e.key === 'Escape' && !e.defaultPrevented) latest.current.onClose();
        };
        document.addEventListener('keydown', onKey);
        return () => document.removeEventListener('keydown', onKey);
    }, [beside]);

    return (
        <dialog
            ref={ref}
            tabIndex={-1}
            aria-label={label}
            onCancel={(e) => {
                e.preventDefault();
                onClose();
            }}
            // 안쪽은 아래 세 칸이 모두 덮는다. 창 자신이 눌렸다면 바깥(backdrop)이다.
            onClick={(e) => !beside && e.target === e.currentTarget && onClose()}
            className={`border-line-strong bg-card text-ink fixed inset-x-0 top-auto bottom-0 z-40 mx-auto my-0 flex w-full max-w-xl animate-[sheet-in_180ms_ease-out] flex-col rounded-t-2xl border-t outline-none backdrop:bg-black/60 motion-reduce:animate-none ${
                beside ? 'shadow-[0_-6px_24px_rgb(0_0_0/0.22)]' : ''
            }`}
        >
            <SheetFrame
                head={head}
                onClose={onClose}
                // 적는 칸으로 옮겨 가면 아래 붙은 버튼 위로 보이게 넘긴다.
                className="min-h-0 scroll-pb-32 overflow-y-auto overscroll-contain"
            >
                {children}
            </SheetFrame>
            <div className="h-[env(safe-area-inset-bottom)] shrink-0" />
        </dialog>
    );
}
