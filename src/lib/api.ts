const BASE = '/api';

/** Error carrying the HTTP status so callers can branch on 401/429 without parsing text. */
export class ApiError extends Error {
    constructor(
        readonly status: number,
        readonly body: string,
    ) {
        super(`API ${status}: ${body}`);
        this.name = 'ApiError';
    }

    /** 서버가 오류에 실어 보낸 지금의 주문("이미 체결된 주문입니다" 같은 답). */
    get order(): ManualOrder | null {
        try {
            const { order } = JSON.parse(this.body) as { order?: ManualOrder | null };
            return typeof order?.id === 'number' ? order : null;
        } catch {
            return null;
        }
    }

    /** Server-supplied `{ error }` message when present, else the raw body. */
    get displayMessage(): string {
        try {
            const parsed: unknown = JSON.parse(this.body);
            const message = (parsed as { error?: unknown } | null)?.error;
            if (typeof message === 'string' && message) return message;
        } catch {
            // Non-JSON body (e.g. plain "Forbidden") — fall through.
        }
        return this.body || this.message;
    }
}

async function fetchJson<T>(path: string, options?: RequestInit): Promise<T> {
    const res = await fetch(`${BASE}${path}`, {
        ...options,
        headers: { 'Content-Type': 'application/json', ...options?.headers },
    });
    if (!res.ok) {
        throw new ApiError(res.status, await res.text());
    }
    return res.json() as Promise<T>;
}

const syncQuery = (broker?: string) => (broker ? `?broker=${encodeURIComponent(broker)}` : '');

export interface SessionUser {
    id: string;
    email: string;
    name: string | null;
}

/**
 * 마지막 execute 런이 계좌 총자산에서 도출한 사이징(설정이 아니다 —
 * docs/specs/2026-10-05-equity-scaled-sizing-design.md). 총자산을 몰랐던 런은 금액이 null.
 */
export interface SizingSnapshot {
    equity: number | null;
    slots: number;
    /** `prices` = 그 런의 시세로 계산, `carried` = 이전 판단의 칸 수, `default` = 기록 없음(8칸). */
    slotsSource: 'prices' | 'carried' | 'default';
    coverage: number | null;
    priceCount: number;
    slotBudget: number | null;
    maxPositionSize: number | null;
    maxTotalExposure: number | null;
    dailyLossLimit: number | null;
    at: string;
}

export interface IndexDipStats {
    closed: number;
    winRate: number | null;
    avgReturn: number | null;
}

/** 지수 저가 마감 트랙의 가상 장부 — 실제 주문·보유가 아니다. */
export interface IndexDipSnapshot {
    open: { symbol: string; entryDate: string; entryPrice: number }[];
    '1x': IndexDipStats;
    '3x': IndexDipStats;
}

/** 증권 계좌 이름(`BROKER` env) → 화면 표기. 모르는 이름은 그대로 보여 준다. */
const BROKER_LABELS: Record<string, string> = { toss: '토스', meritz: '메리츠', paper: '가상계좌' };
export const brokerLabel = (broker: string): string => BROKER_LABELS[broker] ?? broker;

/** 계좌 하나의 숫자 — 봇은 계좌마다 따로 돈다. */
export interface AccountStatus {
    broker: string;
    /** 조회 실패는 null(0이 아니다). */
    cashBalance: number | null;
    activePositions: number;
    todayTrades: number;
    sizing: SizingSnapshot | null;
    /** 봇이 든 주식의 원가. */
    invested?: number;
    /**
     * 봇 예산: `since`에 저장한 금액에 그 뒤의 손익 `realized`를 더한 지금 예산 `limit`. null이면 제한 없이 달러를 전부 쓴다.
     */
    botBudget?: { limit: number; realized: number; since: string } | null;
}

export interface StatusResponse {
    running: boolean;
    tradingMode: string;
    activePositions: number;
    todayTrades: number;
    cashBalance?: number;
    tradingEnabled?: boolean;
    maxTradesPerDay?: number;
    sizing?: SizingSnapshot | null;
    indexDip?: IndexDipSnapshot | null;
    accounts?: AccountStatus[];
}

