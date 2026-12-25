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

/** 받은 지 오래된 시세인가. 셈에 쓰는 칸은 이것을 모르는 시세로 둔다. */
export const isOldQuote = (updatedAt: number) =>
    updatedAt > 0 && Date.now() - updatedAt >= STALE_MS;

/**
 * 새 시세가 한동안 오지 않아 알려야 하는가. `updatedAt`은 마지막으로 받은 때다(`dataUpdatedAt`). 막 연 종목은 앞에서 받아 둔 것을 다시 읽는
 * 중이라 바로 알리지 않는다: 종목을 오갈 때마다 경고가 떴다 사라진다. 받은 적이 없으면 묵은 것이 아니라 모르는 것이다.
 */
export function useStale(updatedAt: number, symbol: string | null): boolean {
    const [stale, setStale] = useState(false);
    useEffect(() => {
        setStale(false);
        const timer = setTimeout(() => setStale(updatedAt > 0), STALE_MS);
        return () => clearTimeout(timer);
    }, [updatedAt, symbol]);
    return stale;
}
