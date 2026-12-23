import { useCallback, useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
    api,
    CHART_TIMEFRAMES,
    type AnalysisKind,
    type ChartData,
    type ChartTimeframe,
} from '@/lib/api';
import { Badge } from '@/components/Badge';
import { CARD, Panel } from '@/components/Panel';
import { LEVEL_LEGEND, PriceChart } from '@/components/PriceChart';
import { usePalette } from '@/lib/theme';
import { PriceLadder, type OrderLine } from '@/components/PriceLadder';
import { signalLabel, signalVariant } from '@/lib/analysis-labels';
import { FLOW_BARS, maName, readGroups, type Flow, type Reading, type Tone } from '@/lib/readings';
import {
    errorText,
    PANE_NAMES,
    readPanes,
    rememberPanes,
    shortDate,
    shortDateTime,
    signed,
    usd,
    type LevelAction,
    type PaneName,
    type PriceAction,
} from '@/lib/trade';
import { useChart } from '@/lib/useChart';

const layerOf = (d: { layer?: string }) => d.layer ?? '기타';

const NO_LINES: OrderLine[] = [];

/** 시간축 고르기. 차트와 분석이 같은 시간축을 본다. */
function TimeframePicker({
    value,
    onChange,
}: {
    value: ChartTimeframe;
    onChange: (timeframe: ChartTimeframe) => void;
}) {
    return (
        <div className="flex min-w-0 flex-1 gap-0.5" role="radiogroup" aria-label="시간축">
            {CHART_TIMEFRAMES.map(([timeframe, label]) => (
                <button
                    key={timeframe}
                    type="button"
                    role="radio"
                    aria-checked={timeframe === value}
                    onClick={() => onChange(timeframe)}
                    className={`min-h-11 flex-1 rounded text-xs ${
                        timeframe === value ? 'bg-fill-strong text-neutral-100' : 'text-neutral-500'
                    }`}
                >
                    {label}
                </button>
            ))}
        </div>
    );
}