export interface Position {
    id: number;
    symbol: string;
    side: string;
    quantity: number;
    avgPrice: string;
    currentPrice?: string;
    /** 재난 손절가 (진입가 − mr_stop_atr × ATR14). null이면 mr_stop_atr=0이거나 미계산. */
    stopPrice?: string | null;
    /** MA5 회복 청산가 = 직전 4거래일 종가 평균. 시세 조회 실패면 null. */
    targetPrice?: string | null;
    /** 봇이 파는 규칙: `mr`는 5일선 회복 · 최대 보유 기간 · 재난 손절, `index`는 정해진 거래일째(손절 없음). */
    exitRule?: 'mr' | 'index';
    /** 최대 보유 거래일(`index`면 파는 날). */
    maxHoldDays?: number;
    /** 산 날을 빼고 오늘이 며칠째 거래일인가. */
    holdDays?: number | null;
    /** 봇이 다음에 판단하는 때(마감 20분 전). */
    decidesAt?: string;
    /** 보유 기한이 차서 파는 때. */
    sellBy?: string;
    openedAt: string;
    status: string;
    /** 이 포지션이 있는 증권 계좌. */
    broker?: string;
}

export interface Trade {
    id: number;
    symbol: string;
    side: string;
    orderType: string;
    quantity: number;
    price: string;
    executedAt: string;
    reason: string | null;
    mode: string;
    /** 매도 체결의 실현 손익(USD). 매수·skipped 행은 null. */
    realizedPnl?: string | null;
    dismissedAt: string | null;
    broker?: string;
}

export interface PendingOrder {
    id: number;
    symbol: string;
    side: string;
    quantity: number;
    priceLimit: string | null;
    analysisSummary: string | null;
    signalScore: string | null;
    createdAt: string;
    expiresAt: string;
    status: string;
    broker?: string;
}

/** 현재가와 전일 대비. 가격을 못 읽으면 null(0이 아니다). */
export interface Quote {
    symbol: string;
    /** 회사 이름. 모르면 null. */
    name?: string | null;
    price: number | null;
    previousClose: number | null;
    change: number | null;
    changePct: number | null;
    /** 오늘 정규장의 시가. 확실하지 않으면(개장 전, 개장 직후) null. */
    open: number | null;
    dayHigh: number | null;
    dayLow: number | null;
    /** 그날 정규장의 누적 거래량. */
    volume?: number | null;
    /** 장이 열렸는데 오늘의 체결을 아직 받지 못했다. `price`는 어제 종가다. */
    waiting?: boolean;
    /** 미국 정규장이 열려 있는가. 시장가는 이때만 낼 수 있다. */
    marketOpen: boolean;
    /** 지금 열려 있는 장. */
    session?: 'day' | 'pre' | 'regular' | 'after' | 'closed';
    /** 다음 정규장의 개장. */
    opensAt?: string;
    /** 다음 정규장 마감. 장중이면 오늘 마감이다. */
    closesAt?: string;
    /** 지금 30일로 거는 예약이 끝나는 때. */
    monthUntil?: string;
    /** 정규장 밖에서 지금 거래되는 가격. 등락은 정규장 종가 대비다. 아직 체결이 없으면 null. */
    extended?: {
        price: number;
        change: number | null;
        changePct: number | null;
        /** 그 장의 누적 거래량. 모르면 null. */
        volume: number | null;
        /** 체결 시각(ms). 주는 곳이 말하지 않으면 null. */
        at?: number | null;
        /** 가격을 준 곳: 증권사 이름이나 `fmp`. */
        source: string;
    } | null;
    /** 정규장 밖인데 시세를 받지 못했다(체결이 없는 것과 다르다). */
    extendedFailed?: boolean;
}

/** 호가. 지금 가격에 가까운 것부터 10단계. */
export interface Orderbook {
    symbol: string;
    /** 호가를 준 계좌. null이면 호가를 줄 수 있는 계좌가 없다. */
    source: string | null;
    asks: Array<{ price: number; quantity: number }>;
    bids: Array<{ price: number; quantity: number }>;
}

export interface ChartBar {
    /** 그 거래일의 UTC 자정(초). */
    time: number;
    open: number;
    high: number;
    low: number;
    close: number;
    volume: number;
}

