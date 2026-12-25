import { useSyncExternalStore } from 'react';
import { readExitBasis, rememberExitBasis, type BasisOf, type ExitBasis } from '@/lib/trade';

const listeners = new Set<() => void>();
const subscribe = (listen: () => void) => {
    listeners.add(listen);
    return () => void listeners.delete(listen);
};

/**
 * 배지의 %와 +, −를 무엇에서 재는가. 고른 것은 이 기기에 남고, 같은 기준을 쓰는 칸은 함께 바뀐다(나눠 걸기의 첫 가격과 마지막 가격, 넓은
 * 화면에 같이 떠 있는 매도와 익절).
 */
export function useBasis(of: BasisOf): [ExitBasis, (basis: ExitBasis) => void] {
    const basis = useSyncExternalStore(subscribe, () => readExitBasis(of));
    return [
        basis,
        (next) => {
            rememberExitBasis(of, next);
            for (const listen of listeners) listen();
        },
    ];
}
