import type { Timeframe } from '@y0ngha/siglens-core';

/**
 * 시간축별로 받아 올 달력 일수. 일봉은 200일선을 그리려면 화면에 보이는 봉보다 200봉이 더 필요하다(달력 500일이면
 * 약 345거래일). 분봉은 FMP가 요청 하나에 주는 기간이 짧아(5분봉은 달력 10일) 그 안에서 받는다. 봉이 모자라면
 * 긴 이동평균선의 앞쪽이 비어 있을 뿐이다. 주봉은 주는 곳이 없어 일봉을 받아 core가 묶는다(5년 = 약 260주).
 */
export const CHART_TIMEFRAMES: Record<Timeframe, number> = {
    '5Min': 10,
    '15Min': 30,
    '30Min': 60,
    '1Hour': 120,
    '4Hour': 365,
    '1Day': 500,
    '1Week': 1830,
};

/**
 * 시간외까지 보고 한 분석을 저장하는 시간축 이름. 이름부터 다르므로 정규장 분석을 찾는 곳(봇의 리뷰, 정규장 화면, 다음 분석이 참고하는
 * 지난 분석)이 모르고 집지 않는다.
 */
export const analysisTimeframe = (timeframe: Timeframe, extended: boolean): string =>
    extended ? `${timeframe}+ext` : timeframe;
