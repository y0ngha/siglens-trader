import { http, HttpResponse, passthrough } from 'msw';

// --- In-memory state ---

let nextId = 100;
function genId() {
    return nextId++;
}

// api/config.ts MAX_WATCHLIST_SIZE 미러 — 40종목 확장(반도체·소프트웨어, 2026-10-01)에 맞춰 50으로 올렸다.
const MAX_WATCHLIST_SIZE = 50;

// api/config.ts NUMERIC_BOUNDS 미러 — 전략 파라미터의 키별 범위(스펙 §6). 손절 배수 0은
// "손절 없음"이라 허용한다. 실제 API와 같은 에러 메시지 형식을 반환해야 Settings의 실패
// 문구 테스트가 실제 백엔드와 어긋나지 않는다(C8).
const NUMERIC_BOUNDS: Record<string, { min: number; max: number; integer?: boolean }> = {
    mr_rsi_entry: { min: 1, max: 50 },
    mr_max_hold_days: { min: 1, max: 60, integer: true },
    mr_stop_atr: { min: 0, max: 20 },
    mr_soft_regime_max_positions: { min: 1, max: 8, integer: true },
    dry_run_cost_bps: { min: 0, max: 100 },
};

interface ConfigEntry {
    key: string;
    // mr_regime_filter처럼 boolean 값을 갖는 키가 있어 unknown이다 (API도 JSON을 그대로 저장한다).
    value: unknown;
    updatedAt: string;
}

const configEntries: ConfigEntry[] = [
    { key: 'trading_mode', value: 'dry_run', updatedAt: new Date().toISOString() },
    { key: 'trading_enabled', value: true, updatedAt: new Date().toISOString() },
    { key: 'max_trades_per_day', value: 20, updatedAt: new Date().toISOString() },
    { key: 'execute_interval_min', value: 10, updatedAt: new Date().toISOString() },
    { key: 'dry_run_cash_usd', value: 25000, updatedAt: new Date().toISOString() },
    { key: 'mr_rsi_entry', value: 10, updatedAt: new Date().toISOString() },
    { key: 'mr_max_hold_days', value: 10, updatedAt: new Date().toISOString() },
    { key: 'mr_stop_atr', value: 10, updatedAt: new Date().toISOString() },
    { key: 'mr_regime_filter', value: true, updatedAt: new Date().toISOString() },
    { key: 'mr_soft_regime_enabled', value: false, updatedAt: new Date().toISOString() },
    { key: 'mr_soft_regime_max_positions', value: 4, updatedAt: new Date().toISOString() },
    { key: 'dry_run_cost_bps', value: 10, updatedAt: new Date().toISOString() },
    { key: 'mr_enabled', value: true, updatedAt: new Date().toISOString() },
    { key: 'idx_track_enabled', value: true, updatedAt: new Date().toISOString() },
];

let watchlist = [
    {
        id: 1,
        symbol: 'AAPL',
        companyName: 'Apple Inc.',
        enabled: true,
        createdAt: new Date().toISOString(),
    },
    {
        id: 2,
        symbol: 'NVDA',
        companyName: 'NVIDIA Corporation',
        enabled: true,
        createdAt: new Date().toISOString(),
    },
    {
        id: 3,
        symbol: 'TSLA',
        companyName: 'Tesla Inc.',
        enabled: true,
        createdAt: new Date().toISOString(),
    },
    {
        id: 4,
        symbol: 'MSFT',
        companyName: 'Microsoft Corporation',
        enabled: false,
        createdAt: new Date().toISOString(),
    },
    {
        id: 5,
        symbol: 'GOOGL',
        companyName: 'Alphabet Inc.',
        enabled: true,
        createdAt: new Date().toISOString(),
    },
];

const analysisConfigs = [
    {
        id: 1,
        analysisType: 'technical',
        enabled: true,
        modelId: 'deepseek-v4.1-flash',
        useByok: true,
        updatedAt: new Date().toISOString(),
    },
    {
        id: 2,
        analysisType: 'news',
        enabled: true,
        modelId: 'deepseek-v4.1-flash',
        useByok: true,
        updatedAt: new Date().toISOString(),
    },
    {
        id: 3,
        analysisType: 'fundamental',
        enabled: true,
        modelId: 'deepseek-v4.1-flash',
        useByok: true,
        updatedAt: new Date().toISOString(),
    },
    {
        id: 4,
        analysisType: 'entry_review',
        enabled: true,
        modelId: 'deepseek-v4.1-flash',
        useByok: true,
        updatedAt: new Date().toISOString(),
    },
];

const notificationConfigs = [
    {
        id: 1,
        channel: 'email',
        enabled: true,
        target: 'dev.y0ngha@gmail.com',
        events: ['trade_executed', 'approval_required', 'error'],
    },
];

const positions = [
    {
        id: 1,
        symbol: 'AAPL',
        side: 'long',
        quantity: 5,
        avgPrice: '189.50',
        currentPrice: '195.20',
        targetPrice: '193.40',
        stopPrice: '180.00',
        openedAt: new Date(Date.now() - 3 * 86400000).toISOString(),
        status: 'open',
    },
    {
        id: 2,
        symbol: 'NVDA',
        side: 'long',
        quantity: 3,
        avgPrice: '875.20',
        currentPrice: '892.50',
        stopPrice: '830.00',
        openedAt: new Date(Date.now() - 5 * 86400000).toISOString(),
        status: 'open',
    },
    {
        id: 3,
        symbol: 'TSLA',
        side: 'long',
        quantity: 8,
        avgPrice: '248.60',
        currentPrice: '252.10',
        stopPrice: null,
        openedAt: new Date(Date.now() - 86400000).toISOString(),
        status: 'open',
    },
];

const trades: {
    id: number;
    symbol: string;
    side: string;
    orderType: string;
    quantity: number;
    price: string;
    executedAt: string;
    reason: string;
    mode: string;
    dismissedAt: string | null;
}[] = [
    {
        id: 1,
        symbol: 'AAPL',
        side: 'buy',
        orderType: 'market',
        quantity: 5,
        price: '189.50',
        executedAt: new Date(Date.now() - 3 * 86400000).toISOString(),
        reason: '신호 78/100: 매수 (기술:85, 뉴스:70, 옵션:75, 펀더멘털:65, 종합:72)',
        mode: 'dry_run',
        dismissedAt: null,
    },
    {
        id: 2,
        symbol: 'NVDA',
        side: 'buy',
        orderType: 'market',
        quantity: 3,
        price: '875.20',
        executedAt: new Date(Date.now() - 5 * 86400000).toISOString(),
        reason: '신호 82/100: 매수 (기술:90, 뉴스:80, 옵션:70, 펀더멘털:75, 종합:80)',
        mode: 'dry_run',
        dismissedAt: null,
    },
    {
        id: 3,
        symbol: 'TSLA',
        side: 'sell',
        orderType: 'market',
        quantity: 5,
        price: '255.30',
        executedAt: new Date(Date.now() - 6 * 3600000).toISOString(),
        reason: '신호 22/100: 매도 (기술:15, 뉴스:28, 옵션:20, 펀더멘털:30, 종합:18)',
        mode: 'dry_run',
        dismissedAt: null,
    },
    {
        id: 4,
        symbol: 'GOOGL',
        side: 'buy',
        orderType: 'market',
        quantity: 4,
        price: '176.30',
        executedAt: new Date(Date.now() - 7 * 86400000).toISOString(),
        reason: '신호 73/100: 매수 (기술:80, 뉴스:68, 옵션:65, 펀더멘털:70, 종합:72)',
        mode: 'dry_run',
        dismissedAt: null,
    },
    {
        id: 5,
        symbol: 'GOOGL',
        side: 'sell',
        orderType: 'market',
        quantity: 4,
        price: '181.90',
        executedAt: new Date(Date.now() - 4 * 86400000).toISOString(),
        reason: '신호 28/100: 매도 (기술:20, 뉴스:35, 옵션:30, 펀더멘털:40, 종합:25)',
        mode: 'dry_run',
        dismissedAt: null,
    },
    {
        id: 6,
        symbol: 'META',
        side: 'buy',
        orderType: 'market',
        quantity: 0,
        price: '520.00',
        executedAt: new Date(Date.now() - 2 * 3600000).toISOString(),
        reason: '잔고 부족: 신호 75/100 매수 신호 발생했으나 최대 노출 한도 초과로 미실행',
        mode: 'skipped',
        dismissedAt: null,
    },
];

