/** 분석 유형·신호의 표시 이름 — 분석 화면과 매매 화면이 같이 쓴다. */

export function typeLabel(type: string): string {
    switch (type) {
        case 'technical':
            return '기술적 (일봉)';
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
