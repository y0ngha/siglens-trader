import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError, CHART_TIMEFRAMES, type ChartData, type ChartTimeframe } from '@/lib/api';
import { Badge } from '@/components/Badge';
import { AVG_PRICE_COLOR, LEVEL_LEGEND, MA_LEGEND, PriceChart } from '@/components/PriceChart';
import { signalLabel, signalVariant, typeLabel } from '@/lib/analysis-labels';

const CHART_REFRESH_MS = 60_000;
const layerOf = (d: { layer?: string }) => d.layer ?? '기타';
const num = (n: number | null) => (n == null ? '-' : n.toFixed(2));

/** 일봉 차트(이동평균선·작도·내 평단 포함). 마지막 봉은 실시간 가격을 따라 움직인다. */
export function SymbolChart({
    symbol,
    timeframe = '1Day',
    onTimeframe = () => {},
    livePrice,
    avgPrice = null,
}: {
    symbol: string;
    timeframe?: ChartTimeframe;
    onTimeframe?: (timeframe: ChartTimeframe) => void;
    livePrice: number | null;
    /** 고른 계좌의 이 종목 평단. 보유가 없으면 null. */
    avgPrice?: number | null;
}) {
    const chart = useChart(symbol, timeframe);
    const [showDrawings, setShowDrawings] = useState(true);
    // 따로 끈 작도(패턴 이름, 캔들 패턴, 지지 / 저항 등). 종목을 바꿔도 같은 이름이면 꺼진 채다.
    const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());
    const all = chart.data?.drawings;
    const layers = useMemo(
        () => [
            ...new Set(
                all ? [...all.lines, ...all.levels, ...all.markers].map((d) => layerOf(d)) : [],
            ),
        ],
        [all],
    );
    const shown = useMemo(() => {
        if (!all || hidden.size === 0) return all ?? null;
        const keep = (d: { layer?: string }) => !hidden.has(layerOf(d));
        return {
            ...all,
            lines: all.lines.filter(keep),
            levels: all.levels.filter(keep),
            markers: all.markers.filter(keep),
        };
    }, [all, hidden]);
    const picker = (
        <div className="mt-3 flex gap-1" role="radiogroup" aria-label="시간축">
            {CHART_TIMEFRAMES.map(([value, label]) => (
                <button
                    key={value}
                    type="button"
                    role="radio"
                    aria-checked={timeframe === value}
                    onClick={() => onTimeframe(value)}
                    className={`min-h-11 flex-1 rounded text-xs ${
                        timeframe === value ? 'bg-[#262626] text-neutral-100' : 'text-neutral-500'
                    }`}
                >
                    {label}
                </button>
            ))}
        </div>
    );
    if (chart.isLoading) {
        return (
            // 불러오는 중, 실패, 성공 모두 같은 틀(div)이다: 시간축 버튼이 다시 만들어지면 누르던 손가락이 헛돈다.
            <div>
                {picker}
                <p className="mt-3 h-64 text-xs text-neutral-500 sm:h-80">차트를 불러오는 중…</p>
            </div>
        );
    }
    if (chart.error || !chart.data) {
        return (
            <div>
                {picker}
                <p role="alert" className="mt-3 text-xs text-yellow-500">
                    차트를 불러오지 못했습니다(
                    {chart.error instanceof ApiError ? chart.error.displayMessage : '오류'}). 주문은
                    그대로 낼 수 있습니다.
                </p>
            </div>
        );
    }
    const { drawings } = chart.data;
    const hasDrawings =
        drawings.markers.length + drawings.lines.length + drawings.levels.length > 0;
    const drawnKinds = new Set<string>((shown ?? drawings).levels.map((l) => l.kind));
    return (
        <div>
            {picker}
            <PriceChart
                key={`${symbol}:${timeframe}`}
                bars={chart.data.bars}
                ma={chart.data.ma}
                intraday={timeframe !== '1Day' && timeframe !== '1Week'}
                // 실시간 가격은 오늘의 일봉에만 넣는다. 분봉의 마지막 봉은 그 봉의 시간이 지났을 수 있다.
                livePrice={timeframe === '1Day' ? livePrice : null}
                drawings={showDrawings ? shown : null}
                avgPrice={avgPrice}
            />
            <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-[10px] text-neutral-500">
                {MA_LEGEND.map(({ period, color }) => (
                    <span key={period}>
                        <span style={{ color }}>━</span>{' '}
                        {timeframe === '1Day'
                            ? `${period}일선`
                            : timeframe === '1Week'
                              ? `${period}주선`
                              : `MA${period}`}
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
            {showDrawings && layers.length > 0 && (
                <div className="mt-1 flex flex-wrap gap-1.5" role="group" aria-label="작도 고르기">
                    {layers.map((layer) => (
                        <button
                            key={layer}
                            type="button"
                            aria-pressed={!hidden.has(layer)}
                            onClick={() =>
                                setHidden((prev) => {
                                    const next = new Set(prev);
                                    if (!next.delete(layer)) next.add(layer);
                                    return next;
                                })
                            }
                            className={`min-h-11 rounded px-3 text-xs ${
                                hidden.has(layer)
                                    ? 'bg-[#141414] text-neutral-600 line-through'
                                    : 'bg-[#1f1f1f] text-neutral-200'
                            }`}
                        >
                            {layer}
                        </button>
                    ))}
                </div>
            )}
            {showDrawings && hasDrawings && drawings.analyzedAt && (
                <p className="mt-1 text-[10px] text-neutral-500">
                    패턴과 가격선은 {new Date(drawings.analyzedAt).toLocaleDateString('ko-KR')} AI
                    분석 기준입니다.
                </p>
            )}
        </div>
    );
}

/** 지표(siglens-core)·봇 규칙의 판독·저장된 AI 분석. 차트를 못 읽었으면 아무것도 그리지 않는다. */
export function SymbolAnalysis({
    symbol,
    timeframe = '1Day',
}: {
    symbol: string;
    timeframe?: ChartTimeframe;
}) {
    const { data } = useChart(symbol, timeframe);
    if (!data) return null;
    const { indicators, rule, analysis, basic } = data;
    const tfLabel = CHART_TIMEFRAMES.find(([value]) => value === timeframe)?.[1] ?? timeframe;
    return (
        <section className="rounded-lg border border-[#262626] bg-[#141414] p-4">
            <h2 className="text-sm font-semibold">{symbol} 분석</h2>

            <dl className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1 text-xs sm:grid-cols-4">
                <Stat label="RSI(14)" value={num(indicators.rsi14)} />
                <Stat label="MACD 히스토그램" value={num(indicators.macdHistogram)} />
                <Stat label="볼린저 상단" value={num(indicators.bollingerUpper)} />
                <Stat label="볼린저 하단" value={num(indicators.bollingerLower)} />
            </dl>

            {basic && <BasicReading basic={basic} />}

            {timeframe === '1Day' && (
                <>
                    <h3 className="mt-4 text-xs font-medium text-neutral-400">봇 규칙으로 보면</h3>
                    <RuleReading rule={rule} />
                </>
            )}

            <div className="mt-4 flex items-start justify-between gap-2">
                <h3 className="shrink-0 pt-3 text-xs font-medium text-neutral-400">AI 분석</h3>
                <AnalyzeButton symbol={symbol} timeframe={timeframe} />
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
                                <span className="text-neutral-400">
                                    {a.type === 'technical'
                                        ? `기술적 (${tfLabel}봉)`
                                        : typeLabel(a.type)}
                                </span>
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
                            {a.details.length > 0 && (
                                <ul className="mt-2 space-y-1">
                                    {a.details.map((d) => (
                                        <li key={`${d.kind}-${d.name}`}>
                                            <details>
                                                <summary className="flex min-h-11 cursor-pointer items-center gap-2 text-neutral-300">
                                                    <span className="text-neutral-500">
                                                        {DETAIL_KIND[d.kind]}
                                                    </span>
                                                    {d.name}
                                                    {d.trend && (
                                                        <Badge
                                                            label={signalLabel(d.trend)}
                                                            variant={signalVariant(d.trend)}
                                                        />
                                                    )}
                                                </summary>
                                                <p className="pb-2 whitespace-pre-line text-neutral-400">
                                                    {d.summary}
                                                </p>
                                            </details>
                                        </li>
                                    ))}
                                </ul>
                            )}
                        </li>
                    ))}
                </ul>
            )}
        </section>
    );
}