const pendingOrders = [
    {
        id: 1,
        symbol: 'AAPL',
        side: 'buy',
        quantity: 3,
        priceLimit: '195.00',
        analysisSummary: '신호 74/100: 매수 (기술:82, 뉴스:70, 옵션:68, 펀더멘털:72, 종합:71)',
        signalScore: '74',
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 10 * 60000).toISOString(),
        status: 'pending',
    },
    {
        id: 2,
        symbol: 'NVDA',
        side: 'buy',
        quantity: 2,
        priceLimit: '890.00',
        analysisSummary: '신호 81/100: 매수 (기술:88, 뉴스:78, 옵션:75, 펀더멘털:80, 종합:79)',
        signalScore: '81',
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 15 * 60000).toISOString(),
        status: 'pending',
    },
    {
        id: 3,
        symbol: 'TSLA',
        side: 'sell',
        quantity: 4,
        priceLimit: '258.00',
        analysisSummary: '신호 28/100: 매도 (기술:22, 뉴스:35, 옵션:25, 펀더멘털:30, 종합:26)',
        signalScore: '28',
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 8 * 60000).toISOString(),
        status: 'pending',
    },
    {
        id: 4,
        symbol: 'MSFT',
        side: 'buy',
        quantity: 3,
        priceLimit: '425.50',
        analysisSummary: '신호 77/100: 매수 (기술:84, 뉴스:72, 옵션:70, 펀더멘털:78, 종합:75)',
        signalScore: '77',
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 11 * 60000).toISOString(),
        status: 'pending',
    },
    {
        id: 5,
        symbol: 'GOOGL',
        side: 'buy',
        quantity: 5,
        priceLimit: '178.50',
        analysisSummary: '신호 72/100: 매수 (기술:78, 뉴스:65, 옵션:70, 펀더멘털:68, 종합:70)',
        signalScore: '72',
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 12 * 60000).toISOString(),
        status: 'pending',
    },
    {
        id: 6,
        symbol: 'META',
        side: 'buy',
        quantity: 2,
        priceLimit: '520.00',
        analysisSummary: '신호 75/100: 매수 (기술:80, 뉴스:73, 옵션:68, 펀더멘털:76, 종합:74)',
        signalScore: '75',
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 14 * 60000).toISOString(),
        status: 'pending',
    },
    {
        id: 7,
        symbol: 'AMD',
        side: 'buy',
        quantity: 6,
        priceLimit: '165.30',
        analysisSummary: '신호 79/100: 매수 (기술:85, 뉴스:75, 옵션:72, 펀더멘털:80, 종합:77)',
        signalScore: '79',
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 9 * 60000).toISOString(),
        status: 'pending',
    },
    {
        id: 8,
        symbol: 'NFLX',
        side: 'sell',
        quantity: 2,
        priceLimit: '685.00',
        analysisSummary: '신호 32/100: 매도 (기술:28, 뉴스:38, 옵션:30, 펀더멘털:35, 종합:30)',
        signalScore: '32',
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 7 * 60000).toISOString(),
        status: 'pending',
    },
    {
        id: 9,
        symbol: 'AMZN',
        side: 'buy',
        quantity: 3,
        priceLimit: '188.20',
        analysisSummary: '신호 76/100: 매수 (기술:82, 뉴스:70, 옵션:74, 펀더멘털:75, 종합:74)',
        signalScore: '76',
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 13 * 60000).toISOString(),
        status: 'pending',
    },
    {
        id: 10,
        symbol: 'JPM',
        side: 'buy',
        quantity: 4,
        priceLimit: '205.80',
        analysisSummary: '신호 71/100: 매수 (기술:76, 뉴스:68, 옵션:66, 펀더멘털:72, 종합:70)',
        signalScore: '71',
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 10 * 60000).toISOString(),
        status: 'pending',
    },
    {
        id: 11,
        symbol: 'V',
        side: 'buy',
        quantity: 3,
        priceLimit: '282.40',
        analysisSummary: '신호 73/100: 매수 (기술:78, 뉴스:70, 옵션:68, 펀더멘털:74, 종합:72)',
        signalScore: '73',
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 11 * 60000).toISOString(),
        status: 'pending',
    },
    {
        id: 12,
        symbol: 'DIS',
        side: 'sell',
        quantity: 7,
        priceLimit: '112.50',
        analysisSummary: '신호 30/100: 매도 (기술:25, 뉴스:32, 옵션:28, 펀더멘털:35, 종합:28)',
        signalScore: '30',
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 6 * 60000).toISOString(),
        status: 'pending',
    },
    {
        id: 13,
        symbol: 'INTC',
        side: 'buy',
        quantity: 15,
        priceLimit: '32.80',
        analysisSummary: '신호 68/100: 매수 (기술:72, 뉴스:65, 옵션:62, 펀더멘털:70, 종합:66)',
        signalScore: '68',
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 12 * 60000).toISOString(),
        status: 'pending',
    },
    {
        id: 14,
        symbol: 'CRM',
        side: 'buy',
        quantity: 3,
        priceLimit: '295.60',
        analysisSummary: '신호 78/100: 매수 (기술:83, 뉴스:74, 옵션:72, 펀더멘털:80, 종합:76)',
        signalScore: '78',
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 14 * 60000).toISOString(),
        status: 'pending',
    },
    {
        id: 15,
        symbol: 'UBER',
        side: 'buy',
        quantity: 8,
        priceLimit: '78.40',
        analysisSummary: '신호 70/100: 매수 (기술:75, 뉴스:68, 옵션:65, 펀더멘털:70, 종합:68)',
        signalScore: '70',
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 9 * 60000).toISOString(),
        status: 'pending',
    },
    {
        id: 16,
        symbol: 'PLTR',
        side: 'sell',
        quantity: 10,
        priceLimit: '25.90',
        analysisSummary: '신호 26/100: 매도 (기술:20, 뉴스:30, 옵션:24, 펀더멘털:28, 종합:24)',
        signalScore: '26',
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 8 * 60000).toISOString(),
        status: 'pending',
    },
    {
        id: 17,
        symbol: 'COIN',
        side: 'buy',
        quantity: 4,
        priceLimit: '235.70',
        analysisSummary: '신호 82/100: 매수 (기술:88, 뉴스:78, 옵션:76, 펀더멘털:82, 종합:80)',
        signalScore: '82',
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 15 * 60000).toISOString(),
        status: 'pending',
    },
    {
        id: 18,
        symbol: 'SQ',
        side: 'buy',
        quantity: 5,
        priceLimit: '72.30',
        analysisSummary: '신호 69/100: 매수 (기술:74, 뉴스:65, 옵션:64, 펀더멘털:70, 종합:67)',
        signalScore: '69',
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 10 * 60000).toISOString(),
        status: 'pending',
    },
    {
        id: 19,
        symbol: 'SNAP',
        side: 'sell',
        quantity: 20,
        priceLimit: '14.80',
        analysisSummary: '신호 25/100: 매도 (기술:18, 뉴스:28, 옵션:22, 펀더멘털:30, 종합:22)',
        signalScore: '25',
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 7 * 60000).toISOString(),
        status: 'pending',
    },
    {
        id: 20,
        symbol: 'PYPL',
        side: 'buy',
        quantity: 5,
        priceLimit: '68.50',
        analysisSummary: '신호 85/100: 매수 (기술:90, 뉴스:82, 옵션:80, 펀더멘털:85, 종합:83)',
        signalScore: '85',
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 16 * 60000).toISOString(),
        status: 'pending',
    },
];