/** 차트(이동평균선, 작도, 내 평단, 대기 주문 포함). 일봉의 마지막 봉은 실시간 가격을 따라 움직인다. */
export function SymbolChart({
    symbol,
    timeframe = '1Day',
    onTimeframe = () => {},
    regularOnly = true,
    onRegularOnly = () => {},
    livePrice,
    regularPrice = livePrice,
    avgPrice = null,
    orderLines = NO_LINES,
    canSell = false,
    onPick,
}: {
    symbol: string;
    timeframe?: ChartTimeframe;
    onTimeframe?: (timeframe: ChartTimeframe) => void;
    /** 정규장만 보는가. 끄면 정규장 밖의 봉과 가격까지 그린다. */
    regularOnly?: boolean;
    onRegularOnly?: (on: boolean) => void;
    /** 지금 거래되는 가격(정규장 밖이면 그 장의 것). */
    livePrice: number | null;
    /** 정규장의 가격. 정규장만 보면 오늘의 일봉은 이것을 따른다. */
    regularPrice?: number | null;
    /** 고른 계좌의 이 종목 평단. 보유가 없으면 null. */
    avgPrice?: number | null;
    /** 고른 계좌가 이 종목에 걸어 둔 지정가 주문과 가격 예약. */
    orderLines?: OrderLine[];
    /** 수동으로 팔 수 있는 주식이 있다. */
    canSell?: boolean;
    /** 차트에서 고른 가격으로 주문, 손절, 익절을 연다. */
    onPick?: (action: PriceAction, price: number) => void;
}) {
    const chart = useChart(symbol, timeframe, !regularOnly);
    const [showDrawings, setShowDrawings] = useState(true);
    // 따로 끈 작도(패턴 이름, 캔들 패턴, 지지 / 저항 등). 종목을 바꿔도 같은 이름이면 꺼진 채다.
    const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());
    const [picked, setPicked] = useState<{ price: number; y: number } | null>(null);
    useEffect(() => setPicked(null), [symbol, timeframe]);
    const colors = usePalette();
    const [panes, setPanes] = useState(readPanes);
    const togglePane = (name: PaneName) => {
        const next = PANE_NAMES.filter((n) => panes.includes(n) !== (n === name));
        rememberPanes(next);
        setPanes(next);
    };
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
        if (!all) return null;
        const keep = (d: { layer?: string }) => !hidden.has(layerOf(d));
        const levels = all.levels.filter(keep);
        const isKey = (l: { kind: string }) => l.kind === 'support' || l.kind === 'resistance';
        // 진입, 손절, 목표와 같은 가격의 지지와 저항은 이름표를 하나로 줄인다. 겹친 이름표는 서로를 밀어 제 가격에서 벗어난다.
        const plan = new Set(levels.filter((l) => !isKey(l)).map((l) => l.price));
        return {
            ...all,
            lines: all.lines.filter(keep),
            levels: levels.filter((l) => !isKey(l) || !plan.has(l.price)),
            markers: all.markers.filter(keep),
        };
    }, [all, hidden]);
    const myLines = useMemo(
        () => [
            ...(avgPrice == null ? [] : [{ price: avgPrice, title: '평단' }]),
            ...orderLines.map((l) => ({ price: l.price, title: l.text })),
            ...(picked ? [{ price: picked.price, title: '', picked: true }] : []),
        ],
        [avgPrice, orderLines, picked],
    );
    const picker = (
        <ReadingBar
            timeframe={timeframe}
            onTimeframe={onTimeframe}
            regularOnly={regularOnly}
            onRegularOnly={onRegularOnly}
            failed={!regularOnly && chart.data?.extended === false}
            close={regularPrice === livePrice ? null : regularPrice}
        />
    );
    if (chart.isLoading) {
        return (
            // 불러오는 중, 실패, 성공 모두 같은 틀(div)이다: 시간축 버튼이 다시 만들어지면 누르던 손가락이 헛돈다.
            <div className={CHART_TAB}>
                {picker}
                <div className={CARD}>
                    <p className="h-64 text-xs text-neutral-500 sm:h-80">차트를 불러오는 중…</p>
                </div>
            </div>
        );
    }
    if (chart.error || !chart.data) {
        return (
            <div className={CHART_TAB}>
                {picker}
                <div className={CARD}>
                    <p role="alert" className="text-xs text-yellow-500">
                        차트를 불러오지 못했습니다.
                        {chart.error && ` (${errorText(chart.error)})`}
                    </p>
                </div>
            </div>
        );
    }
    const { drawings } = chart.data;
    const hasDrawings =
        drawings.markers.length + drawings.lines.length + drawings.levels.length > 0;
    const drawnKinds = new Set<string>((shown ?? drawings).levels.map((l) => l.kind));
    /** 점선으로 그은 가격: 내 평단과, 지금 그려져 있는 분석의 가격. */
    const priceLines: Array<[name: string, color: string]> = [
        ...(avgPrice == null
            ? []
            : [[`내 평단 ${usd(avgPrice)}`, colors.mine] as [string, string]]),
        ...(showDrawings
            ? LEVEL_LEGEND.filter((l) => drawnKinds.has(l.kind)).map(
                  ({ kind, label }): [string, string] => [label, colors.level[kind]],
              )
            : []),
    ];
    return (
        <div className={CHART_TAB}>
            {picker}
            <div className={CARD}>
                <div className="relative">
                    <PriceChart
                        key={`${symbol}:${timeframe}:${regularOnly}`}
                        bars={chart.data.bars}
                        ma={chart.data.ma}
                        oscillators={chart.data.oscillators}
                        panes={panes}
                        intraday={timeframe !== '1Day' && timeframe !== '1Week'}
                        // 실시간 가격은 오늘의 일봉에만 넣는다. 분봉의 마지막 봉은 그 봉의 시간이 지났을 수 있다.
                        livePrice={
                            timeframe !== '1Day' ? null : regularOnly ? regularPrice : livePrice
                        }
                        drawings={showDrawings ? shown : null}
                        myLines={myLines}
                        onPick={onPick && ((price, y) => setPicked({ price, y }))}
                        toolbar={
                            <ToggleRow name="지표">
                                {PANE_NAMES.map((name) => (
                                    <Toggle
                                        key={name}
                                        on={panes.includes(name)}
                                        onClick={() => togglePane(name)}
                                    >
                                        {name}
                                    </Toggle>
                                ))}
                            </ToggleRow>
                        }
                    />
                    {picked && onPick && (
                        <PickedPrice
                            {...picked}
                            now={livePrice ?? chart.data.bars.at(-1)?.close ?? picked.price}
                            canSell={canSell}
                            onAction={(action) => {
                                setPicked(null);
                                onPick(action, picked.price);
                            }}
                            onClose={() => setPicked(null)}
                        />
                    )}
                </div>
                <div
                    className="border-line text-2xs mt-2 space-y-2 border-t pt-2.5 text-neutral-400"
                    role="group"
                    aria-label="선 이름"
                >
                    <ul className="flex flex-wrap justify-between gap-x-1 gap-y-1.5">
                        {Object.entries(colors.ma).map(([period, color]) => (
                            <LineName key={period} color={color}>
                                {maName(period, timeframe)}
                            </LineName>
                        ))}
                    </ul>
                    {priceLines.length > 0 && (
                        <ul className="grid grid-cols-3 gap-x-2 gap-y-1.5 sm:grid-cols-6">
                            {priceLines.map(([name, color]) => (
                                <LineName key={name} color={color} dashed>
                                    {name}
                                </LineName>
                            ))}
                        </ul>
                    )}
                </div>
                {hasDrawings && (
                    <div
                        className="border-line mt-2.5 border-t pt-1"
                        role="group"
                        aria-label="작도"
                    >
                        <div className="flex items-center justify-between gap-2">
                            <span className="text-xs text-neutral-500">
                                작도{' '}
                                {showDrawings && drawings.analyzedAt && (
                                    <span className="text-2xs">
                                        (AI 분석 {shortDateTime(drawings.analyzedAt)})
                                    </span>
                                )}
                            </span>
                            <button
                                type="button"
                                aria-label={`작도 ${showDrawings ? '끄기' : '켜기'}`}
                                aria-pressed={showDrawings}
                                onClick={() => setShowDrawings((v) => !v)}
                                className="min-h-11 shrink-0 pl-3 text-xs text-blue-400"
                            >
                                모두 {showDrawings ? '끄기' : '켜기'}
                            </button>
                        </div>
                        {showDrawings && (
                            // 종류가 많으면 옆으로 넘긴다. 카드 끝까지 이어져야 더 있는 줄 안다.
                            <div className="scrollbar-hide -mx-3 flex gap-1.5 overflow-x-auto px-3">
                                {layers.map((layer) => (
                                    <Toggle
                                        key={layer}
                                        on={!hidden.has(layer)}
                                        onClick={() =>
                                            setHidden((prev) => {
                                                const next = new Set(prev);
                                                if (!next.delete(layer)) next.add(layer);
                                                return next;
                                            })
                                        }
                                    >
                                        {layer}
                                    </Toggle>
                                ))}
                            </div>
                        )}
                    </div>
                )}
            </div>
        </div>
    );
}

