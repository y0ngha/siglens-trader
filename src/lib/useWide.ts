import { useSyncExternalStore } from 'react';

/** 차트와 주문칸을 나란히 놓을 수 있는 폭. */
const WIDE = '(min-width: 64rem)';

const query = () => window.matchMedia?.(WIDE);
const subscribe = (onChange: () => void) => {
    const list = query();
    list?.addEventListener('change', onChange);
    return () => list?.removeEventListener('change', onChange);
};

export const useWide = () => useSyncExternalStore(subscribe, () => query()?.matches ?? false);
