import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, MARKET_SYMBOL, type MoveDay, type NewsHeadline } from '@/lib/api';
import { AnalysisHead, AnalyzeButton, READABLE, SectionHeader } from '@/components/SymbolInsight';
import { shortDateTime, signed, tone } from '@/lib/trade';

const NEWS_STALE_MS = 5 * 60_000;
const PARTIAL_RETRY_MS = 60_000;

/** 뉴스 탭의 조회. 일부를 못 읽은 답은 묵히지 않는다: 돌아오면 바로, 보고 있으면 1분 뒤에 다시 읽는다. */
function useNewsQuery<T>(
    name: string,
    symbol: string,
    read: (symbol: string, signal: AbortSignal) => Promise<T>,
    isPartial: (data: T) => boolean,
) {
    const unless = (data: T | undefined, whenPartial: number) =>
        data !== undefined && isPartial(data) ? whenPartial : NEWS_STALE_MS;
    return useQuery({
        queryKey: [name, symbol] as const,
        queryFn: ({ queryKey: [, qSymbol], signal }) => read(qSymbol, signal),
        staleTime: ({ state }) => unless(state.data, 0),
        refetchInterval: ({ state }) => unless(state.data, PARTIAL_RETRY_MS),
        retry: false,
    });
}

/** 뉴스 탭. 고른 종목과 시장 전체를 오간다. 시장도 종목 하나처럼 다룬다(같은 화면, 같은 조회). */
export function SymbolNews({ symbol }: { symbol: string }) {
    const [market, setMarket] = useState(false);
    const target = market ? MARKET_SYMBOL : symbol;
    return (
        <div className={READABLE}>
            <div className="mt-2 flex gap-1" role="radiogroup" aria-label="뉴스 고르기">
                {[false, true].map((value) => (
                    <button
                        key={String(value)}
                        type="button"
                        role="radio"
                        aria-checked={market === value}
                        onClick={() => setMarket(value)}
                        className={`min-h-11 flex-1 rounded text-xs ${
                            market === value ? 'bg-[#262626] text-neutral-100' : 'text-neutral-500'
                        }`}
                    >
                        {value ? '시장' : symbol}
                    </button>
                ))}
            </div>
            <BigMoves key={`moves:${target}`} symbol={target} />
            <LatestNews key={`news:${target}`} symbol={target} />
        </div>
    );
}

/** 오늘과 최근에 크게 움직인 날, 그날 나온 뉴스. 시장도 같이 움직였으면 시장 뉴스를 함께 놓는다. */
function BigMoves({ symbol }: { symbol: string }) {
    const { data, isLoading } = useNewsQuery('moves', symbol, api.getMoves, (d) => !d.complete);
    const notice = isLoading
        ? '불러오는 중…'
        : !data
          ? '불러오지 못했습니다.'
          : data.days.length === 0
            ? '최근 2주의 일봉이 없습니다.'
            : null;
    return (
        <>
            <h3 className="mt-4 text-base font-semibold">최근 등락과 뉴스</h3>
            <p className="mt-1 text-xs text-neutral-400">
                마지막 거래일과 2주 안에 크게 움직인 날입니다. 날짜는 미국 기준입니다.
            </p>
            {notice ? (
                <p
                    role={isLoading || data ? undefined : 'alert'}
                    className={`mt-1 text-sm ${isLoading || data ? 'text-neutral-400' : 'text-yellow-500'}`}
                >
                    {notice}
                </p>
            ) : (
                <ul className="mt-1 divide-y divide-[#262626]">
                    {data!.days.map((day, i) => (
                        <li key={day.date}>
                            <MoveRow day={day} isMarket={symbol === MARKET_SYMBOL} open={i === 0} />
                        </li>
                    ))}
                </ul>
            )}
        </>
    );
}

