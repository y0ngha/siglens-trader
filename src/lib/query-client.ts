import { QueryClient } from '@tanstack/react-query';

export const makeQueryClient = () =>
    new QueryClient({
        defaultOptions: {
            queries: {
                refetchInterval: 10_000,
                retry: 1,
                staleTime: 5_000,
            },
            /**
             * 연결이 없으면 바로 실패한다. 기본값은 요청을 쥐고 있다가 연결이 돌아오면 보낸다: 멈춘 줄 알고 다시 낸 주문과 함께, 몇 분
             * 전에 누른 주문이 그때의 가격으로 나간다.
             */
            mutations: { networkMode: 'always' },
        },
    });

/** 이 계좌, 이 종목에 보내고 있는 주문의 `mutationKey`. */
export const sendingKey = (broker: string, symbol: string) => ['sending', broker, symbol];