const DETAIL_KIND = { pattern: '패턴', candle: '캔들', strategy: '전략' } as const;
const TREND_LABEL = { uptrend: '상승', downtrend: '하락', sideways: '횡보' } as const;
const STACK_LABEL = { bullish: '정배열', bearish: '역배열', mixed: '혼조' } as const;
const SWING_LABEL = { HH_HL: '높아지는 중', LH_LL: '낮아지는 중', mixed: '뚜렷하지 않음' } as const;
const REGIME_LABEL = { trending: '추세장', ranging: '박스권' } as const;
const MA_NAMES = [
    ['5', '단기 MA5'],
    ['20', '중기 MA20'],
    ['60', '중장기 MA60'],
    ['120', '장기 MA120'],
] as const;
const shortDate = (time: number) =>
    new Date(time * 1000).toLocaleDateString('ko-KR', { month: 'numeric', day: 'numeric' });

/**
 * AI 없이 봉만으로 읽은 기본 분석: 추세, 이동평균 배열, 거래량, 최근 신호(크로스, 다이버전스, 과매수/과매도 등).
 * 계산은 서버의 siglens-core다. AI 분석은 이 위에 패턴 해석과 가격 레벨을 더한다.
 */
function BasicReading({ basic }: { basic: NonNullable<ChartData['basic']> }) {
    const { structure, volume, levels } = basic;
    const levelText = (rows: typeof levels.support) =>
        rows.length === 0 ? '-' : rows.map((l) => `$${l.price.toFixed(2)} (${l.label})`).join(', ');
    return (
        <>
            <h3 className="mt-4 text-xs font-medium text-neutral-400">기본 분석</h3>
            <dl className="mt-1 grid grid-cols-2 gap-x-4 gap-y-1 text-xs sm:grid-cols-4">
                <Stat label="추세" value={TREND_LABEL[basic.trend]} />
                <Stat
                    label="이동평균 배열"
                    value={basic.maStack ? STACK_LABEL[basic.maStack] : '-'}
                />
                <Stat label="고점, 저점" value={SWING_LABEL[structure.swingStructure]} />
                <Stat
                    label="장세"
                    value={`${REGIME_LABEL[structure.regime]}${
                        structure.adx == null ? '' : ` (ADX ${structure.adx.toFixed(0)})`
                    }`}
                />
                {MA_NAMES.map(([period, name]) => (
                    <Stat key={period} label={name} value={num(basic.ma[period] ?? null)} />
                ))}
                <Stat
                    label="거래량 (20봉 평균 대비)"
                    value={volume.ratio == null ? '-' : `${volume.ratio.toFixed(1)}배`}
                />
                <Stat label="자금 흐름 MFI" value={num(volume.mfi)} />
                <Stat label="매집 / 분산 CMF" value={num(volume.cmf)} />
            </dl>
            <dl className="mt-2 space-y-1 text-xs">
                <div className="flex gap-2">
                    <dt className="shrink-0 text-neutral-500">가까운 지지</dt>
                    <dd className="text-neutral-300">{levelText(levels.support)}</dd>
                </div>
                <div className="flex gap-2">
                    <dt className="shrink-0 text-neutral-500">가까운 저항</dt>
                    <dd className="text-neutral-300">{levelText(levels.resistance)}</dd>
                </div>
            </dl>
            {basic.signals.length === 0 ? (
                <p className="mt-2 text-xs text-neutral-500">최근 신호가 없습니다.</p>
            ) : (
                <ul className="mt-2 flex flex-wrap gap-1.5" aria-label="최근 신호">
                    {basic.signals.map((s) => (
                        <li key={`${s.type}:${s.time}`} className="flex items-center gap-1 text-xs">
                            <Badge
                                label={s.phase === 'expected' ? `${s.label} 조짐` : s.label}
                                variant={s.direction === 'bullish' ? 'green' : 'red'}
                            />
                            <span className="text-neutral-500">{shortDate(s.time)}</span>
                        </li>
                    ))}
                </ul>
            )}
        </>
    );
}