const analysisResults = [
    {
        id: 1,
        symbol: 'AAPL',
        analysisType: 'technical',
        result: JSON.stringify({ trend: 'bullish', riskLevel: 'medium' }),
        createdAt: new Date(Date.now() - 3600000).toISOString(),
    },
    {
        id: 2,
        symbol: 'AAPL',
        analysisType: 'news',
        result: JSON.stringify({ overallSentiment: 'bullish' }),
        createdAt: new Date(Date.now() - 5400000).toISOString(),
    },
    {
        id: 3,
        symbol: 'NVDA',
        analysisType: 'technical',
        result: JSON.stringify({ trend: 'bullish', riskLevel: 'low' }),
        createdAt: new Date(Date.now() - 7200000).toISOString(),
    },
    {
        id: 4,
        symbol: 'NVDA',
        analysisType: 'options',
        result: JSON.stringify({ signals: [{ kind: 'bullish' }] }),
        createdAt: new Date(Date.now() - 9000000).toISOString(),
    },
    {
        id: 5,
        symbol: 'TSLA',
        analysisType: 'technical',
        result: JSON.stringify({ trend: 'bearish', riskLevel: 'high' }),
        createdAt: new Date(Date.now() - 1800000).toISOString(),
    },
    {
        id: 6,
        symbol: 'TSLA',
        analysisType: 'news',
        result: JSON.stringify({ overallSentiment: 'bearish' }),
        createdAt: new Date(Date.now() - 3000000).toISOString(),
    },
];

// --- Cron audit fixtures ---