function MoveRow({ day, isMarket, open }: { day: MoveDay; isMarket: boolean; open: boolean }) {
    const [, month, date] = day.date.split('-').map(Number);
    return (
        <details open={open} className="text-xs">
            <summary className="flex min-h-11 cursor-pointer flex-wrap items-center gap-x-2">
                <span className="text-neutral-400">
                    {month}. {date}.
                </span>
                <span className={`font-mono text-sm ${tone(day.changePct)}`}>
                    {signed(day.changePct)}%
                </span>
                {isMarket ? (
                    <span className="text-neutral-400">S&P 500</span>
                ) : (
                    day.marketPct != null && (
                        <span className="text-neutral-400">
                            S&P 500 <span className="font-mono">{signed(day.marketPct)}%</span>
                        </span>
                    )
                )}
                {day.withMarket && (
                    <span className="rounded bg-[#1f1f1f] px-1.5 py-0.5 text-[10px] text-neutral-300">
                        시장도 함께 {day.changePct > 0 ? '상승' : '하락'}
                    </span>
                )}
            </summary>
            {day.items == null ? (
                <p className="pb-2 text-yellow-500">뉴스를 불러오지 못했습니다.</p>
            ) : day.items.length === 0 ? (
                <p className="pb-2 text-neutral-400">이날 나온 뉴스가 없습니다.</p>
            ) : (
                <Headlines items={day.items} />
            )}
            {day.marketItems == null ? (
                <p className="pb-2 text-yellow-500">시장 뉴스를 불러오지 못했습니다.</p>
            ) : (
                day.marketItems.length > 0 && (
                    <>
                        <p className="mt-1 text-xs text-neutral-400">시장 뉴스</p>
                        <Headlines items={day.marketItems} />
                    </>
                )
            )}
        </details>
    );
}

/** AI가 정리한 "지금 주가를 움직이는 것"과 최근 머리기사. */
function LatestNews({ symbol }: { symbol: string }) {
    const { data, isLoading } = useNewsQuery(
        'news',
        symbol,
        api.getNews,
        (d) => !d.items || !d.analyses,
    );
    const analysis = data?.analyses?.[0];
    return (
        <>
            <SectionHeader title="AI 뉴스 요약">
                <AnalyzeButton symbol={symbol} kind="news" timeframe="1Day" />
            </SectionHeader>
            {analysis ? (
                <div className="text-sm">
                    <AnalysisHead of={analysis} />
                    {analysis.summary && (
                        <p className="mt-1.5 leading-relaxed text-neutral-200">
                            {analysis.summary}
                        </p>
                    )}
                    <Bullets title="주요 내용" items={analysis.events} />
                    <Bullets title="예정된 일정" items={analysis.upcoming} />
                </div>
            ) : data?.analyses === null ? (
                <p role="alert" className="text-sm text-yellow-500">
                    저장된 요약을 불러오지 못했습니다.
                </p>
            ) : (
                <p className="text-sm text-neutral-400">
                    최근 뉴스에서 {symbol === MARKET_SYMBOL ? '시장이' : '주가가'} 움직인 이유를
                    정리합니다.
                </p>
            )}
            <h3 className="mt-6 text-base font-semibold">최근 뉴스</h3>
            {isLoading ? (
                <p className="mt-2 text-sm text-neutral-400">뉴스를 불러오는 중…</p>
            ) : !data?.items ? (
                <p role="alert" className="mt-2 text-sm text-yellow-500">
                    뉴스를 불러오지 못했습니다.
                </p>
            ) : data.items.length === 0 ? (
                <p className="mt-2 text-sm text-neutral-400">최근 7일 동안 뉴스가 없습니다.</p>
            ) : (
                <Headlines items={data.items} />
            )}
        </>
    );
}

function Headlines({ items }: { items: NewsHeadline[] }) {
    return (
        <ul className="divide-y divide-[#1f1f1f]">
            {items.map((n) => (
                <li key={n.id} className="text-sm">
                    <a
                        href={n.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="flex min-h-11 flex-col justify-center py-2 text-neutral-200 underline-offset-2 hover:underline"
                    >
                        {n.title}
                        <span className="text-xs text-neutral-400">
                            {n.source}, {shortDateTime(n.publishedAt)}
                        </span>
                    </a>
                </li>
            ))}
        </ul>
    );
}

function Bullets({ title, items }: { title: string; items: string[] }) {
    if (items.length === 0) return null;
    return (
        <>
            <p className="mt-3 text-xs text-neutral-400">{title}</p>
            <ul className="mt-1 list-disc space-y-1 pl-4 text-neutral-200">
                {items.map((item) => (
                    <li key={item}>{item}</li>
                ))}
            </ul>
        </>
    );
}
