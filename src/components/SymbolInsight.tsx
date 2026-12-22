import { useQuery } from '@tanstack/react-query';
import { api, ApiError, type ChartData } from '@/lib/api';
import { Badge } from '@/components/Badge';
import { MA_LEGEND, PriceChart } from '@/components/PriceChart';
import { signalLabel, signalVariant, typeLabel } from '@/lib/analysis-labels';

const CHART_REFRESH_MS = 60_000;
const num = (n: number | null) => (n == null ? '—' : n.toFixed(2));

/** 일봉 차트(이동평균선 포함). 마지막 봉은 실시간 가격을 따라 움직인다. */
export function SymbolChart({ symbol, livePrice }: { symbol: string; livePrice: number | null }) {
    const chart = useChart(symbol);
    if (chart.isLoading) {
        return <p className="mt-3 h-64 text-xs text-neutral-500 sm:h-80">차트를 불러오는 중…</p>;
    }
    if (chart.error || !chart.data) {
        return (
            <p role="alert" className="mt-3 text-xs text-yellow-500">
                차트를 불러오지 못했습니다(
                {chart.error instanceof ApiError ? chart.error.displayMessage : '오류'}). 주문은
                그대로 낼 수 있습니다.
            </p>
        );
    }
    return (
        <div className="mt-3">
            <PriceChart bars={chart.data.bars} ma={chart.data.ma} livePrice={livePrice} />
            <p className="mt-1 flex gap-3 text-[10px] text-neutral-500">
                {MA_LEGEND.map(({ period, color }) => (
                    <span key={period}>
                        <span style={{ color }}>━</span> {period}일선
                    </span>
                ))}
            </p>
        </div>
    );
}

/** 지표(siglens-core)·봇 규칙의 판독·저장된 AI 분석. 차트를 못 읽었으면 아무것도 그리지 않는다. */
export function SymbolAnalysis({ symbol }: { symbol: string }) {
    const { data } = useChart(symbol);
    if (!data) return null;
    const { indicators, rule, analysis } = data;
    return (
        <section className="rounded-lg border border-[#262626] bg-[#141414] p-4">
            <h2 className="text-sm font-semibold">{symbol} 분석</h2>

            <dl className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1 text-xs sm:grid-cols-4">
                <Stat label="RSI(14)" value={num(indicators.rsi14)} />
                <Stat label="MACD 히스토그램" value={num(indicators.macdHistogram)} />
                <Stat label="볼린저 상단" value={num(indicators.bollingerUpper)} />
                <Stat label="볼린저 하단" value={num(indicators.bollingerLower)} />
            </dl>

            <h3 className="mt-4 text-xs font-medium text-neutral-400">봇 규칙으로 보면</h3>
            <RuleReading rule={rule} />

            <h3 className="mt-4 text-xs font-medium text-neutral-400">AI 분석</h3>
            {analysis.length === 0 ? (
                <p className="mt-1 text-xs text-neutral-500">
                    저장된 AI 분석이 없습니다 — 봇의 진입 신호가 난 날에만 만들어집니다.
                </p>
            ) : (
                <ul className="mt-1 space-y-2">
                    {analysis.map((a) => (
                        <li key={a.type} className="text-xs">
                            <span className="flex items-center gap-2">
                                <span className="text-neutral-400">{typeLabel(a.type)}</span>
                                {a.signal && (
                                    <Badge
                                        label={signalLabel(a.signal)}
                                        variant={signalVariant(a.signal)}
                                    />
                                )}
                                {a.analyzedAt && (
                                    <span className="text-neutral-500">
                                        {new Date(a.analyzedAt).toLocaleDateString('ko-KR')}
                                    </span>
                                )}
                            </span>
                            {a.summary && <p className="mt-1 text-neutral-300">{a.summary}</p>}
                        </li>
                    ))}
                </ul>
            )}
        </section>
    );
}

function useChart(symbol: string) {
    return useQuery({
        queryKey: ['chart', symbol] as const,
        queryFn: ({ queryKey: [, qSymbol], signal }) => api.getChart(qSymbol, signal),
        refetchInterval: CHART_REFRESH_MS,
        staleTime: CHART_REFRESH_MS,
        retry: false,
    });
}

function Stat({ label, value }: { label: string; value: string }) {
    return (
        <div className="flex justify-between sm:block">
            <dt className="text-neutral-500">{label}</dt>
            <dd className="font-mono text-neutral-200">{value}</dd>
        </div>
    );
}

function RuleReading({ rule }: { rule: ChartData['rule'] }) {
    if (!rule) {
        return (
            <p className="mt-1 text-xs text-neutral-500">
                일봉이 200개 미만이라 규칙으로 읽을 수 없습니다.
            </p>
        );
    }
    return (
        <ul className="mt-1 space-y-1 text-xs">
            <li>
                <Mark ok={rule.aboveTrend} /> 200일선({num(rule.sma200)}){' '}
                {rule.aboveTrend ? '위' : '아래'}
            </li>
            <li>
                <Mark ok={rule.rsi2 != null && rule.rsi2 < rule.rsiEntry} /> RSI(2) {num(rule.rsi2)}{' '}
                <span className="text-neutral-500">(진입 기준 {rule.rsiEntry} 미만)</span>
            </li>
            <li className={rule.entrySignal ? 'text-green-400' : 'text-neutral-400'}>
                {rule.entrySignal
                    ? '종목 조건 충족 — 눌림매수 신호 구간입니다.'
                    : '종목 조건 미충족 — 봇은 지금 이 종목을 사지 않습니다.'}
                <span className="text-neutral-500"> 청산 기준 5일선 {num(rule.sma5)}</span>
            </li>
        </ul>
    );
}

function Mark({ ok }: { ok: boolean }) {
    return (
        <span className={ok ? 'text-green-400' : 'text-neutral-500'} aria-hidden="true">
            {ok ? '✓' : '✗'}
        </span>
    );
}