const NEWS_STALE_MS = 5 * 60_000;

/** 종목의 최근 뉴스 머리기사. 못 읽으면 한 줄로 알리고 끝낸다(주문과 무관). */
export function SymbolNews({ symbol }: { symbol: string }) {
    const news = useQuery({
        queryKey: ['news', symbol] as const,
        queryFn: ({ queryKey: [, qSymbol], signal }) => api.getNews(qSymbol, signal),
        staleTime: NEWS_STALE_MS,
        refetchInterval: NEWS_STALE_MS,
        retry: false,
    });
    return (
        <section className="rounded-lg border border-[#262626] bg-[#141414] p-4">
            <h2 className="text-sm font-semibold">{symbol} 뉴스</h2>
            {news.isLoading ? (
                <p className="mt-2 text-xs text-neutral-500">뉴스를 불러오는 중…</p>
            ) : news.error || !news.data ? (
                <p role="alert" className="mt-2 text-xs text-yellow-500">
                    뉴스를 불러오지 못했습니다.
                </p>
            ) : news.data.items.length === 0 ? (
                <p className="mt-2 text-xs text-neutral-500">최근 7일 뉴스가 없습니다.</p>
            ) : (
                <ul className="mt-2 space-y-2">
                    {news.data.items.map((n) => (
                        <li key={n.id} className="text-xs">
                            <a
                                href={n.url}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="flex min-h-11 flex-col justify-center text-neutral-200 underline-offset-2 hover:underline"
                            >
                                {n.title}
                                <span className="text-neutral-500">
                                    {n.source},{' '}
                                    {new Date(n.publishedAt).toLocaleString('ko-KR', {
                                        month: 'numeric',
                                        day: 'numeric',
                                        hour: '2-digit',
                                        minute: '2-digit',
                                    })}
                                </span>
                            </a>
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
function AnalyzeButton({ symbol, timeframe }: { symbol: string; timeframe: ChartTimeframe }) {
    const queryClient = useQueryClient();
    const [waiting, setWaiting] = useState(false);
    const [message, setMessage] = useState<string | null>(null);
    // 방금 받은 분석이 있다는 답을 본 뒤의 누름은 재분석이다 — 모르고 눌러 LLM을 또 부르지는 않게 한 번 묻는다.
    const [fresh, setFresh] = useState(false);
    useEffect(() => {
        setWaiting(false);
        setMessage(null);
        setFresh(false);
    }, [symbol, timeframe]);

    const start = useMutation({
        mutationFn: () => api.triggerAnalysis(symbol, timeframe, fresh),
        onMutate: () => setMessage(null),
        onSuccess: ({ status }) => {
            if (status === 'running') {
                // 앞선 실행의 마지막 상태(idle)가 캐시에 남아 있으면 새 실행을 곧바로 끝난 것으로 읽는다.
                queryClient.removeQueries({ queryKey: ['analysis-status', symbol, timeframe] });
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
        queryKey: ['analysis-status', symbol, timeframe] as const,
        queryFn: ({ queryKey: [, qSymbol, qTimeframe], signal }) =>
            api.getAnalysisStatus(qSymbol, qTimeframe, signal),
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

function useChart(symbol: string, timeframe: ChartTimeframe) {
    return useQuery({
        queryKey: ['chart', symbol, timeframe] as const,
        queryFn: ({ queryKey: [, qSymbol, qTimeframe], signal }) =>
            api.getChart(qSymbol, qTimeframe, signal),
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