const CHART_TAB = 'flex flex-col gap-3';

const PICKED_HEIGHT = 52;

/** 차트에서 고른 가격과 그 가격으로 할 수 있는 것. 고른 선을 가리지 않게 위에(자리가 없으면 아래에) 띄운다. */
function PickedPrice({
    price,
    y,
    now,
    canSell,
    onAction,
    onClose,
}: {
    price: number;
    y: number;
    /** 현재가. 이보다 위인지 아래인지로 할 수 있는 것이 갈린다. */
    now: number;
    canSell: boolean;
    onAction: (action: PriceAction) => void;
    onClose: () => void;
}) {
    const above = price > now;
    // 같은 가격이라도 "매도"는 오늘까지의 지정가이고 "익절"은 30일 예약이다.
    const actions: Array<{ action: PriceAction; text: string; how: string; color: string }> = [
        {
            action: 'buy',
            text: '매수',
            how: above ? '예약' : '지정가',
            color: 'bg-green-500 text-on-buy',
        },
    ];
    if (canSell && above) {
        actions.push({
            action: 'sell',
            text: '매도',
            how: '지정가',
            color: 'bg-red-500 text-white',
        });
    }
    if (canSell) {
        actions.push({
            action: above ? 'target' : 'stop',
            text: above ? '익절' : '손절',
            how: '30일 예약',
            color: 'bg-fill-press text-neutral-50',
        });
    }
    return (
        <div
            role="group"
            aria-label="고른 가격"
            style={{ top: y > PICKED_HEIGHT + 8 ? y - PICKED_HEIGHT - 4 : y + 8 }}
            className="border-line-strong bg-fill absolute left-0 z-20 flex items-center gap-1 rounded-lg border p-1 shadow-lg"
        >
            <span className="px-1.5 text-sm font-semibold tabular-nums">
                {usd(price)}
                <span className="block text-xs font-normal text-neutral-400">
                    {signed((price / now - 1) * 100, 1)}%
                </span>
            </span>
            {actions.map(({ action, text, how, color }) => (
                <button
                    key={action}
                    type="button"
                    onClick={() => onAction(action)}
                    className={`min-h-11 min-w-12 rounded px-2 text-sm leading-tight font-semibold ${color}`}
                >
                    {text} <span className="text-2xs block font-normal">{how}</span>
                </button>
            ))}
            <button
                type="button"
                aria-label="닫기"
                onClick={onClose}
                className="min-h-11 min-w-9 text-neutral-400"
            >
                ✕
            </button>
        </div>
    );
}

