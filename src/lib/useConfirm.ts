import { useCallback, useEffect, useRef, useState } from 'react';

/** 확인을 기다리는 시간. 지나면 풀려, 나중의 한 번이 주문이 되지 않는다. */
const CONFIRM_WINDOW_MS = 5000;
/** 이보다 빠른 두 번째 누름은 확인이 아니라 손가락이 두 번 닿은 것으로 본다. */
export const DOUBLE_TAP_MS = 400;
/** 방금 나타난 버튼은 이만큼 받지 않는다. 다른 버튼을 연달아 누르던 손가락 밑에 나타났을 수 있다. */
export const APPEAR_MS = 600;

/**
 * 같은 버튼을 두 번 눌러 확인받는다. 첫 누름은 `armed`가 되고, 조금 뒤의 두 번째 누름이 `run`을 부른다.
 * 확인한 내용이 바뀌면 부르는 쪽이 `disarm`한다 — 확인한 것과 다른 주문이 나가면 안 된다.
 */
export function useConfirm(run: () => void) {
    const [armed, setArmed] = useState(false);
    const [appearedAt] = useState(Date.now);
    const armedAt = useRef(0);
    const disarm = useCallback(() => setArmed(false), []);
    useEffect(() => {
        if (!armed) return;
        const timer = setTimeout(disarm, CONFIRM_WINDOW_MS);
        return () => clearTimeout(timer);
    }, [armed, disarm]);
    const press = () => {
        const now = Date.now();
        if (now - appearedAt < APPEAR_MS) return;
        if (!armed) {
            armedAt.current = now;
            return setArmed(true);
        }
        if (now - armedAt.current < DOUBLE_TAP_MS) return;
        disarm();
        run();
    };
    return { armed, press, disarm };
}
