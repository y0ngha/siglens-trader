import { CHART_TIMEFRAMES } from './api';

/** 분석 유형·신호의 표시 이름 — 분석 화면과 매매 화면이 같이 쓴다. */

/** 저장된 시간축의 이름. 정규장 밖까지 본 분석은 시간축 뒤에 `+ext`가 붙어 있다. */
function timeframeLabel(stored: string): string {
    const [timeframe, extended] = stored.split('+');
    const name = CHART_TIMEFRAMES.find(([value]) => value === timeframe)?.[1];
    return (name ? `${name}봉` : timeframe) + (extended ? ', 시간외 포함' : '');
}

export function typeLabel(type: string, timeframe = '1Day'): string {
    switch (type) {
        case 'technical':
            return `기술적 (${timeframeLabel(timeframe)})`;
        case 'news':
            return '뉴스';
        case 'fundamental':
            return '펀더멘털';
        default:
            // 구 타입(options·congress·trade_gate 등)은 원문 그대로 보여준다.
            return type;
    }
}

export function signalVariant(signal: string): 'green' | 'red' | 'neutral' {
    if (signal === 'bullish') return 'green';
    if (signal === 'bearish') return 'red';
    return 'neutral';
}

export function signalLabel(signal: string): string {
    switch (signal) {
        case 'bullish':
            return '강세';
        case 'bearish':
            return '약세';
        case 'neutral':
            return '중립';
        default:
            return signal;
    }
}