/** 선 하나의 이름과 견본. 견본을 글자(━, ┄)로 적으면 아이폰에서 점선이 실처럼 가늘어 색을 알아볼 수 없다. */
function LineName({
    color,
    dashed = false,
    children,
}: {
    color: string;
    dashed?: boolean;
    children: React.ReactNode;
}) {
    return (
        <li className="flex items-center gap-1 whitespace-nowrap">
            <span
                aria-hidden="true"
                className="h-[3px] w-3.5 shrink-0"
                style={{
                    background: dashed
                        ? `repeating-linear-gradient(90deg, ${color} 0 3px, transparent 3px 5.5px)`
                        : color,
                }}
            />
            {children}
        </li>
    );
}

/** 이름과, 끄고 켜는 것들의 한 줄. */
function ToggleRow({ name, children }: { name: string; children: React.ReactNode }) {
    return (
        <div className="flex min-w-0 items-center gap-2" role="group" aria-label={name}>
            <span className="shrink-0 text-xs text-neutral-500">{name}</span>
            <div className="scrollbar-hide flex min-w-0 gap-1.5 overflow-x-auto">{children}</div>
        </div>
    );
}

/** 켜면 칠하고 끄면 테두리만 남긴다. 줄을 그어 지우면 못 쓰는 버튼으로 읽힌다. */
function Toggle({
    on,
    onClick,
    children,
}: {
    on: boolean;
    onClick: () => void;
    children: React.ReactNode;
}) {
    return (
        <button
            type="button"
            aria-pressed={on}
            onClick={onClick}
            className={`min-h-11 shrink-0 rounded border px-3 text-xs ${
                on
                    ? 'border-fill-strong bg-fill-strong text-neutral-100'
                    : 'border-line-strong text-neutral-500'
            }`}
        >
            {children}
        </button>
    );
}

/** 정규장만 볼지, 시간외까지 다 볼지. 켜짐과 꺼짐이 헷갈리지 않게 글자로 적는다. */
function RegularOnly({ on, onChange }: { on: boolean; onChange: (on: boolean) => void }) {
    return (
        <button
            type="button"
            aria-pressed={on}
            onClick={() => onChange(!on)}
            className="border-line-strong text-2xs min-h-11 shrink-0 rounded border px-2 leading-tight text-neutral-400"
        >
            정규장만{' '}
            <span
                className={`block text-xs font-semibold ${on ? 'text-green-400' : 'text-yellow-400'}`}
            >
                {on ? 'ON' : 'OFF'}
            </span>
        </button>
    );
}

type Analysis = ChartData['analysis'][number];

/** 글이 많은 탭: 줄을 낱말 사이에서 바꾼다. 한글은 기본값이면 낱말 가운데에서 꺾인다. */
export const READABLE = 'break-keep [overflow-wrap:anywhere]';

/** 내 것: 분석의 가격 사이에 같이 놓을 평단과 걸어 둔 주문. */
export interface MyLines {
    avgPrice: number | null;
    quantity: number;
    orders: OrderLine[];
    /** 수동으로 팔 수 있는 주식이 있다. */
    canSell: boolean;
}
const NOTHING_MINE: MyLines = { avgPrice: null, quantity: 0, orders: NO_LINES, canSell: false };