/** 차트 작도 — 캔들 패턴 표식(siglens-core)과 저장된 AI 기술적 분석의 선·가격선. */
export interface ChartDrawings {
    markers: Array<{
        time: number;
        label: string;
        position: 'above' | 'below';
        tone: 'bullish' | 'bearish' | 'neutral';
        /** 따로 켜고 끄는 묶음의 이름(패턴 이름, 피보나치, 캔들 패턴, 지지 / 저항 등). */
        layer?: string;
    }>;
    /** 차트 패턴·추세선·피보나치 등의 선분. 같은 작도의 선은 `group`이 같다. */
    lines: Array<{
        from: { time: number; value: number };
        to: { time: number; value: number };
        dashed: boolean;
        group: number;
        layer?: string;
    }>;
    levels: Array<{
        price: number;
        label: string;
        kind: 'support' | 'resistance' | 'entry' | 'stop' | 'target' | 'pattern';
        layer?: string;
    }>;
    /** 차트에 그려진 작도의 이름(헤드앤숄더, 엘리어트 파동, 피보나치 등). */
    patterns: string[];
    /** 선·가격선이 나온 AI 분석의 시각. 저장된 분석이 없으면 null. */
    analyzedAt: string | null;
}

/** 차트 시간축(siglens-core가 지원하는 것 전부). */
export const CHART_TIMEFRAMES = [
    ['5Min', '5분'],
    ['15Min', '15분'],
    ['30Min', '30분'],
    ['1Hour', '1시간'],
    ['4Hour', '4시간'],
    ['1Day', '일'],
    ['1Week', '주'],
] as const;
export type ChartTimeframe = (typeof CHART_TIMEFRAMES)[number][0];

/** 같은 상태가 이어진 구간. `atLeast`면 실제로는 더 길 수 있다(받아 온 봉이 거기서 시작한다). */
export interface FlowRun {
    state: string;
    bars: number;
    atLeast?: boolean;
}

/** 차트 + siglens-core 지표 + 봇 규칙의 판독 + 저장된 AI 분석 + 작도. */
export interface ChartData {
    symbol: string;
    timeframe: ChartTimeframe;
    /** 이 시간축의 AI 분석을 "정규장만"의 반대쪽으로 받아 둔 것이 있다. */
    otherAnalysis?: boolean;
    /** 시간외까지 보고 읽었는가. 요청했는데 false면 시간외를 읽지 못한 것이다. */
    extended?: boolean;
    bars: ChartBar[];
    /** 봉과 같은 길이. 기간이 모자란 앞쪽은 null. */
    ma: Record<string, (number | null)[]>;
    /** 차트 아래 창에 그리는 지표. 봉과 같은 길이다. */
    oscillators: Record<'rsi' | 'macd' | 'signal' | 'histogram', (number | null)[]>;
    indicators: {
        rsi14: number | null;
        macdHistogram: number | null;
        bollingerUpper: number | null;
        bollingerLower: number | null;
    };
    /** 지표마다 상태가 이어진 구간, 오래된 것부터(마지막이 지금). 판정은 siglens-core의 것이다. 값이 없으면 빈 배열. */
    flows: Record<'trend' | 'maStack' | 'macd' | 'rsi' | 'bollinger' | 'cmf' | 'mfi', FlowRun[]> & {
        /** 기간마다 종가가 이동평균 위인가 아래인가. */
        ma: Record<string, FlowRun[]>;
    };
    /** 봉이 200개 미만이면 null. */
    rule: {
        rsi2: number | null;
        rsiEntry: number;
        sma5: number | null;
        sma200: number | null;
        aboveTrend: boolean;
        entrySignal: boolean;
        /** 봇의 감시 종목인가. 아니면 조건이 맞아도 봇은 사지 않는다. 못 읽었으면 null. */
        watched?: boolean | null;
        /** 지수 ETF 규칙이 사고파는 종목. 위의 RSI(2) 조건이 쓰이지 않는다. */
        byIndex?: boolean;
    } | null;
    /** AI 없이 봉만으로 읽은 기본 분석(siglens-core). 계산에 실패하면 null. */
    basic: {
        trend: 'uptrend' | 'downtrend' | 'sideways';
        /** 5, 20, 60, 120일선의 마지막 값. */
        ma: Record<string, number | null>;
        /** 5 > 20 > 60 > 120이면 정배열(bullish). */
        maStack: 'bullish' | 'bearish' | 'mixed' | null;
        /** siglens-core의 추세 구조(중기 구간). */
        structure: {
            swingStructure: 'HH_HL' | 'LH_LL' | 'mixed';
            regime: 'trending' | 'ranging';
            adx: number | null;
        };
        /** `ratio`: 마지막으로 끝난 봉 ÷ 앞 20봉 평균. MFI(0 ~ 100), CMF(−1 ~ 1)는 siglens-core 지표. */
        volume: { ratio: number | null; mfi: number | null; cmf: number | null };
        signals: Array<{
            type: string;
            label: string;
            direction: 'bullish' | 'bearish';
            /** `expected`는 아직 확정되지 않은 조짐. */
            phase: 'confirmed' | 'expected';
            time: number;
        }>;
    } | null;
    /**
     * 분석이 낸 가격. 지지와 저항은 AI가 냈으면 그것, 아니면 기본 분석의 가까운 것 셋씩이고, 진입 · 손절 · 목표는 AI만
     * 낸다. `note`는 그 가격의 근거(매물대, 이동평균, AI가 적은 이유).
     */
    levels: Array<{
        price: number;
        kind: 'support' | 'resistance' | 'entry' | 'stop' | 'target';
        note?: string;
    }>;
    analysis: Array<{
        type: string;
        signal: string | null;
        /** 뉴스 분석이면 "지금 주가를 움직이는 것". */
        summary: string | null;
        analyzedAt: string | null;
        /** 뉴스 분석의 주요 소식과 예정된 일. */
        events: string[];
        upcoming: string[];
        /** 시장(S&P 500)의 추세와 시장 대비 등락(기술적 분석에만 있다). */
        market: {
            label: string;
            trend: string | null;
            relative: Array<{ sessions: number; symbolPct: number; benchmarkPct: number }>;
        } | null;
        /** AI가 찾은 패턴, 캔들, 전략의 해석(기술적 분석에만 있다). */
        details: Array<{
            kind: 'pattern' | 'candle' | 'strategy';
            name: string;
            trend: string | null;
            summary: string;
        }>;
    }>;
    drawings: ChartDrawings;
}

