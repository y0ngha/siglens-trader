import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';

const REFRESH_MS = 5000;
/** 이만큼 새 시세가 없으면 묵은 시세다. 멈춘 가격은 살아 있는 것처럼 보인다. */
const STALE_MS = 15_000;

/** 한 종목의 시세를 5초마다. 계좌의 것이 아니라 시장의 것이라, 계좌를 바꿔도 같은 시세를 본다. */
export const useQuote = (symbol: string | null) =>
    useQuery({
        queryKey: ['quote', symbol] as const,
        queryFn: ({ queryKey: [, qSymbol], signal }) => api.getQuote(qSymbol as string, signal),
        enabled: symbol != null,
        refetchInterval: REFRESH_MS,
        staleTime: 0,
    });

const isOld = (updatedAt: number) => updatedAt > 0 && Date.now() - updatedAt >= STALE_MS;
/** 새 시세가 한동안 오지 않았는가. `updatedAt`은 마지막으로 받은 때다(`dataUpdatedAt`). 받은 적이 없으면 묵은 것이 아니라 모르는 것이다. */
export function useStale(updatedAt: number, symbol: string | null): boolean {
    const [stale, setStale] = useState(() => isOld(updatedAt));
    useEffect(() => {
        // 앞에서 받아 둔 시세로 열릴 수 있다. 연 때가 아니라 받은 때부터 센다.
        setStale(isOld(updatedAt));
        if (updatedAt <= 0) return;
        const timer = setTimeout(() => setStale(true), updatedAt + STALE_MS - Date.now());
        return () => clearTimeout(timer);
    }, [updatedAt, symbol]);
    return stale;
}