/** AI 분석, 기본 분석(siglens-core), 지지와 저항, 최근 신호, 봇의 매수 조건. */
export function SymbolAnalysis({
    symbol,
    timeframe = '1Day',
    onTimeframe = () => {},
    regularOnly = true,
    onRegularOnly = () => {},
    livePrice = null,
    regularPrice = livePrice,
    mine = NOTHING_MINE,
    onPick = () => {},
}: {
    symbol: string;
    timeframe?: ChartTimeframe;
    onTimeframe?: (timeframe: ChartTimeframe) => void;
    /** 정규장만 보는가. 끄면 기본 분석도 AI 분석도 정규장 밖의 봉과 가격까지 본다. */
    regularOnly?: boolean;
    onRegularOnly?: (on: boolean) => void;
    livePrice?: number | null;
    /** 정규장의 가격. 지금 가격과 다르면 정규장 밖이다. */
    regularPrice?: number | null;
    mine?: MyLines;
    /** 가격표의 줄을 눌렀다: 그 가격으로 손절, 익절, 매수를 연다. */
    onPick?: (action: LevelAction, price: number) => void;
}) {
    const chart = useChart(symbol, timeframe, !regularOnly);
    const { data } = chart;
    const technical = data?.analysis.find((a) => a.type === 'technical');
    // 시간축과 무관한 분석. 봇이 산 종목이면 리뷰가 남긴 것이 있다.
    const others = (data?.analysis ?? []).filter(
        (a) => a.type === 'news' || a.type === 'fundamental',
    );
    // 스위치를 바꾸면 받아 둔 분석이 사라진 것처럼 보인다. 어디에 있는지 말한다. 시간외를 읽지 못해 서버가 정규장만으로
    // 답했으면 스위치가 가리키는 반대쪽과 다르다.
    const elsewhere = !technical && data?.otherAnalysis && data.extended === !regularOnly;
    // 지표는 이 봉까지 읽은 것이라 판독도 이 봉의 종가로 한다. 가격표만 머리의 현재가를 따른다.
    const close = data?.bars.at(-1)?.close ?? null;
    return (
        <div className={`flex flex-col gap-5 ${READABLE}`}>
            <ReadingBar
                timeframe={timeframe}
                onTimeframe={onTimeframe}
                regularOnly={regularOnly}
                onRegularOnly={onRegularOnly}
                failed={!regularOnly && data?.extended === false}
                close={regularPrice === livePrice ? null : regularPrice}
            />
            <Panel
                title="AI 분석"
                aside={
                    <AnalyzeButton
                        symbol={symbol}
                        kind="technical"
                        timeframe={timeframe}
                        extended={!regularOnly}
                    />
                }
            >
                {!data ? (
                    <p
                        role={chart.isLoading ? undefined : 'alert'}
                        className={`text-sm ${chart.isLoading ? 'text-neutral-400' : 'text-yellow-500'}`}
                    >
                        {chart.isLoading ? '분석을 불러오는 중…' : '분석을 불러오지 못했습니다.'}
                    </p>
                ) : (
                    (technical || elsewhere || others.length > 0) && (
                        <div className="space-y-3 text-sm">
                            {technical && <TechnicalReading symbol={symbol} analysis={technical} />}
                            {elsewhere && (
                                <button
                                    type="button"
                                    onClick={() => onRegularOnly(!regularOnly)}
                                    className="min-h-11 text-xs text-blue-400"
                                >
                                    정규장만 {regularOnly ? 'OFF로' : 'ON으로'} 받은 분석 보기
                                </button>
                            )}
                            {others.map((a) => (
                                <div key={a.type}>
                                    <AnalysisHead
                                        title={a.type === 'news' ? '뉴스' : '실적과 재무'}
                                        of={a}
                                    />
                                    {a.summary && (
                                        <p className="mt-1 leading-relaxed text-neutral-200">
                                            {a.summary}
                                        </p>
                                    )}
                                </div>
                            ))}
                        </div>
                    )
                )}
            </Panel>
            {data && close != null && (
                <>
                    {/* 여기서 바로 주문한다. 긴 기본 분석 아래에 두면 찾지 못한다. */}
                    <Panel title="지지와 저항">
                        <PriceLadder
                            price={livePrice ?? close}
                            levels={data.levels}
                            onPick={onPick}
                            {...mine}
                        />
                    </Panel>
                    <Panel
                        title="기본 분석"
                        aside={
                            <span className="text-xs text-neutral-500">
                                최근 {FLOW_BARS}
                                {timeframe === '1Day' ? '일' : timeframe === '1Week' ? '주' : '봉'}
                            </span>
                        }
                    >
                        {readGroups(data).map((group) => (
                            <Readings key={group.name} {...group} />
                        ))}
                    </Panel>
                </>
            )}
            {data?.basic && <Signals signals={data.basic.signals} timeframe={timeframe} />}
            {data && timeframe === '1Day' && <RuleReading rule={data.rule} />}
        </div>
    );
}

interface SessionReading {
    timeframe: ChartTimeframe;
    regularOnly: boolean;
    /** 시간외까지 보려 했는데 읽지 못했다. */
    failed: boolean;
    /** 정규장 밖이라 지금 가격과 다른 정규장 종가. 정규장 가격이 지금 가격이면 null. */
    close: number | null;
}

/** 차트와 분석이 같이 쓰는 머리: 시간축과, 정규장만 볼지. 불러오는 동안에도 같은 자리에 있다. */
function ReadingBar({
    timeframe,
    regularOnly,
    failed,
    close,
    onTimeframe,
    onRegularOnly,
}: SessionReading & {
    onTimeframe: (timeframe: ChartTimeframe) => void;
    onRegularOnly: (on: boolean) => void;
}) {
    return (
        <div>
            <div className="flex items-center gap-1.5">
                <TimeframePicker value={timeframe} onChange={onTimeframe} />
                <RegularOnly on={regularOnly} onChange={onRegularOnly} />
            </div>
            {failed ? (
                <p role="alert" className="mt-1 px-1 text-xs text-yellow-500">
                    시간외 시세를 읽지 못해 정규장만 봤습니다.
                </p>
            ) : (
                // 머리의 가격과 다른 가격으로 읽은 것이다.
                regularOnly &&
                close != null && (
                    <p className="mt-1 px-1 text-xs text-neutral-500">정규장 종가 {usd(close)}</p>
                )
            )}
        </div>
    );
}