/** 즉석 AI 분석의 종류. */
export type AnalysisKind = 'technical' | 'news';

/** 종목 뉴스 머리기사 한 건(원문 언어 그대로). */
export interface NewsHeadline {
    id: string;
    title: string;
    source: string;
    url: string;
    publishedAt: string;
}

/** 시장 전체를 종목 자리에 놓는 이름. 서버와 같은 값이다. */
export const MARKET_SYMBOL = 'MARKET';

/** 크게 움직인 하루: 종목과 시장의 등락, 그날 나온 뉴스. */
export interface MoveDay {
    date: string;
    changePct: number;
    /** 시장(S&P 500)의 그날 등락. 시장 자체를 볼 때와 못 읽었을 때는 null. */
    marketPct: number | null;
    /** 시장도 평소보다 크게, 같은 방향으로 움직였다. */
    withMarket: boolean;
    /** null이면 못 읽은 것이다. */
    items: NewsHeadline[] | null;
    /** 시장도 함께 움직인 날의 시장 뉴스. null이면 못 읽은 것이다. */
    marketItems: NewsHeadline[] | null;
}

/** 증권 계좌가 실제로 들고 있는 주식 한 종목 — 봇 몫과 수동 몫으로 갈린다. */
export interface AccountHolding {
    symbol: string;
    quantity: number;
    avgPrice: number;
    currentPrice: number;
    botQuantity: number;
    /** 봇 몫 가운데 아직 포지션에 오르지 않은 것: 결과를 확인하는 중인 봇 매수. */
    botUnbooked?: number;
    /** 수동으로 팔 수 있는 수량(봇 몫 제외). */
    manualQuantity: number;
    /** 내 몫의 평단. 봇과 섞여 셀 수 없으면 null이다. */
    manualAvgPrice?: number | null;
}

export interface Account {
    broker: string;
    cash: number | null;
    holdings: AccountHolding[] | null;
    error: string | null;
}