interface CronRunFixture {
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

interface CronDecisionFixture {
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

const cronRuns: CronRunFixture[] = [
    {
        id: 1,
        runId: 'execute-20260612-1307',
        cronType: 'execute',
        status: 'completed',
        outcome: 'completed',
        startedAt: new Date(Date.now() - 50 * 60000).toISOString(),
        finishedAt: new Date(Date.now() - 49 * 60000).toISOString(),
        durationMs: 4823,
        summary: { symbolsEvaluated: 3, decisionsByAction: { buy: 1, hold: 2, sell: 0 } },
        error: null,
        createdAt: new Date(Date.now() - 50 * 60000).toISOString(),
    },
    {
        id: 2,
        runId: 'technical-20260612-1300',
        cronType: 'technical',
        status: 'completed',
        outcome: 'completed',
        startedAt: new Date(Date.now() - 57 * 60000).toISOString(),
        finishedAt: new Date(Date.now() - 55 * 60000).toISOString(),
        durationMs: 12340,
        summary: { processed: 3, saved: 3 },
        error: null,
        createdAt: new Date(Date.now() - 57 * 60000).toISOString(),
    },
    {
        id: 3,
        runId: 'news-20260612-1300',
        cronType: 'news',
        status: 'completed',
        outcome: 'completed',
        startedAt: new Date(Date.now() - 56 * 60000).toISOString(),
        finishedAt: new Date(Date.now() - 54 * 60000).toISOString(),
        durationMs: 9870,
        summary: { processed: 3, saved: 3 },
        error: null,
        createdAt: new Date(Date.now() - 56 * 60000).toISOString(),
    },
    {
        id: 4,
        runId: 'reconcile-20260612-1310',
        cronType: 'reconcile',
        status: 'completed',
        outcome: 'completed',
        startedAt: new Date(Date.now() - 47 * 60000).toISOString(),
        finishedAt: new Date(Date.now() - 46 * 60000 - 30000).toISOString(),
        durationMs: 1520,
        summary: {
            processed: 2,
            actionsByType: { timeout: 0, consistency_fix: 0 },
            inconsistencies: 0,
        },
        error: null,
        createdAt: new Date(Date.now() - 47 * 60000).toISOString(),
    },
    {
        id: 5,
        runId: 'execute-20260612-1207',
        cronType: 'execute',
        status: 'skipped',
        outcome: 'market_closed',
        startedAt: new Date(Date.now() - 110 * 60000).toISOString(),
        finishedAt: new Date(Date.now() - 109 * 60000 - 50000).toISOString(),
        durationMs: 70,
        summary: null,
        error: null,
        createdAt: new Date(Date.now() - 110 * 60000).toISOString(),
    },
    {
        id: 6,
        runId: 'execute-20260611-2007',
        cronType: 'execute',
        status: 'skipped',
        outcome: 'daily_loss_limit',
        startedAt: new Date(Date.now() - 19 * 3600000).toISOString(),
        finishedAt: new Date(Date.now() - 19 * 3600000 + 90).toISOString(),
        durationMs: 90,
        summary: null,
        error: null,
        createdAt: new Date(Date.now() - 19 * 3600000).toISOString(),
    },
    {
        id: 7,
        runId: 'technical-20260611-1900',
        cronType: 'technical',
        status: 'error',
        outcome: null,
        startedAt: new Date(Date.now() - 20 * 3600000).toISOString(),
        finishedAt: new Date(Date.now() - 20 * 3600000 + 5000).toISOString(),
        durationMs: 5000,
        summary: null,
        error: 'FMP API rate limit exceeded (HTTP 429)',
        createdAt: new Date(Date.now() - 20 * 3600000).toISOString(),
    },
    {
        id: 8,
        runId: 'reconcile-20260611-1920',
        cronType: 'reconcile',
        status: 'completed',
        outcome: 'completed',
        startedAt: new Date(Date.now() - 18 * 3600000).toISOString(),
        finishedAt: new Date(Date.now() - 18 * 3600000 + 2100).toISOString(),
        durationMs: 2100,
        summary: {
            processed: 1,
            actionsByType: { timeout: 1, consistency_fix: 0 },
            inconsistencies: 0,
        },
        error: null,
        createdAt: new Date(Date.now() - 18 * 3600000).toISOString(),
    },
    {
        id: 9,
        runId: 'execute-20260924-2007',
        cronType: 'execute',
        status: 'completed',
        outcome: 'completed',
        startedAt: new Date(Date.now() - 10 * 60000).toISOString(),
        finishedAt: new Date(Date.now() - 9 * 60000).toISOString(),
        durationMs: 3210,
        summary: {
            symbolsEvaluated: 3,
            decisionTick: true,
            decisionPhase: 'done',
            pendingBuyExposure: 0,
            todayRealizedPnl: 0,
            todayUnrealizedChange: 42.5,
            decisionsByAction: { mr_buy: 1, mr_hold: 2 },
        },
        error: null,
        createdAt: new Date(Date.now() - 10 * 60000).toISOString(),
    },
    {
        id: 10,
        runId: 'review-20260924-2010',
        cronType: 'review',
        status: 'completed',
        outcome: 'completed',
        startedAt: new Date(Date.now() - 8 * 60000).toISOString(),
        finishedAt: new Date(Date.now() - 7 * 60000).toISOString(),
        durationMs: 5400,
        summary: { pending: 1, processed: 1, decisionsByAction: { reviewed: 1 } },
        error: null,
        createdAt: new Date(Date.now() - 8 * 60000).toISOString(),
    },
];

const cronDecisions: CronDecisionFixture[] = [
    // Decisions for execute-20260924-2007 (일봉 RSI(2) 눌림매수)
    {
        id: 5,
        runId: 'execute-20260924-2007',
        cronType: 'execute',
        symbol: 'AAPL',
        // 실제 프로듀서(api/cron/execute.ts)는 score 칼럼에 rsi2를 문자열로 담는다 — mr 행에
        // score:null을 쓰지 않는다.
        action: 'mr_buy',
        executed: true,
        score: '8.2',
        reason: 'RSI(2) 8.2 < 10, 가격 > SMA200',
        detail: {
            mr: { price: 195.2, rsi2: 8.2, sma200: 180.1, sma5: 190.0, atr14: 3.1, rank: 1 },
        },
        createdAt: new Date(Date.now() - 9 * 60000 + 1000).toISOString(),
    },
    {
        id: 6,
        runId: 'execute-20260924-2007',
        cronType: 'execute',
        symbol: 'NVDA',
        action: 'mr_hold',
        executed: false,
        score: '42.0',
        reason: '신호 없음',
        detail: {
            mr: { price: 892.5, rsi2: 42.0, sma200: 800.0, sma5: 880.0, atr14: 20.5 },
        },
        createdAt: new Date(Date.now() - 9 * 60000 + 2000).toISOString(),
    },
    {
        id: 7,
        runId: 'review-20260924-2010',
        cronType: 'review',
        symbol: 'AAPL',
        action: 'reviewed',
        executed: false,
        score: null,
        reason: '뉴스, 펀더멘털상 특이 하락 사유 없음',
        // 실제 모양(api/cron/review.ts): detail.mr이 아니라 dropCause/fraction/confidence가
        // detail에 바로 얹힌다.
        detail: { dropCause: 'noise', fraction: 1, confidence: 0.82 },
        createdAt: new Date(Date.now() - 7 * 60000).toISOString(),
    },
    // Decisions for execute-20260612-1307
    {
        id: 1,
        runId: 'execute-20260612-1307',
        cronType: 'execute',
        symbol: 'AAPL',
        action: 'buy',
        executed: true,
        score: '78.2',
        reason: '신호 78/100: 매수 (기술:85, 뉴스:70, 옵션:75, 펀더멘털:65)',
        detail: { technical: 85, news: 70, options: 75, fundamental: 65 },
        createdAt: new Date(Date.now() - 49 * 60000 + 2000).toISOString(),
    },
    {
        id: 2,
        runId: 'execute-20260612-1307',
        cronType: 'execute',
        symbol: 'NVDA',
        action: 'hold',
        executed: false,
        score: '55.1',
        reason: '신호 55/100: 보류 (매수/매도 임계값 사이)',
        detail: { technical: 60, news: 50, options: 55, fundamental: 52 },
        createdAt: new Date(Date.now() - 49 * 60000 + 3000).toISOString(),
    },
    {
        id: 3,
        runId: 'execute-20260612-1307',
        cronType: 'execute',
        symbol: 'TSLA',
        action: 'hold',
        executed: false,
        score: '48.3',
        reason: '신호 48/100: 보류 (매수/매도 임계값 사이)',
        detail: { technical: 45, news: 52, options: 48, fundamental: 50 },
        createdAt: new Date(Date.now() - 49 * 60000 + 4000).toISOString(),
    },
    // Decisions for reconcile-20260611-1920 (timeout action)
    {
        id: 4,
        runId: 'reconcile-20260611-1920',
        cronType: 'reconcile',
        symbol: 'MSFT',
        action: 'timeout',
        executed: true,
        score: null,
        reason: '주문 30분 초과: 타임아웃 처리',
        detail: {
            orderId: 'ORD-8821',
            submittedAt: new Date(Date.now() - 19 * 3600000).toISOString(),
        },
        createdAt: new Date(Date.now() - 18 * 3600000 + 1500).toISOString(),
    },
];

// --- Auth (mock session) ---

const MOCK_USER = { id: 'mock-operator', email: 'mock@localhost', name: 'Mock Operator' };

/**
 * `yarn dev:mock` has no backend, so the session lives here. It starts logged in —
 * the point of mock mode is to land straight on the dashboard — but logout and login
 * both work so the auth screens stay developable.
 */
let mockSession: typeof MOCK_USER | null = MOCK_USER;

// --- Handlers ---

const MOCK_PREV_CLOSE: Record<string, number> = { AAPL: 189.5, NVDA: 875.2, TSLA: 242.8 };
/** 호출마다 전일 종가의 ±2% 안에서 움직이는 가격 — 변동 표시를 화면에서 확인하려고. */
function mockQuotePrice(symbol: string): number {
    const base = MOCK_PREV_CLOSE[symbol] ?? 100;
    return Math.round(base * (1 + Math.sin(Date.now() / 7000 + symbol.length) * 0.02) * 100) / 100;
}
const mockAccounts = [
    {
        broker: 'toss',
        cash: 2000,
        error: null as string | null,
        holdings: [
            {
                symbol: 'AAPL',
                quantity: 13,
                avgPrice: 185.2,
                currentPrice: 191.4,
                botQuantity: 10,
                manualQuantity: 3,
            },
        ],
    },
    {
        broker: 'paper',
        cash: 10000,
        error: null as string | null,
        holdings: [] as Array<{
            symbol: string;
            quantity: number;
            avgPrice: number;
            currentPrice: number;
            botQuantity: number;
            manualQuantity: number;
        }>,
    },
];
const mockConditions: Array<Record<string, unknown> & { id: number; status: string }> = [];
const mockManualOrders: Array<Record<string, unknown>> = [];
/** 증권사 앱에서 낸 주문과 맡겨 둔 예약주문. */
const mockOutside = [
    {
        broker: 'meritz',
        orderId: '20261224-1799027',
        symbol: 'KO',
        side: 'buy',
        type: 'limit',
        quantity: 40,
        filledQuantity: 0,
        limitPrice: 62.15,
        orderedAt: new Date().toISOString(),
    },
];
const mockBrokerReservations = [
    {
        broker: 'meritz',
        id: '20261224-7',
        symbol: 'AAPL',
        side: 'buy',
        type: 'limit',
        quantity: 2,
        filledQuantity: 0,
        limitPrice: 181.5,
        from: '2026-12-28',
        to: '2026-12-28',
        at: 'open',
        startsAt: '2026-12-28T14:30:00.000Z',
    },
];
/** 뉴스 분석을 받은 종목. */
const mockNewsAnalyzed = new Set<string>();
const mockNewsAnalysis = () => ({
    type: 'news',
    signal: 'bullish',
    summary: '증권사의 목표가 상향이 주가를 끌어올렸습니다.',
    analyzedAt: new Date().toISOString(),
    events: ['증권사 한 곳이 투자의견을 올렸습니다.'],
    upcoming: ['다음 달 실적 발표'],
    market: null,
    details: [],
});
const mockHeadline = (id: string, title: string) => ({
    id,
    title,
    source: 'Mock Wire',
    url: `https://example.com/news/${id}`,
    publishedAt: new Date(Date.now() - 3_600_000).toISOString(),
});

/** 상태가 이어진 구간들(마지막이 지금). */
const mockRuns = (...parts: Array<[string, number]>) =>
    parts.map(([state, bars]) => ({ state, bars }));

export const handlers = [
    // Auth
    http.get('/api/auth/me', () =>
        mockSession
            ? HttpResponse.json({ user: mockSession })
            : HttpResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    ),

    http.post('/api/auth/login', async ({ request }) => {
        const body = (await request.json()) as { email?: string; password?: string };
        if (!body.email || !body.password) {
            return HttpResponse.json(
                { error: '이메일과 비밀번호를 입력해 주세요.' },
                { status: 400 },
            );
        }
        // Any non-empty password is accepted except the literal "wrong", which exists so
        // the failure path can be exercised without a backend.
        if (body.password === 'wrong') {
            return HttpResponse.json(
                { error: '이메일 또는 비밀번호가 올바르지 않습니다.' },
                { status: 401 },
            );
        }
        mockSession = { ...MOCK_USER, email: body.email };
        return HttpResponse.json({ user: mockSession });
    }),

    http.post('/api/auth/logout', () => {
        mockSession = null;
        return HttpResponse.json({ success: true });
    }),

    // Status
    http.get('/api/status', () => {
        const openCount = positions.filter((p) => p.status === 'open').length;
        const todayStart = new Date();
        todayStart.setHours(0, 0, 0, 0);
        const todayCount = trades.filter((t) => new Date(t.executedAt) >= todayStart).length;
        const mode = configEntries.find((c) => c.key === 'trading_mode');
        const tradingEnabled = configEntries.find((c) => c.key === 'trading_enabled');
        const maxTradesPerDay = configEntries.find((c) => c.key === 'max_trades_per_day');
        return HttpResponse.json({
            running: true,
            tradingMode: (mode?.value as string) ?? 'dry_run',
            activePositions: openCount,
            todayTrades: todayCount,
            cashBalance: 2000,
            // execute가 총자산에서 도출한 사이징 — 총자산 $2,000이면 4칸(2026-10-05 실측 시세 기준).
            sizing: {
                equity: 2000,
                slots: 4,
                slotsSource: 'prices',
                coverage: 0.79,
                priceCount: 39,
                slotBudget: 500,
                maxPositionSize: 500,
                maxTotalExposure: 2000,
                dailyLossLimit: 80,
                at: new Date().toISOString(),
            },
            accounts: mockAccounts.map(({ broker, cash }) => {
                const usd = configEntries.find((c) => c.key === `bot_budget_${broker}`)?.value;
                const held = positions.filter((p) => p.status === 'open' && broker === 'toss');
                return {
                    broker,
                    cashBalance: cash,
                    activePositions: held.length,
                    todayTrades: broker === 'toss' ? todayCount : 0,
                    sizing: null,
                    botBudget:
                        typeof usd === 'number'
                            ? {
                                  usd,
                                  limit: usd,
                                  used: held.reduce(
                                      (sum, p) => sum + Number(p.avgPrice) * p.quantity,
                                      0,
                                  ),
                              }
                            : null,
                };
            }),
            indexDip: {
                open: [{ symbol: 'QQQ', entryDate: '2026-12-16', entryPrice: 612.4 }],
                '1x': { closed: 12, winRate: 0.58, avgReturn: 0.0061 },
                '3x': { closed: 9, winRate: 0.56, avgReturn: 0.0143 },
            },
            tradingEnabled: (tradingEnabled?.value as boolean) ?? true,
            maxTradesPerDay: (maxTradesPerDay?.value as number) ?? 20,
        });
    }),

    // Positions
    http.get('/api/positions', () => {
        return HttpResponse.json(positions.filter((p) => p.status === 'open'));
    }),

    // Close position → add trade record
    http.post('/api/positions/:id/close', ({ params }) => {
        const id = Number(params.id);
        const pos = positions.find((p) => p.id === id);
        if (!pos) return HttpResponse.json({ error: 'Not found' }, { status: 404 });
        pos.status = 'closed';
        trades.push({
            id: genId(),
            symbol: pos.symbol,
            side: 'sell',
            orderType: 'market',
            quantity: pos.quantity,
            price: pos.currentPrice ?? pos.avgPrice,
            executedAt: new Date().toISOString(),
            reason: '수동 청산',
            mode: 'semi_auto',
            dismissedAt: null,
        });
        return HttpResponse.json({ success: true });
    }),

    // 보유 동기화 — 첫 열린 포지션이 실제로는 한 주 적고 평단이 다른 것처럼 보여 준다.
    http.get('/api/positions/sync', () => {
        const pos = positions.find((p) => p.status === 'open');
        const items = pos
            ? [
                  {
                      action: 'update',
                      symbol: pos.symbol,
                      positionId: pos.id,
                      db: { quantity: pos.quantity, avgPrice: Number(pos.avgPrice) },
                      broker: { quantity: pos.quantity - 1, avgPrice: Number(pos.avgPrice) - 0.4 },
                      brokerQuantity: pos.quantity - 1,
                      quantityMismatch: true,
                  },
              ]
            : [];
        return HttpResponse.json({
            mode: 'auto',
            blockedBy: null,
            blockingSymbols: [],
            items,
            hash: items.length > 0 ? 'mock-hash' : null,
        });
    }),
    http.post('/api/positions/sync', () => {
        const pos = positions.find((p) => p.status === 'open');
        if (!pos) return HttpResponse.json({ applied: 0, items: [] });
        pos.quantity -= 1;
        pos.avgPrice = (Number(pos.avgPrice) - 0.4).toFixed(2);
        return HttpResponse.json({ applied: 1, items: [] });
    }),

    // Trades
    http.get('/api/trades', () => {
        return HttpResponse.json([...trades].reverse());
    }),

    // Dismiss alert
    http.post('/api/trades', async ({ request }) => {
        const body = (await request.json()) as { action: string; id: number };
        if (body.action === 'dismiss') {
            const trade = trades.find((t) => t.id === body.id);
            if (trade) trade.dismissedAt = new Date().toISOString();
            return HttpResponse.json({ success: true });
        }
        return HttpResponse.json({ error: 'Invalid action' }, { status: 400 });
    }),

    // Analysis results
    http.get('/api/analysis', ({ request }) => {
        const url = new URL(request.url);
        const symbol = url.searchParams.get('symbol');
        const filtered = symbol
            ? analysisResults.filter((a) => a.symbol === symbol)
            : analysisResults;
        return HttpResponse.json(filtered);
    }),

    // Trigger analysis
    http.post('/api/analysis/trigger', async ({ request }) => {
        const body = (await request.json()) as { symbol: string; type?: string; force?: boolean };
        if (body.type === 'news') mockNewsAnalyzed.add(body.symbol);
        analysisResults.push({
            id: genId(),
            symbol: body.symbol,
            analysisType: body.type ?? 'technical',
            result: JSON.stringify({ trend: 'bullish', riskLevel: 'medium' }),
            createdAt: new Date().toISOString(),
        });
        return HttpResponse.json({ status: body.force ? 'running' : 'fresh' });
    }),
    http.get('/api/analysis/trigger', () => HttpResponse.json({ status: 'idle', error: null })),

    // Pending orders
    http.get('/api/pending', () => {
        const now = new Date();
        return HttpResponse.json(
            pendingOrders.filter((o) => o.status === 'pending' && new Date(o.expiresAt) > now),
        );
    }),

    // Approve/reject order → approved adds trade record
    http.post('/api/approve/:id', async ({ params, request }) => {
        const id = Number(params.id);
        const body = (await request.json()) as { action: 'approve' | 'reject' };
        const order = pendingOrders.find((o) => o.id === id);
        if (!order) return HttpResponse.json({ error: 'Not found' }, { status: 404 });
        order.status = body.action === 'approve' ? 'approved' : 'rejected';

        if (body.action === 'approve') {
            trades.push({
                id: genId(),
                symbol: order.symbol,
                side: order.side,
                orderType: 'market',
                quantity: order.quantity,
                price: order.priceLimit ?? '0',
                executedAt: new Date().toISOString(),
                reason: order.analysisSummary ?? '승인됨',
                mode: 'semi_auto',
                dismissedAt: null,
            });
            // If buy, add to positions — skip if an open position already exists
            if (order.side === 'buy') {
                const existing = positions.find(
                    (p) => p.symbol === order.symbol && p.status === 'open',
                );
                if (!existing) {
                    positions.push({
                        id: genId(),
                        symbol: order.symbol,
                        side: 'long',
                        quantity: order.quantity,
                        avgPrice: order.priceLimit ?? '0',
                        currentPrice: order.priceLimit ?? '0',
                        stopPrice: null,
                        openedAt: new Date().toISOString(),
                        status: 'open',
                    });
                }
            }
        }

        return HttpResponse.json({ success: true });
    }),

    // Config GET
    http.get('/api/config', () => {
        return HttpResponse.json({
            config: configEntries,
            watchlist,
            analysis: analysisConfigs,
            notification: notificationConfigs,
        });
    }),

    // Config POST — handle all config update types
    http.post('/api/config', async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;

        switch (body.type) {
            case 'config': {
                const key = body.key as string;
                const value = body.value;
                const bounds = NUMERIC_BOUNDS[key];
                if (bounds) {
                    if (
                        typeof value !== 'number' ||
                        !Number.isFinite(value) ||
                        value < bounds.min ||
                        value > bounds.max ||
                        (bounds.integer === true && !Number.isInteger(value))
                    ) {
                        return HttpResponse.json(
                            {
                                error: `${key} must be ${bounds.integer ? 'an integer ' : ''}between ${bounds.min} and ${bounds.max}`,
                            },
                            { status: 400 },
                        );
                    }
                }
                const entry = configEntries.find((c) => c.key === key);
                // 봇 예산을 비우면 행이 없어진다(제한 없음).
                if (value === null) {
                    if (entry) configEntries.splice(configEntries.indexOf(entry), 1);
                } else if (entry) {
                    entry.value = value as string | number | boolean;
                    entry.updatedAt = new Date().toISOString();
                } else {
                    configEntries.push({
                        key,
                        value: value as string | number | boolean,
                        updatedAt: new Date().toISOString(),
                    });
                }
                return HttpResponse.json({ success: true });
            }

            case 'watchlist': {
                const action = body.action as string;
                if (action === 'add') {
                    if (watchlist.length >= MAX_WATCHLIST_SIZE) {
                        return HttpResponse.json(
                            {
                                error: `감시 종목은 최대 ${MAX_WATCHLIST_SIZE}개까지 설정 가능합니다`,
                            },
                            { status: 400 },
                        );
                    }
                    const symbol = body.symbol as string;
                    const companyName = body.companyName as string;
                    watchlist.push({
                        id: genId(),
                        symbol,
                        companyName,
                        enabled: true,
                        createdAt: new Date().toISOString(),
                    });
                } else if (action === 'remove') {
                    const id = body.id as number;
                    watchlist = watchlist.filter((w) => w.id !== id);
                } else if (action === 'toggle') {
                    const id = body.id as number;
                    const enabled = body.enabled as boolean;
                    const item = watchlist.find((w) => w.id === id);
                    if (item) item.enabled = enabled;
                }
                return HttpResponse.json({ success: true });
            }

            case 'analysis': {
                const analysisType = body.analysisType as string;
                const updates = body.updates as Record<string, unknown>;
                const ac = analysisConfigs.find((a) => a.analysisType === analysisType);
                if (ac) {
                    if (updates.modelId !== undefined) ac.modelId = updates.modelId as string;
                    if (updates.enabled !== undefined) ac.enabled = updates.enabled as boolean;
                    if (updates.useByok !== undefined) ac.useByok = updates.useByok as boolean;
                    ac.updatedAt = new Date().toISOString();
                }
                return HttpResponse.json({ success: true });
            }

            case 'notification': {
                const channel = body.channel as string;
                const updates = body.updates as Record<string, unknown>;
                const nc = notificationConfigs.find((n) => n.channel === channel);
                if (nc) {
                    if (updates.enabled !== undefined) nc.enabled = updates.enabled as boolean;
                    if (updates.target !== undefined) nc.target = updates.target as string;
                    if (updates.events !== undefined) nc.events = updates.events as string[];
                }
                return HttpResponse.json({ success: true });
            }

            default:
                return HttpResponse.json({ error: 'Unknown type' }, { status: 400 });
        }
    }),