const TONE_CLASS: Record<Tone, string> = {
    up: 'text-green-400',
    down: 'text-red-400',
    hot: 'text-yellow-400',
    flat: 'text-neutral-100',
};
const STRIP_CLASS: Record<Tone, string> = {
    up: 'bg-green-500',
    down: 'bg-red-500',
    hot: 'bg-yellow-400',
    flat: 'bg-neutral-600',
};

/** 같은 것을 재는 지표 한 묶음. 줄마다 무엇이, 지금 어떤 상태로 며칠째인지, 그 앞은 어땠는지. 띠의 폭이 모두 같아 언제 같이 바뀌었는지 보인다. */
function Readings({ name, items }: { name: string; items: Reading[] }) {
    return (
        <div className="border-line-strong border-t py-3 first:border-0 first:pt-0 last:pb-0">
            <h4 className="mb-2 text-xs font-semibold text-neutral-200">{name}</h4>
            <dl className="space-y-3">
                {items.map((r) => (
                    <div key={r.name} className="flex gap-2">
                        <dt className="w-16 shrink-0 pt-0.5 text-xs text-neutral-400">{r.name}</dt>
                        <dd className="min-w-0 flex-1">
                            <p className="flex items-baseline gap-1.5">
                                <span className={`text-base font-semibold ${TONE_CLASS[r.tone]}`}>
                                    {r.state}
                                </span>
                                {r.flow && (
                                    <span className="text-xs text-neutral-200">
                                        {r.flow.lasted}
                                    </span>
                                )}
                                <span className="ml-auto text-xs text-neutral-400 tabular-nums">
                                    {r.value}
                                </span>
                            </p>
                            {r.flow && (
                                <p className="mt-1 flex items-center gap-2 text-xs text-neutral-400">
                                    <Strip name={r.name} flow={r.flow} />
                                    <span className="w-27 shrink-0 text-right">
                                        {r.flow.before && `이전 ${r.flow.before}`}
                                    </span>
                                </p>
                            )}
                        </dd>
                    </div>
                ))}
            </dl>
        </div>
    );
}

/** 최근 봉들의 상태를 색으로. 오른쪽 끝이 지금이다. */
function Strip({ name, flow }: { name: string; flow: Flow }) {
    return (
        <span
            role="img"
            aria-label={`${name}의 흐름: ${flow.story}`}
            className="flex h-1.5 min-w-0 flex-1 gap-px overflow-hidden rounded-full"
        >
            {flow.strip.map((part, i) => (
                <span
                    key={i}
                    className={part.tone ? STRIP_CLASS[part.tone] : ''}
                    style={{ flex: `${part.bars} 1 0` }}
                />
            ))}
        </span>
    );
}

/** 분석의 이름, 방향, 받은 시각. */
export function AnalysisHead({ title, of }: { title?: string; of: Analysis }) {
    return (
        <p className="flex items-center gap-2 text-xs">
            {title && <span className="text-sm font-medium">{title}</span>}
            {of.signal && (
                <Badge label={signalLabel(of.signal)} variant={signalVariant(of.signal)} />
            )}
            {of.analyzedAt && (
                <span className="text-neutral-400">{shortDateTime(of.analyzedAt)}</span>
            )}
        </p>
    );
}

const MARKET_TREND: Record<string, string> = {
    bullish: '상승 추세',
    bearish: '하락 추세',
    neutral: '횡보',
};

/** 이보다 긴 요약은 접어 둔다(폰에서 세 줄 남짓). */
const SHORT_SUMMARY = 80;

