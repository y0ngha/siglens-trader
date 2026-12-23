import { useEffect } from 'react';

const SHOWN_MS = 6000;

export interface ToastMessage {
    /** 실패면 false. 못 보고 지나치지 않게 직접 닫을 때까지 남긴다. */
    ok?: boolean;
    text: string;
    /** 대기 목록에 남아 있다. 바로 그 목록으로 갈 수 있게 한다. */
    open?: boolean;
    /** 방금 산 것. 손절, 익절을 이어서 걸 수 있다. */
    bought?: { broker: string; symbol: string };
}

/**
 * 창에서 끝낸 일의 결과 한 줄. 화면 위에 떠서 아래의 버튼을 가리거나 밀지 않고, 잠시 지나면 사라진다. 답이 오기 전에 창을 닫았으면
 * 실패도 여기서 알린다.
 */
export function Toast({
    message,
    onClose,
    onShowOpen,
    onSetExits,
}: {
    message: ToastMessage;
    onClose: () => void;
    onShowOpen: () => void;
    /** 방금 산 주식의 손절, 익절을 거는 창을 연다. 그사이 다른 종목이나 계좌로 옮겼으면 없다. */
    onSetExits?: () => void;
}) {
    const failed = message.ok === false;
    useEffect(() => {
        if (failed) return;
        const timer = setTimeout(onClose, SHOWN_MS);
        return () => clearTimeout(timer);
        // 부모가 다시 그려도 시간을 다시 재지 않는다. 새 결과일 때만 새로 센다.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [message]);
    const button = 'min-h-12 shrink-0 px-3';
    return (
        <div className="border-line-strong bg-card fixed inset-x-3 top-[calc(0.5rem+env(safe-area-inset-top))] z-50 mx-auto flex max-w-md items-center rounded-lg border pl-3 text-sm shadow-lg">
            <p
                role={failed ? 'alert' : 'status'}
                className={`min-w-0 flex-1 py-2 break-keep ${failed ? 'text-red-400' : 'text-green-400'}`}
            >
                {message.text}
            </p>
            {message.open && (
                <button
                    type="button"
                    onClick={onShowOpen}
                    className={`${button} text-xs text-blue-400`}
                >
                    대기 목록
                </button>
            )}
            {message.bought && onSetExits && (
                <button
                    type="button"
                    onClick={onSetExits}
                    className={`${button} text-xs text-blue-400`}
                >
                    손절, 익절 걸기
                </button>
            )}
            <button
                type="button"
                aria-label="닫기"
                onClick={onClose}
                className={`${button} text-neutral-400`}
            >
                ✕
            </button>
        </div>
    );
}
