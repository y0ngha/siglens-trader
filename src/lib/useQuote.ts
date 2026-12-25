import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';

const REFRESH_MS = 5000;

/** 한 종목의 시세를 5초마다. 계좌의 것이 아니라 시장의 것이라, 계좌를 바꿔도 같은 시세를 본다. */
export const useQuote = (symbol: string | null) =>
    useQuery({
        queryKey: ['quote', symbol] as const,
        queryFn: ({ queryKey: [, qSymbol], signal }) => api.getQuote(qSymbol as string, signal),
        enabled: symbol != null,
        refetchInterval: REFRESH_MS,
        staleTime: 0,
    });