/** AI 분석. 길어서 요약의 앞부분만 보이고, 나머지와 패턴, 캔들, 전략의 해석은 누르면 펼친다. */
function TechnicalReading({ symbol, analysis }: { symbol: string; analysis: Analysis }) {
    const [open, setOpen] = useState(false);
    const { market, details, summary } = analysis;
    const inside = (['pattern', 'candle', 'strategy'] as const)
        .map((kind) => [DETAIL_KIND[kind], details.filter((d) => d.kind === kind).length] as const)
        .filter(([, count]) => count > 0)
        .map(([name, count]) => `${name} ${count}`)
        .join(', ');
    const hasMore = (summary?.length ?? 0) > SHORT_SUMMARY || market != null || details.length > 0;
    return (
        <div className="text-sm">
            <AnalysisHead of={analysis} />
            {summary && (
                <p
                    className={`mt-1.5 leading-relaxed whitespace-pre-line text-neutral-200 ${
                        open ? '' : 'line-clamp-3'
                    }`}
                >
                    {/* 접었을 때는 문단 사이의 빈 줄이 세 줄을 차지하지 않게 잇는다. */}
                    {open ? summary : summary.replace(/\s*\n\s*/g, ' ')}
                </p>
            )}
            {open && market && (
                <p className="mt-2 text-xs text-neutral-400">
                    시장 {market.label}
                    {market.trend && ` ${MARKET_TREND[market.trend] ?? market.trend}`}
                    {market.relative.map((r) => (
                        <span key={r.sessions} className="block">
                            최근 {r.sessions}일: {symbol} {signed(r.symbolPct, 1)}%, 시장{' '}
                            {signed(r.benchmarkPct, 1)}%
                        </span>
                    ))}
                </p>
            )}
            {open && details.length > 0 && (
                <ul className="mt-2">
                    {details.map((d) => (
                        <li key={`${d.kind}-${d.name}`}>
                            <details>
                                <summary className="flex min-h-11 cursor-pointer items-center gap-2">
                                    <span className="shrink-0 text-xs text-neutral-400">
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
                                <p className="pb-2 leading-relaxed whitespace-pre-line text-neutral-300">
                                    {d.summary}
                                </p>
                            </details>
                        </li>
                    ))}
                </ul>
            )}
            {hasMore && (
                <button
                    type="button"
                    aria-expanded={open}
                    onClick={() => setOpen(!open)}
                    className="min-h-11 text-xs text-blue-400"
                >
                    {open ? '접기' : `더 보기${inside && ` (${inside})`}`}
                </button>
            )}
        </div>
    );
}

const DETAIL_KIND = { pattern: '패턴', candle: '캔들', strategy: '전략' } as const;

/** 최근 신호(크로스, 다이버전스, 과매수와 과매도 등). 아직 확정되지 않은 것은 조짐이다. */
function Signals({
    signals,
    timeframe,
}: {
    signals: NonNullable<ChartData['basic']>['signals'];
    timeframe: ChartTimeframe;
}) {
    const daily = timeframe === '1Day' || timeframe === '1Week';
    return (
        <Panel title="최근 신호">
            {signals.length === 0 ? (
                <p className="text-sm text-neutral-400">최근 신호가 없습니다.</p>
            ) : (
                <ul className="space-y-2 text-sm" aria-label="최근 신호">
                    {signals.map((s) => (
                        <li key={`${s.type}:${s.time}`} className="flex items-baseline gap-2">
                            <span
                                className={`w-16 shrink-0 font-semibold ${
                                    s.direction === 'bullish' ? 'text-green-400' : 'text-red-400'
                                }`}
                            >
                                {s.direction === 'bullish' ? '강세' : '약세'}
                                {s.phase === 'expected' && ' 조짐'}
                            </span>
                            <span className="min-w-0 flex-1">{s.label}</span>
                            <span className="shrink-0 text-xs text-neutral-400 tabular-nums">
                                {daily
                                    ? shortDate(s.time * 1000)
                                    : shortDateTime(new Date(s.time * 1000).toISOString())}
                            </span>
                        </li>
                    ))}
                </ul>
            )}
        </Panel>
    );
}

const ANALYSIS_POLL_MS = 3000;

/**
 * 즉석 AI 분석 — 서버가 siglens-core 분석(회원 등급)을 돌려 저장하고, 끝나면 차트를 다시 읽는다(작도와 요약이 얹힌다).
 * 분석은 수십 초가 걸려 시작만 하고 끝났는지 묻는다.
 */
