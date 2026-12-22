import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError, type ChartData } from '@/lib/api';
import { Badge } from '@/components/Badge';
import { AVG_PRICE_COLOR, LEVEL_LEGEND, MA_LEGEND, PriceChart } from '@/components/PriceChart';
import { signalLabel, signalVariant, typeLabel } from '@/lib/analysis-labels';

const CHART_REFRESH_MS = 60_000;
const num = (n: number | null) => (n == null ? '-' : n.toFixed(2));

/** 일봉 차트(이동평균선·작도·내 평단 포함). 마지막 봉은 실시간 가격을 따라 움직인다. */
export function SymbolChart({
    symbol,
    livePrice,
    avgPrice = null,
}: {
    symbol: string;
    livePrice: number | null;
    /** 고른 계좌의 이 종목 평단. 보유가 없으면 null. */
    avgPrice?: number | null;
}) {
    const chart = useChart(symbol);
    const [showDrawings, setShowDrawings] = useState(true);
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
    const { drawings } = chart.data;
    const hasDrawings =
        drawings.markers.length + drawings.lines.length + drawings.levels.length > 0;
    const drawnKinds = new Set<string>(drawings.levels.map((l) => l.kind));
    return (
        <div className="mt-3">
            <PriceChart
                key={symbol}
                bars={chart.data.bars}
                ma={chart.data.ma}
                livePrice={livePrice}
                drawings={showDrawings ? drawings : null}
                avgPrice={avgPrice}
            />
            <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-[10px] text-neutral-500">
                {MA_LEGEND.map(({ period, color }) => (
                    <span key={period}>
                        <span style={{ color }}>━</span> {period}일선
                    </span>
                ))}
                {avgPrice != null && (
                    <span>
                        <span style={{ color: AVG_PRICE_COLOR }}>┄</span> 내 평단 $
                        {avgPrice.toFixed(2)}
                    </span>
                )}
                {showDrawings &&
                    LEVEL_LEGEND.filter((l) => drawnKinds.has(l.kind)).map(
                        ({ kind, label, color }) => (
                            <span key={kind}>
                                <span style={{ color }}>┄</span> {label}
                            </span>
                        ),
                    )}
                {hasDrawings && (
                    <button
                        type="button"
                        aria-pressed={showDrawings}
                        onClick={() => setShowDrawings((v) => !v)}
                        className="ml-auto min-h-11 rounded px-2 text-xs text-neutral-300 underline-offset-2 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500"
                    >
                        작도 {showDrawings ? '끄기' : '켜기'}
                    </button>
                )}
            </div>
            {showDrawings && hasDrawings && (
                <p className="text-[10px] text-neutral-500">
                    {drawings.analyzedAt
                        ? `선, 가격선은 ${new Date(drawings.analyzedAt).toLocaleDateString('ko-KR')} AI 분석의 것입니다. `
                        : ''}
                    ▲▼●는 최근 캔들 패턴입니다.
                    {drawings.patterns.length > 0 &&
                        ` 그려진 작도: ${drawings.patterns.join(', ')}.`}
                </p>
            )}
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

            <div className="mt-4 flex items-start justify-between gap-2">
                <h3 className="shrink-0 pt-3 text-xs font-medium text-neutral-400">AI 분석</h3>
                <AnalyzeButton symbol={symbol} />
            </div>
            {analysis.length === 0 ? (
                <p className="mt-1 text-xs text-neutral-500">
                    저장된 AI 분석이 없습니다. 받으면 차트에 패턴, 지지, 저항, 진입, 손절, 목표가
                    그려집니다.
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

const ANALYSIS_POLL_MS = 3000;

/**
 * 즉석 AI 기술적 분석 — 서버가 siglens-core 분석(회원 등급)을 돌려 저장하고, 끝나면 차트를 다시 읽어 작도를 얹는다.
 * 분석은 수십 초가 걸려 시작만 하고 끝났는지 묻는다.
 */
function AnalyzeButton({ symbol }: { symbol: string }) {
    const queryClient = useQueryClient();
    const [waiting, setWaiting] = useState(false);
    const [message, setMessage] = useState<string | null>(null);
    // 방금 받은 분석이 있다는 답을 본 뒤의 누름은 재분석이다 — 모르고 눌러 LLM을 또 부르지는 않게 한 번 묻는다.
    const [fresh, setFresh] = useState(false);
    useEffect(() => {
        setWaiting(false);
        setMessage(null);
        setFresh(false);
    }, [symbol]);

    const start = useMutation({
        mutationFn: () => api.triggerAnalysis(symbol, fresh),
        onMutate: () => setMessage(null),
        onSuccess: ({ status }) => {
            if (status === 'running') {
                // 앞선 실행의 마지막 상태(idle)가 캐시에 남아 있으면 새 실행을 곧바로 끝난 것으로 읽는다.
                queryClient.removeQueries({ queryKey: ['analysis-status', symbol] });
                setFresh(false);
                return setWaiting(true);
            }
            setFresh(true);
            setMessage('방금 받은 분석이 있습니다. 다시 돌리려면 한 번 더 누르세요.');
            void queryClient.invalidateQueries({ queryKey: ['chart', symbol] });
        },
        onError: (err) => setMessage(err instanceof ApiError ? err.displayMessage : String(err)),
    });
    const status = useQuery({
        queryKey: ['analysis-status', symbol] as const,
        queryFn: ({ queryKey: [, qSymbol], signal }) => api.getAnalysisStatus(qSymbol, signal),
        enabled: waiting,
        refetchInterval: ANALYSIS_POLL_MS,
        staleTime: 0,
        gcTime: 0,
    });
    useEffect(() => {
        if (!waiting || status.data?.status !== 'idle') return;
        setWaiting(false);
        setMessage(status.data.error ? `분석 실패: ${status.data.error}` : null);
        void queryClient.invalidateQueries({ queryKey: ['chart', symbol] });
    }, [waiting, status.data, queryClient, symbol]);

    const busy = waiting || start.isPending;
    return (
        <span className="flex min-w-0 flex-col items-end gap-1">
            <button
                type="button"
                disabled={busy}
                onClick={() => start.mutate()}
                className="min-h-11 rounded bg-[#1f1f1f] px-3 text-xs text-neutral-200 disabled:opacity-50"
            >
                {busy ? '분석 중…' : fresh ? '다시 분석' : 'AI 분석 받기'}
            </button>
            {message && (
                <span role="status" className="text-right text-[11px] text-yellow-500">
                    {message}
                </span>
            )}
        </span>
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
                    ? '종목 조건 충족: 눌림매수 신호 구간입니다.'
                    : '종목 조건 미충족: 봇은 지금 이 종목을 사지 않습니다.'}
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
