import { useLayoutEffect, useRef, type ReactNode } from 'react';

/** 화면 가장자리에 붙지 않고 뒤 화면이 조금 보이게 남기는 비율. */
const HEIGHT_RATIO = 0.92;

/** 보던 화면 위로 아래에서 올라오는 창. 닫으면 보던 자리 그대로다. 바깥을 누르거나 Esc로도 닫는다. */
export function Sheet({
    label,
    head,
    onClose,
    children,
}: {
    label: string;
    head: ReactNode;
    onClose: () => void;
    children: ReactNode;
}) {
    const ref = useRef<HTMLDialogElement>(null);
    // 그리기 전에 열고, 지우기 전에 닫는다. 닫힌 창을 지우면 초점이 이 창을 연 버튼으로 돌아가지 않는다.
    useLayoutEffect(() => {
        const dialog = ref.current!;
        dialog.showModal();
        // 그냥 두면 첫 버튼(닫기)에 초점 테두리가 생긴다.
        dialog.focus();
        // 자판이 올라오면 그 위로 올린다. iOS는 화면 높이를 줄여 주지 않아 주문 버튼이 자판 밑에 깔린다.
        const viewport = window.visualViewport;
        const fit = () => {
            if (!viewport) return;
            const covered = window.innerHeight - viewport.height - viewport.offsetTop;
            dialog.style.bottom = `${Math.max(0, covered)}px`;
            dialog.style.maxHeight = `${viewport.height * HEIGHT_RATIO}px`;
        };
        fit();
        viewport?.addEventListener('resize', fit);
        viewport?.addEventListener('scroll', fit);
        return () => {
            viewport?.removeEventListener('resize', fit);
            viewport?.removeEventListener('scroll', fit);
            dialog.close();
        };
    }, []);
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
            onClick={(e) => e.target === e.currentTarget && onClose()}
            className="border-line-strong bg-card text-ink fixed inset-x-0 top-auto bottom-0 mx-auto my-0 flex w-full max-w-xl animate-[sheet-in_180ms_ease-out] flex-col rounded-t-2xl border-t outline-none backdrop:bg-black/60 motion-reduce:animate-none"
        >
            <div className="border-line flex items-center justify-between gap-2 border-b pl-4">
                <div className="min-w-0">{head}</div>
                <button
                    type="button"
                    aria-label="닫기"
                    onClick={onClose}
                    className="min-h-12 min-w-12 shrink-0 text-neutral-400"
                >
                    ✕
                </button>
            </div>
            {/* 높이는 내용이 정하고, 넘치면 줄여서 스크롤한다. flex-1(기준 높이 0%)은 아이폰에서 내용의 높이를 0으로 만든다. */}
            <div className="min-h-0 overflow-y-auto overscroll-contain">
                {/* 여백은 안쪽에 둔다. 스크롤하는 칸에 두면 붙어 있는 버튼이 그만큼 떠서 아래로 글자가 샌다. */}
                <div className="p-3">{children}</div>
            </div>
            <div className="h-[env(safe-area-inset-bottom)] shrink-0" />
        </dialog>
    );
}
