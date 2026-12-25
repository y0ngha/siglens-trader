import { useState } from 'react';
import { readExitBasis, rememberExitBasis, type BasisOf, type ExitBasis } from '@/lib/trade';

/** 배지의 %를 무엇에서 재는가. 고른 것은 이 기기에 남는다. */
export function useBasis(of: BasisOf): [ExitBasis, (basis: ExitBasis) => void] {
    const [chosen, setChosen] = useState<Partial<Record<BasisOf, ExitBasis>>>({});
    return [
        chosen[of] ?? readExitBasis(of),
        (basis) => {
            rememberExitBasis(of, basis);
            setChosen((prev) => ({ ...prev, [of]: basis }));
        },
    ];
}