/** 예약 주문 — 조건이 맞으면 서버가 시장가로 낸다. */
export type OrderCondition = 'price_gte' | 'price_lte' | 'at_open' | 'at_close';
/** % 예약의 기준. 날마다 그날의 시가, 전일 종가로 다시 계산한다. */
export type TriggerBasis = 'open' | 'prev_close';
export interface ConditionalOrder {
    id: number;
    broker: string;
    symbol: string;
    side: 'buy' | 'sell';
    /** 남은 수량. 걸려 있으면 증권사 앱에 보이는 수와 같다. */
    quantity: number;
    /** 이 예약이 지금까지 체결한 수량. */
    filledQuantity?: number;
    /** 지금 나가 있는 주문이 시장가인가. */
    atMarket?: boolean;
    condition: OrderCondition;
    triggerPrice: string | null;
    triggerBasis: TriggerBasis | null;
    /** 기준보다 몇 %. 오르면 +, 내리면 -. */
    triggerPct: string | null;
    /** active | triggered | failed | canceled | expired */
    status: string;
    /**
     * 살아 있는 예약이 지금 어디에 있는가. `placed` 증권사에 지정가로 걸려 있다, `checking` 냈는데 걸렸는지 모른다, `scheduled` 때가 되면
     * 증권사로 나간다, `watching` 서버가 지켜보다 시장가로 낸다(증권사에는 없다). 끝난 예약이면 null.
     */
    state?: 'placed' | 'checking' | 'scheduled' | 'watching' | null;
    /** `scheduled`가 나가는 때, `watching`이 시작하는 때. 이미 지났으면 null. */
    startsAt?: string | null;
    expiresAt: string;
    firedPrice: string | null;
    manualOrderId: number | null;
    note: string | null;
    /** 손절과 익절을 같이 건 묶음 번호. 따로 건 것은 null. */
    groupId: string | null;
    createdAt: string;
    resolvedAt: string | null;
}

/** 매매 화면에서 직접 낸 주문 — 봇의 거래 내역과 별개다. */
/** 증권사 앱의 주문 방식(서버의 `OpenOrderType`과 같다). */
export type OutsideOrderType =
    | 'limit'
    | 'market'
    | 'LOO'
    | 'LOC'
    | 'MOO'
    | 'MOC'
    | 'VWAP'
    | 'TWAP'
    | 'other';
/** 증권사에 걸려 있는데 이 앱이 내지 않은 주문. 증권사 앱에서 낸 것이다. */
export interface OutsideOrder {
    broker: string;
    orderId: string;
    symbol: string;
    side: 'buy' | 'sell';
    type: OutsideOrderType;
    quantity: number;
    filledQuantity: number;
    /** 가격을 정하지 않은 주문이면 null. */
    limitPrice: number | null;
    orderedAt: string | null;
}
/** 증권사 앱에서 맡겨 둔 예약주문. 정한 날에 증권사가 주문으로 낸다. 여기서는 보기만 한다. */
export interface BrokerReservation {
    broker: string;
    id: string;
    symbol: string;
    side: 'buy' | 'sell';
    type: OutsideOrderType;
    quantity: number;
    filledQuantity: number;
    limitPrice: number | null;
    /** 주문이 나가는 첫날과 마지막 날(`YYYY-MM-DD`). */
    from: string;
    to: string;
    at: 'open' | 'open+30' | 'close-10' | 'close-30' | null;
    /** 다음에 나가는 때. 모르면 null. */
    startsAt: string | null;
}
export interface OutsideOrders {
    orders: OutsideOrder[];
    reserved: BrokerReservation[];
    /** 읽지 못한 계좌. 없는 것과 다르다. */
    failed: string[];
}

export interface ManualOrder {
    id: number;
    broker: string;
    symbol: string;
    side: 'buy' | 'sell';
    quantity: number;
    /** 지정가. 시장가 주문이면 null. */
    limitPrice: string | null;
    /**
     * submitted | pending | partial | filled | rejected | canceled | replaced | expired | error |
     * outside(증권사 앱에서 판 것. `quantity`가 판 수량이다)
     */
    status: string;
    filledQuantity: number;
    filledPrice: string | null;
    rejectReason: string | null;
    /** 이 주문을 낸 예약. 직접 낸 주문이면 null. */
    conditionId?: number | null;
    /** 접수된 가격 정정이 아직 확정되지 않았다. 거절되면 앞 주문이 원래 가격으로 돌아온다. */
    amending?: boolean;
    /** 가격 정정으로 이어진 앞 주문까지 모두 체결한 수량. 수량을 고칠 때 그대로 돌려보낸다. */
    chainFilled?: number;
    createdAt: string;
    /** 끝난 시각. null이면 아직 살아 있다. */
    resolvedAt: string | null;
}

export interface TickerSearchResult {
    symbol: string;
    name: string;
    exchange: string;
}

export interface CronRun {
    id: number;
    runId: string;
    cronType: string;
    status: string;
    outcome: string | null;
    startedAt: string;
    finishedAt: string | null;
    durationMs: number | null;
    summary: unknown;
    error: string | null;
    createdAt: string;
}

export interface CronDecision {
    id: number;
    runId: string;
    cronType: string;
    symbol: string | null;
    action: string;
    executed: boolean;
    score: string | null;
    reason: string | null;
    detail: unknown;
    createdAt: string;
}

