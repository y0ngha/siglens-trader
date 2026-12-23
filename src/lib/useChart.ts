import { useQuery } from '@tanstack/react-query';
import { api, type ChartTimeframe } from '@/lib/api';

const REFRESH_MS = 60_000;

/** 차트와 분석. 매매 화면(분석이 낸 가격)과 차트, 분석 탭이 같은 캐시를 쓴다. `extended`면 시간외까지 본다. */
export function useChart(symbol: string | null, timeframe: ChartTimeframe, extended = false) {
    return useQuery({
        queryKey: ['chart', symbol, timeframe, extended] as const,
        queryFn: ({ queryKey: [, qSymbol, qTimeframe, qExtended], signal }) =>
            api.getChart(qSymbol as string, qTimeframe, qExtended, signal),
        enabled: symbol != null,
        refetchInterval: REFRESH_MS,
        staleTime: REFRESH_MS,
        retry: false,
    });
}
