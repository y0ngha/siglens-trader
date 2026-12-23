import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { priceLadder, priceText, tone, usd } from '@/lib/trade';

/** 위아래로 보여줄 단계 수. 더 늘리면 폰에서 주문 버튼이 화면 밖으로 밀린다. */
const LEVELS = 5;
const REFRESH_MS = 2000;
/** 지금 가격이 호가에서 이만큼 벗어나 있으면 지금 장의 호가가 아닐 수 있다. */
const FAR_BOOK = 0.01;
/** 호가를 줄 계좌가 없다는 답은 자주 바뀌지 않는다. */
const NO_BOOK_REFRESH_MS = 30_000;

const count = new Intl.NumberFormat('en-US');
const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });

interface Level {
    price: number;
    quantity: number | null;
}

/**
 * 호가창. 가격을 누르면 그 가격이 주문칸에 들어간다.
 *
 * 호가는 증권 계좌가 준다. 줄 수 있는 계좌가 없거나(가상 계좌만 쓸 때, 장애) 단계가 모자라면(토스만 쓸 때, 장 시작
 * 전후) 나머지 칸을 잔량 없는 가격으로 채운다 — 누를 수 있는 칸이 늘 같은 수로 있다.
 */
export function OrderBook({
    symbol,
    broker,
    price,
    previousClose,
    onPick,
}: {
    symbol: string;
    broker: string;
    price: number | null;
    previousClose: number | null;
    onPick: (price: number) => void;
}) {
    const { data, isError } = useQuery({
        queryKey: ['orderbook', symbol, broker] as const,
        queryFn: ({ queryKey: [, qSymbol, qBroker], signal }) =>
            api.getOrderbook(qSymbol, qBroker, signal),
        refetchInterval: (query) =>
            query.state.data?.source === null ? NO_BOOK_REFRESH_MS : REFRESH_MS,
        staleTime: 0,
        gcTime: 0,
        retry: false,
    });
    // 조회에 실패하면 마지막 호가를 계속 보여주지 않는다. 멈춘 호가는 살아 있는 것처럼 보인다.
    const live = !isError && data?.source != null;
    // 증권사가 정규장 밖에서도 정규장 마감 때의 호가를 줄 수 있다. 호가에는 어느 장의 것인지가 없다.
    const [ask, bid] = live ? [data.asks[0]?.price, data.bids[0]?.price] : [];
    const far =
        price != null &&
        ((ask != null && price > ask * (1 + FAR_BOOK)) ||
            (bid != null && price < bid * (1 - FAR_BOOK)));
    const fill = (side: 'asks' | 'bids'): Level[] => {
        const levels: Level[] = live ? data[side].slice(0, LEVELS) : [];
        const from = levels.at(-1)?.price ?? price;
        if (from == null) return levels;
        const more = priceLadder(from, LEVELS - levels.length)[side];
        return [...levels, ...more.map((p) => ({ price: p, quantity: null }))];
    };
    const asks = fill('asks');
    const bids = fill('bids');
    const most = Math.max(1, ...[...asks, ...bids].map((l) => l.quantity ?? 0));

    const row = (level: Level, kind: 'ask' | 'bid') => (
        <li key={`${kind}${level.price}`}>
            <button
                type="button"
                onClick={() => onPick(level.price)}
                aria-label={`${kind === 'ask' ? '매도' : '매수'} 호가 ${usd(level.price)}${
                    level.quantity == null ? '' : `, ${count.format(level.quantity)}주`
                }`}
                className="relative flex min-h-11 w-full items-center justify-between gap-1 overflow-hidden rounded px-1.5 font-mono active:bg-[#2a2a2a]"
            >
                <span
                    aria-hidden="true"
                    className={`absolute inset-y-1 right-0 rounded-l ${
                        kind === 'ask' ? 'bg-red-500/15' : 'bg-green-500/15'
                    }`}
                    style={{ width: `${((level.quantity ?? 0) / most) * 100}%` }}
                />
                <span
                    className={`relative text-[13px] ${
                        previousClose == null
                            ? 'text-neutral-200'
                            : tone(level.price - previousClose)
                    }`}
                >
                    {priceText(level.price)}
                </span>
                {level.quantity != null && (
                    <span className="relative text-[11px] text-neutral-400">
                        {(level.quantity >= 10_000 ? compact : count).format(level.quantity)}
                    </span>
                )}
            </button>
        </li>
    );

    return (
        <div>
            {asks.length + bids.length === 0 ? (
                <p className="text-xs text-neutral-500">시세를 불러오는 중…</p>
            ) : (
                <>
                    {/* 가까운 호가가 가운데로 오게 매도 쪽은 뒤집는다. */}
                    <ul aria-label="매도 호가">{[...asks].reverse().map((l) => row(l, 'ask'))}</ul>
                    <button
                        type="button"
                        disabled={price == null}
                        onClick={() => price != null && onPick(price)}
                        aria-label={price == null ? '현재가 없음' : `현재가 ${usd(price)}`}
                        className="flex min-h-11 w-full items-center justify-between gap-1 border-y border-[#333] px-1.5 font-mono text-[13px] font-semibold"
                    >
                        {price == null ? '-' : priceText(price)}
                        <span className="text-[10px] font-normal text-neutral-500">현재가</span>
                    </button>
                    <ul aria-label="매수 호가">{bids.map((l) => row(l, 'bid'))}</ul>
                    {far && (
                        <p className="mt-1 text-[11px] break-keep text-yellow-500">
                            지금 가격과 떨어진 호가입니다. 앞 장의 호가일 수 있습니다.
                        </p>
                    )}
                    {!live && data !== undefined && (
                        <p className="mt-1 text-[10px] text-neutral-500">
                            호가 잔량이 없어 가격만 표시합니다.
                        </p>
                    )}
                </>
            )}
        </div>
    );
}