    // Cron runs audit log
    http.get('/api/cron-runs', ({ request }) => {
        const url = new URL(request.url);
        const runId = url.searchParams.get('runId');

        if (runId) {
            const decisions = cronDecisions.filter((d) => d.runId === runId);
            return HttpResponse.json({ decisions });
        }

        const typeFilter = url.searchParams.get('type');
        const statusFilter = url.searchParams.get('status');
        const fromFilter = url.searchParams.get('from');
        const toFilter = url.searchParams.get('to');

        let runs = [...cronRuns];

        if (typeFilter) runs = runs.filter((r) => r.cronType === typeFilter);
        if (statusFilter) runs = runs.filter((r) => r.status === statusFilter);
        if (fromFilter) {
            const from = new Date(fromFilter);
            if (!isNaN(from.getTime())) {
                runs = runs.filter((r) => new Date(r.startedAt) >= from);
            }
        }
        if (toFilter) {
            const to = new Date(toFilter);
            if (!isNaN(to.getTime())) {
                runs = runs.filter((r) => new Date(r.startedAt) <= to);
            }
        }

        // Sort by startedAt desc (matches DB query order)
        runs.sort((a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime());

        return HttpResponse.json({ runs });
    }),

    // 매매 화면 — 계좌 둘(실계좌 꼴 하나 + 가상 계좌), 시세는 호출마다 조금씩 움직인다.
    http.get('/api/accounts', () => HttpResponse.json(mockAccounts)),
    http.get('/api/quote', ({ request }) => {
        const symbol = (new URL(request.url).searchParams.get('symbol') ?? '').toUpperCase();
        const price = mockQuotePrice(symbol);
        const previousClose = MOCK_PREV_CLOSE[symbol] ?? 100;
        const change = price - previousClose;
        return HttpResponse.json({
            symbol,
            name: `${symbol} Inc.`,
            price,
            previousClose,
            change,
            changePct: (change / previousClose) * 100,
            open: previousClose * 1.004,
            dayHigh: previousClose * 1.03,
            dayLow: previousClose * 0.98,
            volume: 12_345_678,
            marketOpen: true,
            session: 'regular',
            opensAt: new Date(Date.now() + 20 * 3_600_000).toISOString(),
            closesAt: new Date(Date.now() + 3 * 3_600_000).toISOString(),
            monthUntil: new Date(Date.now() + 30 * 86_400_000).toISOString(),
            extended: null,
            extendedFailed: false,
        });
    }),
    http.get('/api/orderbook', ({ request }) => {
        const symbol = (new URL(request.url).searchParams.get('symbol') ?? '').toUpperCase();
        const price = mockQuotePrice(symbol);
        const levels = (direction: 1 | -1) =>
            Array.from({ length: 10 }, (_, i) => ({
                price: Math.round((price + direction * (i + 1) * 0.05) * 100) / 100,
                quantity: 100 + ((i * 370) % 900),
            }));
        return HttpResponse.json({ symbol, source: 'toss', asks: levels(1), bids: levels(-1) });
    }),
    http.get('/api/chart', ({ request }) => {
        const symbol = (new URL(request.url).searchParams.get('symbol') ?? '').toUpperCase();
        const base = MOCK_PREV_CLOSE[symbol] ?? 100;
        const today = Math.floor(Date.now() / 86_400_000) * 86_400;
        const closes = Array.from(
            { length: 130 },
            (_, i) => base * (0.8 + i * 0.0015 + Math.sin(i / 6) * 0.03),
        );
        const avg = (i: number, n: number) =>
            i + 1 < n ? null : closes.slice(i + 1 - n, i + 1).reduce((a, b) => a + b, 0) / n;
        const t = (i: number) => today - (129 - i) * 86_400;
        return HttpResponse.json({
            timeframe: new URL(request.url).searchParams.get('timeframe') ?? '1Day',
            extended: new URL(request.url).searchParams.get('extended') === '1',
            drawings: {
                patterns: ['상승 채널', '피보나치'],
                markers: [
                    { time: t(125), label: '망치형', position: 'below', tone: 'bullish' },
                    { time: t(128), label: '하락 장악형', position: 'above', tone: 'bearish' },
                ],
                lines: [
                    {
                        from: { time: t(92), value: closes[92]! * 0.985 },
                        to: { time: t(127), value: closes[127]! * 0.985 },
                        dashed: false,
                        group: 0,
                    },
                    {
                        from: { time: t(100), value: closes[100]! * 1.03 },
                        to: { time: t(126), value: closes[126]! * 1.03 },
                        dashed: true,
                        group: 1,
                    },
                ],
                levels: [
                    { price: base * 0.94, label: '지지', kind: 'support' },
                    { price: base * 1.03, label: '저항', kind: 'resistance' },
                    { price: base * 0.98, label: 'AI 진입', kind: 'entry' },
                    { price: base * 0.92, label: 'AI 손절', kind: 'stop' },
                    { price: base * 1.06, label: 'AI 목표', kind: 'target' },
                ],
                analyzedAt: new Date().toISOString(),
            },
            symbol,
            bars: closes.map((close, i) => ({
                time: t(i),
                open: closes[i - 1] ?? close,
                high: close * 1.012,
                low: close * 0.988,
                close,
                volume: 1_000_000,
            })),
            ma: {
                5: closes.map((_, i) => avg(i, 5)),
                20: closes.map((_, i) => avg(i, 20)),
                60: closes.map((_, i) => avg(i, 60)),
                120: closes.map((_, i) => avg(i, 120)),
                200: closes.map(() => base * 0.85),
            },
            basic: {
                trend: 'uptrend',
                ma: { 5: base * 0.99, 20: base * 0.97, 60: base * 0.93, 120: base * 0.9 },
                maStack: 'bullish',
                structure: { swingStructure: 'HH_HL', regime: 'trending', adx: 28 },
                volume: { ratio: 1.4, mfi: 61, cmf: 0.08 },
                signals: [
                    {
                        type: 'golden_cross',
                        label: '골든크로스(50/200)',
                        direction: 'bullish',
                        phase: 'confirmed',
                        time: t(127),
                    },
                    {
                        type: 'rsi_bearish_divergence',
                        label: 'RSI 하락 다이버전스',
                        direction: 'bearish',
                        phase: 'expected',
                        time: t(126),
                    },
                ],
            },
            oscillators: {
                rsi: closes.map((_, i) => 50 + Math.sin(i / 6) * 25),
                macd: closes.map((_, i) => Math.sin(i / 6)),
                signal: closes.map((_, i) => Math.sin((i - 3) / 6)),
                histogram: closes.map((_, i) => Math.sin(i / 6) - Math.sin((i - 3) / 6)),
            },
            indicators: {
                rsi14: 41.3,
                macdHistogram: -0.42,
                bollingerUpper: base * 1.05,
                bollingerLower: base * 0.93,
            },
            flows: {
                ma: {
                    5: mockRuns(['above', 9], ['below', 4], ['above', 3]),
                    20: mockRuns(['below', 12], ['above', 21]),
                    60: mockRuns(['above', 88]),
                    120: mockRuns(['above', 140]),
                },
                trend: mockRuns(['sideways', 15], ['uptrend', 24]),
                maStack: mockRuns(['mixed', 18], ['bullish', 16]),
                macd: mockRuns(['above', 22], ['below', 5]),
                rsi: mockRuns(['overbought', 4], ['neutral', 30]),
                bollinger: mockRuns(['above_upper', 2], ['upper_half', 7]),
                cmf: mockRuns(['below', 26], ['above', 8]),
                mfi: mockRuns(['outflow', 9], ['inflow', 6]),
            },
            levels: [
                { price: base * 0.94, kind: 'support', note: '매물대 하단' },
                { price: base * 1.03, kind: 'resistance', note: '전고점' },
                { price: base * 0.98, kind: 'entry' },
                { price: base * 0.92, kind: 'stop' },
                { price: base * 1.06, kind: 'target' },
            ],
            rule: {
                rsi2: 8.3,
                rsiEntry: 10,
                sma5: base * 0.99,
                sma200: base * 0.85,
                aboveTrend: true,
                entrySignal: true,
                watched: true,
                byIndex: false,
            },
            analysis: [
                {
                    type: 'technical',
                    signal: 'bullish',
                    summary: '200일선 위에서 단기 눌림. 거래량은 평균 수준입니다.',
                    analyzedAt: new Date().toISOString(),
                    events: [],
                    upcoming: [],
                    market: {
                        label: 'S&P 500 (SPY)',
                        trend: 'bullish',
                        relative: [{ sessions: 20, symbolPct: 3.4, benchmarkPct: 1.1 }],
                    },
                    details: [
                        {
                            kind: 'pattern',
                            name: '상승 채널',
                            trend: 'bullish',
                            summary: '채널 하단에서 반등 중입니다. 상단은 저항으로 작용합니다.',
                        },
                    ],
                },
                ...(mockNewsAnalyzed.has(symbol) ? [mockNewsAnalysis()] : []),
            ],
        });
    }),
    http.get('/api/news', ({ request }) => {
        const symbol = (new URL(request.url).searchParams.get('symbol') ?? '').toUpperCase();
        return HttpResponse.json({
            symbol,
            items: [mockHeadline('1', `${symbol} shares rise after analyst upgrade`)],
            analyses: mockNewsAnalyzed.has(symbol) ? [mockNewsAnalysis()] : [],
        });
    }),
    http.get('/api/moves', ({ request }) => {
        const symbol = (new URL(request.url).searchParams.get('symbol') ?? '').toUpperCase();
        const market = symbol === 'MARKET';
        const day = (ago: number) =>
            new Date(Date.now() - ago * 86_400_000).toISOString().slice(0, 10);
        return HttpResponse.json({
            symbol,
            complete: true,
            days: [
                {
                    date: day(0),
                    changePct: -2.1,
                    marketPct: market ? null : -0.3,
                    withMarket: false,
                    items: [mockHeadline('m1', `${symbol} falls after downgrade`)],
                    marketItems: [],
                },
                {
                    date: day(4),
                    changePct: 5.4,
                    marketPct: market ? null : 2.2,
                    withMarket: !market,
                    items: [mockHeadline('m2', `Why ${symbol} jumped`)],
                    marketItems: market ? [] : [mockHeadline('m3', 'Stocks rally after CPI')],
                },
            ],
        });
    }),
    http.get('/api/conditions', () => HttpResponse.json(mockConditions)),
    http.post('/api/conditions', async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        if (body.action === 'cancel' || body.action === 'amend') {
            const found = mockConditions.find((c) => c.id === body.id && c.status === 'active');
            if (!found) {
                return HttpResponse.json(
                    { error: '이미 주문이 나갔거나 끝난 예약입니다.' },
                    { status: 409 },
                );
            }
            if (body.action === 'cancel') {
                Object.assign(found, {
                    status: 'canceled',
                    state: null,
                    resolvedAt: new Date().toISOString(),
                });
            } else {
                if (body.quantity != null) found.quantity = body.quantity;
                if (body.triggerPrice != null) found.triggerPrice = String(body.triggerPrice);
                if (body.triggerPct != null) found.triggerPct = String(body.triggerPct);
            }
            return HttpResponse.json({ order: found });
        }
        const timed = body.condition === 'at_open' || body.condition === 'at_close';
        // 익절과 싸게 사는 매수는 증권사에 바로 걸린다.
        const resting = body.condition === (body.side === 'sell' ? 'price_gte' : 'price_lte');
        const order = {
            id: genId(),
            broker: String(body.broker),
            symbol: String(body.symbol),
            side: body.side as 'buy' | 'sell',
            quantity: Number(body.quantity),
            filledQuantity: 0,
            state: timed ? 'scheduled' : resting ? 'placed' : 'watching',
            startsAt: timed ? new Date(Date.now() + 3 * 3_600_000).toISOString() : null,
            condition: String(body.condition),
            triggerPrice: body.triggerPrice == null ? null : String(body.triggerPrice),
            triggerBasis: body.triggerBasis ?? null,
            triggerPct: body.triggerPct == null ? null : String(body.triggerPct),
            status: 'active',
            // 실제 서버와 같이 30일이 아니면 오늘 장의 마감까지다.
            expiresAt: new Date(
                Date.now() + (body.validDays === 30 ? 30 * 86_400_000 : 3 * 3_600_000),
            ).toISOString(),
            firedPrice: null,
            manualOrderId: null,
            note: null,
            resolvedAt: null,
            groupId: typeof body.groupId === 'string' ? body.groupId : null,
            createdAt: new Date().toISOString(),
        };
        mockConditions.unshift(order);
        return HttpResponse.json({ order });
    }),
    http.get('/api/open-orders', () =>
        HttpResponse.json({ orders: mockOutside, reserved: mockBrokerReservations, failed: [] }),
    ),
    http.post('/api/open-orders', async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        const at = mockOutside.findIndex((o) => o.orderId === body.orderId);
        if (at < 0) {
            return HttpResponse.json(
                { error: '이미 체결됐거나 취소된 주문입니다.' },
                { status: 409 },
            );
        }
        if (body.action === 'cancel') {
            const [order] = mockOutside.splice(at, 1);
            return HttpResponse.json({ quantity: order!.quantity, pending: false });
        }
        Object.assign(mockOutside[at]!, {
            orderId: `${body.orderId}1`,
            limitPrice: body.limitPrice,
        });
        return HttpResponse.json({ ok: true });
    }),
    http.get('/api/orders', () => HttpResponse.json(mockManualOrders)),
    http.post('/api/orders', async ({ request }) => {
        const input = (await request.json()) as Record<string, unknown>;
        if (input.action === 'cancel' || input.action === 'amend') {
            const found = mockManualOrders.find((o) => o.id === input.id && o.status === 'pending');
            if (!found) {
                return HttpResponse.json({ error: '이미 끝난 주문입니다.' }, { status: 409 });
            }
            const resolvedAt = new Date().toISOString();
            if (input.action === 'cancel') {
                Object.assign(found, { status: 'canceled', resolvedAt });
                return HttpResponse.json({ order: found });
            }
            // 정정은 원주문을 닫고 새 번호의 주문을 만든다.
            const next = {
                ...found,
                id: genId(),
                limitPrice: String(input.limitPrice),
                quantity: input.quantity ?? found.quantity,
                createdAt: resolvedAt,
            };
            Object.assign(found, { status: 'replaced', resolvedAt });
            mockManualOrders.unshift(next);
            return HttpResponse.json({ order: next });
        }
        const body = input as unknown as {
            broker: string;
            symbol: string;
            side: 'buy' | 'sell';
            quantity: number;
            limitPrice?: number;
        };
        const account = mockAccounts.find((a) => a.broker === body.broker);
        if (!account)
            return HttpResponse.json({ error: '설정되지 않은 계좌입니다.' }, { status: 400 });
        const price = mockQuotePrice(body.symbol);
        const record = {
            id: genId(),
            ...body,
            limitPrice: body.limitPrice == null ? null : String(body.limitPrice),
            rejectReason: null,
            createdAt: new Date().toISOString(),
        };
        // 바로 체결될 수 없는 지정가는 대기한다.
        if (
            body.limitPrice != null &&
            (body.side === 'buy' ? body.limitPrice < price : body.limitPrice > price)
        ) {
            const order = {
                ...record,
                status: 'pending',
                filledQuantity: 0,
                filledPrice: null,
                resolvedAt: null,
            };
            mockManualOrders.unshift(order);
            return HttpResponse.json({ order });
        }
        let holding = account.holdings.find((h) => h.symbol === body.symbol);
        if (body.side === 'sell') {
            const sellable = holding?.manualQuantity ?? 0;
            if (body.quantity > sellable) {
                return HttpResponse.json(
                    { error: `${body.symbol}은(는) ${sellable}주까지 팔 수 있습니다.` },
                    { status: 409 },
                );
            }
            holding!.quantity -= body.quantity;
            holding!.manualQuantity -= body.quantity;
            account.cash += price * body.quantity;
            account.holdings = account.holdings.filter((h) => h.quantity > 0);
        } else {
            if (price * body.quantity > account.cash) {
                return HttpResponse.json({ error: '현금이 모자랍니다.' }, { status: 409 });
            }
            if (!holding) {
                holding = {
                    symbol: body.symbol,
                    quantity: 0,
                    avgPrice: price,
                    currentPrice: price,
                    botQuantity: 0,
                    manualQuantity: 0,
                };
                account.holdings.push(holding);
            }
            holding.avgPrice =
                (holding.avgPrice * holding.quantity + price * body.quantity) /
                (holding.quantity + body.quantity);
            holding.quantity += body.quantity;
            holding.manualQuantity += body.quantity;
            account.cash -= price * body.quantity;
        }
        const order = {
            ...record,
            status: 'filled',
            filledQuantity: body.quantity,
            filledPrice: String(price),
            resolvedAt: record.createdAt,
        };
        mockManualOrders.unshift(order);
        return HttpResponse.json({ order });
    }),

    // Search
    // Search — passthrough to Vite dev middleware (which calls real FMP API)
    http.get('/api/search', () => passthrough()),
];