export function AnalyzeButton({
    symbol,
    kind,
    timeframe,
    extended = false,
}: {
    symbol: string;
    kind: AnalysisKind;
    timeframe: ChartTimeframe;
    /** 정규장 밖의 봉과 가격까지 본다. */
    extended?: boolean;
}) {
    const queryClient = useQueryClient();
    const [waiting, setWaiting] = useState(false);
    const [message, setMessage] = useState<string | null>(null);
    // 방금 받은 분석이 있다는 답을 본 뒤의 누름은 재분석이다 — 모르고 눌러 LLM을 또 부르지는 않게 한 번 묻는다.
    const [fresh, setFresh] = useState(false);
    useEffect(() => {
        setWaiting(false);
        setMessage(null);
        setFresh(false);
    }, [symbol, kind, timeframe, extended]);

    // 분석은 차트(작도와 요약)와 뉴스(뉴스 요약, 한국어 제목)에 실려 온다.
    const reload = useCallback(() => {
        for (const key of ['chart', 'news', 'moves']) {
            void queryClient.invalidateQueries({ queryKey: [key, symbol] });
        }
    }, [queryClient, symbol]);
    const start = useMutation({
        mutationFn: () =>
            api.triggerAnalysis({ symbol, type: kind, timeframe, extended, force: fresh }),
        onMutate: () => setMessage(null),
        onSuccess: ({ status }) => {
            if (status === 'running') {
                // 앞선 실행의 마지막 상태(idle)가 캐시에 남아 있으면 새 실행을 곧바로 끝난 것으로 읽는다.
                queryClient.removeQueries({
                    queryKey: ['analysis-status', symbol, kind, timeframe, extended],
                });
                setFresh(false);
                return setWaiting(true);
            }
            setFresh(true);
            setMessage('30분 안에 받은 분석이 있습니다.');
            reload();
        },
        onError: (err) => setMessage(errorText(err)),
    });
    const status = useQuery({
        queryKey: ['analysis-status', symbol, kind, timeframe, extended] as const,
        queryFn: ({ queryKey: [, qSymbol, qKind, qTimeframe, qExtended], signal }) =>
            api.getAnalysisStatus(qSymbol, qKind, qTimeframe, qExtended, signal),
        refetchInterval: waiting && ANALYSIS_POLL_MS,
        staleTime: 0,
        gcTime: 0,
    });
    useEffect(() => {
        // 다른 탭을 보고 돌아왔는데 아직 돌고 있으면 이어서 기다린다.
        if (status.data?.status === 'running') return setWaiting(true);
        if (!waiting || !status.data) return;
        setWaiting(false);
        setMessage(status.data.error ? `분석하지 못했습니다: ${status.data.error}` : null);
    }, [waiting, status.data]);
    // 분석이 끝나면 결과를 다시 읽는다. 기다리다 화면을 떠나도 그렇다: 그사이 끝난 분석이 돌아왔을 때 바로 보인다.
    useEffect(() => (waiting ? reload : undefined), [waiting, reload]);

    const busy = waiting || start.isPending;
    return (
        <span className="flex min-w-0 flex-col items-end gap-1">
            <button
                type="button"
                disabled={busy}
                onClick={() => start.mutate()}
                className="bg-fill-strong min-h-11 rounded px-3 text-xs text-neutral-100 disabled:opacity-50"
            >
                {busy ? '분석 중…' : fresh ? '새로 받기' : '분석 받기'}
            </button>
            {message && (
                <span role="status" className="text-2xs text-right text-yellow-500">
                    {message}
                </span>
            )}
        </span>
    );
}

const num = (n: number | null) => (n == null ? '-' : n.toFixed(2));

function RuleReading({ rule }: { rule: ChartData['rule'] }) {
    return (
        <Panel title="봇의 매수 조건">
            {!rule ? (
                <p className="text-sm text-neutral-400">
                    일봉이 200개보다 적어 아직 볼 수 없습니다.
                </p>
            ) : rule.byIndex ? (
                <p className="text-sm text-neutral-200">
                    지수 규칙으로 매매합니다. 5거래일째에 팔고 손절은 없습니다.
                </p>
            ) : (
                <ul className="space-y-1.5 text-sm">
                    <li>
                        <Mark ok={rule.aboveTrend} /> 가격이 200일선({num(rule.sma200)})보다{' '}
                        {rule.aboveTrend ? '높음' : '낮음'}
                    </li>
                    <li>
                        <Mark ok={rule.rsi2 != null && rule.rsi2 < rule.rsiEntry} /> RSI(2){' '}
                        {num(rule.rsi2)}{' '}
                        <span className="text-neutral-400">({rule.rsiEntry}보다 낮아야 함)</span>
                    </li>
                    {rule.watched === false ? (
                        <li className="text-neutral-200">봇의 감시 종목이 아닙니다.</li>
                    ) : (
                        rule.entrySignal && (
                            <li className="text-green-400">
                                종목 조건에 맞습니다. 시장 추세와 예산은 따로 봅니다.
                            </li>
                        )
                    )}
                </ul>
            )}
        </Panel>
    );
}

function Mark({ ok }: { ok: boolean }) {
    return (
        <span className={ok ? 'text-green-400' : 'text-neutral-400'} aria-hidden="true">
            {ok ? '✓' : '✗'}
        </span>
    );
}