export type HoldingsSyncItem =
    | {
          action: 'update';
          symbol: string;
          positionId: number;
          db: { quantity: number; avgPrice: number };
          broker: { quantity: number; avgPrice: number };
          brokerQuantity: number;
          quantityMismatch: boolean;
      }
    | {
          action: 'close';
          symbol: string;
          positionId: number;
          db: { quantity: number; avgPrice: number };
          brokerQuantity: number;
      };

export interface HoldingsSyncPreview {
    mode: string;
    blockedBy: 'dry_run' | 'orders_in_flight' | null;
    blockingSymbols: string[];
    items: HoldingsSyncItem[];
    hash: string | null;
}

export const api = {
    /** Resolve the current session. Returns null (rather than throwing) when logged out. */
    getMe: async (signal?: AbortSignal): Promise<SessionUser | null> => {
        try {
            const { user } = await fetchJson<{ user: SessionUser }>('/auth/me', { signal });
            return user;
        } catch (err) {
            if (err instanceof ApiError && err.status === 401) return null;
            throw err;
        }
    },
    login: (email: string, password: string) =>
        fetchJson<{ user: SessionUser }>('/auth/login', {
            method: 'POST',
            body: JSON.stringify({ email, password }),
        }),
    logout: () => fetchJson<{ success: boolean }>('/auth/logout', { method: 'POST' }),
    getStatus: (signal?: AbortSignal) => fetchJson<StatusResponse>('/status', { signal }),
    getPositions: (signal?: AbortSignal) => fetchJson<Position[]>('/positions', { signal }),
    getTrades: (signal?: AbortSignal) => fetchJson<Trade[]>('/trades', { signal }),
    getAnalysis: (symbol?: string, signal?: AbortSignal) =>
        fetchJson<unknown[]>(
            symbol ? `/analysis?symbol=${encodeURIComponent(symbol)}` : '/analysis',
            { signal },
        ),
    getConfig: (signal?: AbortSignal) => fetchJson<unknown>('/config', { signal }),
    updateConfig: (body: unknown) =>
        fetchJson('/config', { method: 'POST', body: JSON.stringify(body) }),
    getPending: (signal?: AbortSignal) => fetchJson<PendingOrder[]>('/pending', { signal }),
    /** `accepted`면 주문은 나갔고 체결은 아직 모른다. `message`가 그 설명이다. */
    approveOrder: (id: number) =>
        fetchJson<{ accepted?: boolean; message?: string }>(`/approve/${id}`, {
            method: 'POST',
            body: JSON.stringify({ action: 'approve' }),
        }),
    rejectOrder: (id: number) =>
        fetchJson(`/approve/${id}`, { method: 'POST', body: JSON.stringify({ action: 'reject' }) }),
    closePosition: (id: number, price?: number) =>
        fetchJson<{ accepted?: boolean; message?: string }>(`/positions/${id}/close`, {
            method: 'POST',
            body: JSON.stringify(price ? { price } : {}),
        }),
    /** `broker`를 생략하면 서버가 첫 번째 계좌를 쓴다. */
    previewHoldingsSync: (broker?: string) =>
        fetchJson<HoldingsSyncPreview>(`/positions/sync${syncQuery(broker)}`),
    applyHoldingsSync: (hash: string, broker?: string) =>
        fetchJson<{ applied: number; items: HoldingsSyncItem[] }>(
            `/positions/sync${syncQuery(broker)}`,
            {
                method: 'POST',
                body: JSON.stringify({ hash }),
            },
        ),
    /** `broker`는 시간외 시세를 먼저 물을 계좌다. */
    getQuote: (symbol: string, broker?: string, signal?: AbortSignal) =>
        fetchJson<Quote>(
            `/quote?symbol=${encodeURIComponent(symbol)}${broker ? `&broker=${encodeURIComponent(broker)}` : ''}`,
            { signal },
        ),
    /** `extended`면 정규장 밖의 봉과 가격까지 보고 읽는다. */
    getChart: (symbol: string, timeframe: ChartTimeframe, extended = false, signal?: AbortSignal) =>
        fetchJson<ChartData>(
            `/chart?symbol=${encodeURIComponent(symbol)}&timeframe=${timeframe}${extended ? '&extended=1' : ''}`,
            { signal },
        ),
    getNews: (symbol: string, signal?: AbortSignal) =>
        fetchJson<{
            symbol: string;
            /** 머리기사. null이면 못 읽은 것이다. */
            items: NewsHeadline[] | null;
            /** 저장된 AI 뉴스 요약(최신 한 건까지). null이면 못 읽은 것이다. */
            analyses: ChartData['analysis'] | null;
        }>(`/news?symbol=${encodeURIComponent(symbol)}`, { signal }),
    getMoves: (symbol: string, signal?: AbortSignal) =>
        /** `complete`가 false면 일부를 못 읽은 답이다. */
        fetchJson<{ symbol: string; complete: boolean; days: MoveDay[] }>(
            `/moves?symbol=${encodeURIComponent(symbol)}`,
            { signal },
        ),
    getAccounts: (signal?: AbortSignal) => fetchJson<Account[]>('/accounts', { signal }),
    getOrderbook: (symbol: string, broker: string, signal?: AbortSignal) =>
        fetchJson<Orderbook>(
            `/orderbook?symbol=${encodeURIComponent(symbol)}&broker=${encodeURIComponent(broker)}`,
            { signal },
        ),
    getManualOrders: (limit: number, signal?: AbortSignal) =>
        fetchJson<ManualOrder[]>(`/orders?limit=${limit}`, { signal }),
    placeOrder: (order: {
        broker: string;
        symbol: string;
        side: 'buy' | 'sell';
        quantity: number;
        /** 없으면 시장가. */
        limitPrice?: number;
        /** 이 주문의 번호(UUID). 답을 받지 못해 같은 번호로 다시 보내면 서버가 또 내지 않고 앞의 주문을 돌려준다. 앞의 것이 예약이었어도 그렇다. */
        requestId?: string;
    }) =>
        /** `duplicate`면 이번에 낸 것이 아니라 같은 번호로 앞에서 나간 주문이다. */
        fetchJson<{ order: ManualOrder; duplicate?: boolean }>('/orders', {
            method: 'POST',
            body: JSON.stringify(order),
        }),
    cancelOrder: (id: number) =>
        fetchJson<{ order: ManualOrder }>('/orders', {
            method: 'POST',
            body: JSON.stringify({ action: 'cancel', id }),
        }),
    /**
     * 정정. `quantity`는 남은 수량을 몇 주로 바꿀지다. 수량을 바꾸지 않았으면 `filled`와 함께 뺀다 —
     * 고치는 사이 체결됐을 수 있어, 서버가 지금 남은 수량으로 가격만 바꾼다.
     */
    amendOrder: (
        id: number,
        changes: {
            limitPrice: number;
            /** 남은 수량을 몇 주로 바꿀지. */
            quantity?: number;
            /** 그 수량을 정할 때 화면이 알던 체결 수량(`chainFilled`). 그 뒤로 더 체결된 만큼은 서버가 뺀다. */
            filled?: number;
        },
    ) =>
        // `pending`이면 증권사가 접수만 했다. 아직 거절될 수 있다.
        fetchJson<{ order: ManualOrder; pending?: boolean }>('/orders', {
            method: 'POST',
            body: JSON.stringify({ action: 'amend', id, ...changes }),
        }),
    getOutsideOrders: (signal?: AbortSignal) =>
        fetchJson<OutsideOrders>('/open-orders', { signal }),
    /** `quantity`는 실제로 거둔 수량, `pending`이면 증권사가 요청만 받았다. */
    cancelOutsideOrder: ({ broker, orderId }: Pick<OutsideOrder, 'broker' | 'orderId'>) =>
        fetchJson<{ quantity: number; pending: boolean }>('/open-orders', {
            method: 'POST',
            body: JSON.stringify({ action: 'cancel', broker, orderId }),
        }),
    amendOutsideOrder: (
        { broker, orderId }: Pick<OutsideOrder, 'broker' | 'orderId'>,
        limitPrice: number,
    ) =>
        fetchJson<{ ok: true; pending?: boolean }>('/open-orders', {
            method: 'POST',
            body: JSON.stringify({ action: 'amend', broker, orderId, limitPrice }),
        }),
    getConditions: (signal?: AbortSignal) =>
        fetchJson<ConditionalOrder[]>('/conditions', { signal }),
    createCondition: (order: {
        broker: string;
        symbol: string;
        side: 'buy' | 'sell';
        quantity: number;
        condition: OrderCondition;
        triggerPrice?: number;
        triggerBasis?: TriggerBasis;
        triggerPct?: number;
        /** 1 = 이번 장, 30 = 30일. */
        validDays?: number;
        /** 손절과 익절을 묶는 번호. 하나가 체결되면 서버가 나머지를 그만큼 줄인다. */
        groupId?: string;
        /** 시각 예약이면 화면이 적은 그 장의 개장이나 마감. 그사이 장이 열리거나 닫혔으면 서버가 걸지 않는다. */
        expects?: string;
        /**
         * 지금 나가는 지정가를 30일로 낸다. 서버가 직접 내는 주문으로 다룬다: 직접 건 다른 주문을 거두지 않고, 팔 주식이 없거나 증권사가
         * 받지 않으면 예약으로 남기지 않고 거절한다.
         */
        direct?: boolean;
        /** 이 예약의 번호(UUID). 같은 번호로 다시 보내면 하나 더 걸지 않고 앞에서 건 것을 돌려준다. */
        requestId?: string;
    }) =>
        fetchJson<{ order: ConditionalOrder; duplicate?: boolean }>('/conditions', {
            method: 'POST',
            body: JSON.stringify(order),
        }),
    /** `pending`이면 증권사에 걸린 주문의 취소가 아직 확정되지 않았다. 답의 `quantity`는 취소된 수량이다. */
    /** `pending`이면 증권사에 걸어 둔 그 예약의 주문(`placedId`)이 아직 끝나지 않았다. */
    cancelCondition: (id: number) =>
        fetchJson<{ order: ConditionalOrder; pending?: boolean; placedId?: number | null }>(
            '/conditions',
            {
                method: 'POST',
                body: JSON.stringify({ action: 'cancel', id }),
            },
        ),
    amendCondition: (
        id: number,
        changes: {
            /** 남은 수량을 몇 주로 바꿀지. */
            quantity?: number;
            /** 그 수량을 정할 때 화면이 알던 체결 수량(`filledQuantity`). 그 뒤로 더 체결된 만큼은 서버가 뺀다. */
            filled?: number;
            triggerPrice?: number;
            triggerPct?: number;
            /** 지금부터 다시 센 유효 기간. 빼면 그대로다. */
            validDays?: number;
            /** 짝이 될 예약의 묶음 번호. 빼면 그대로다. */
            groupId?: string;
        },
    ) =>
        fetchJson<{ order: ConditionalOrder }>('/conditions', {
            method: 'POST',
            body: JSON.stringify({ action: 'amend', id, ...changes }),
        }),
    /** `force`면 방금 받은 분석이 있어도 다시 돌린다. */
    triggerAnalysis: (request: {
        symbol: string;
        type: AnalysisKind;
        timeframe: ChartTimeframe;
        /** 정규장 밖의 봉과 가격까지 본다. */
        extended?: boolean;
        force?: boolean;
    }) =>
        fetchJson<{ status: 'running' | 'fresh' }>('/analysis/trigger', {
            method: 'POST',
            body: JSON.stringify(request),
        }),
    getAnalysisStatus: (
        symbol: string,
        type: AnalysisKind,
        timeframe: ChartTimeframe,
        extended = false,
        signal?: AbortSignal,
    ) =>
        fetchJson<{ status: 'running' | 'idle'; error: string | null }>(
            `/analysis/trigger?symbol=${encodeURIComponent(symbol)}&type=${type}&timeframe=${timeframe}${extended ? '&extended=1' : ''}`,
            { signal },
        ),
    dismissAlert: (id: number) =>
        fetchJson<{ success: boolean }>('/trades', {
            method: 'POST',
            body: JSON.stringify({ action: 'dismiss', id }),
        }),
    searchTickers: (query: string, signal?: AbortSignal) =>
        fetchJson<TickerSearchResult[]>(`/search?q=${encodeURIComponent(query)}`, { signal }),
    getCronRuns: (
        filters: { type?: string; status?: string; from?: string; to?: string } = {},
        signal?: AbortSignal,
    ) => {
        const qs = new URLSearchParams();
        if (filters.type) qs.set('type', filters.type);
        if (filters.status) qs.set('status', filters.status);
        if (filters.from) qs.set('from', filters.from);
        if (filters.to) qs.set('to', filters.to);
        const query = qs.toString();
        return fetchJson<{ runs: CronRun[] }>(`/cron-runs${query ? `?${query}` : ''}`, { signal });
    },
    getCronDecisions: (runId: string, signal?: AbortSignal) =>
        fetchJson<{ decisions: CronDecision[] }>(`/cron-runs?runId=${encodeURIComponent(runId)}`, {
            signal,
        }),
};
