import { meritzFetch, meritzList } from './client.js';
import { parseDecimal } from '../../validation.js';
import type { TossHolding } from '../types.js';

/** 해외주식시장거래구분코드 — 미국. */
export const US_MARKET = '01';
/** 잔고구분코드 — 일반. 소수(`2`)·대출(`3`) 잔고는 정수 주 시장가 주문으로 팔 수 없어 보지 않는다. */
const BALANCE_NORMAL = '1';
/** 해외장운영구분코드 — "시장이 닫혀 있는 동안". */
const MARKET_CLOSED = '012';
/** 해외장운영구분코드 — "정규장 개시". */
const MARKET_OPEN = '004';

interface HoldingRaw {
    rmnd_clcd?: string;
    ovrs_stck_mrkt_tr_cls_code?: string;
    crcd?: string;
    ovrs_stck_symb_iscd?: string;
    rmnd_dqty?: string;
    seln_able_dqty?: string;
    avrg_unpr?: string;
    psnt_prc?: string;
    vltn_prls_camt?: string;
    ovrs_exch_vndr_idno?: string;
}

/**
 * 일반 잔고 행. 구분·종목을 못 읽는 행이 하나라도 있으면 throw한다 — 조용히 걸러 내면 그 종목이
 * "보유 없음"(매도 가능 0)으로 읽혀 청산이 건너뛰어진다. 못 읽은 것은 0이 아니다.
 */
async function normalHoldingRows(): Promise<HoldingRaw[]> {
    const rows = await meritzList<HoldingRaw>('/accounts/v1/me/overseas/holdings');
    if (rows.some((r) => !r.rmnd_clcd || !r.ovrs_stck_symb_iscd)) {
        throw new Error(
            'Meritz holdings: unreadable row (rmnd_clcd / ovrs_stck_symb_iscd missing)',
        );
    }
    return rows.filter((r) => r.rmnd_clcd === BALANCE_NORMAL);
}

const sameSymbol = (r: HoldingRaw, symbol: string) =>
    r.ovrs_stck_symb_iscd!.toUpperCase() === symbol.toUpperCase();

/** 보유 종목의 주문용 거래소 벤더 코드. 매도 주문이 시세 조회 없이 거래소를 알 수 있게 한다. */
export async function holdingExchange(symbol: string): Promise<string | undefined> {
    const code = (await normalHoldingRows()).find((r) =>
        sameSymbol(r, symbol),
    )?.ovrs_exch_vndr_idno;
    return code && /^\d{4,6}$/.test(code) ? code : undefined;
}

export async function getHoldings(): Promise<TossHolding[]> {
    return (await normalHoldingRows()).map((r) => ({
        symbol: r.ovrs_stck_symb_iscd!,
        quantity: parseDecimal(r.rmnd_dqty, 0),
        avgPrice: parseDecimal(r.avrg_unpr, 0),
        currentPrice: parseDecimal(r.psnt_prc, 0),
        pnl: parseDecimal(r.vltn_prls_camt, 0),
        marketCountry:
            r.ovrs_stck_mrkt_tr_cls_code === US_MARKET
                ? 'US'
                : (r.ovrs_stck_mrkt_tr_cls_code ?? ''),
        currency: r.crcd ?? '',
    }));
}

/**
 * 주문 통화 기준 주문가능금액. **읽을 수 없으면 throw한다 — 0이 아니다**(토스 구현체와 같은 계약).
 * 응답은 정상인데 그 통화 행이 없으면 그 통화 예수금이 없는 것이므로 0이다.
 *
 * 통합증거금 기준(`intg_marg_iqry_yn=Y`)으로 묻지 않는다 — 원화 예수금까지 달러 매수 여력으로 잡히면
 * 봇의 총자산(칸 크기·일일 손실 한도)에 봇 몫이 아닌 돈이 섞인다.
 */
export async function getBuyingPower(currency: 'USD' | 'KRW'): Promise<number> {
    const rows = await meritzList<{ crcd?: string; oder_crnc_oder_able_camt?: string }>(
        '/trading/v1/overseas/orders/estimate',
        { intg_marg_iqry_yn: 'N' },
    );
    const row = rows.find((r) => r.crcd === currency);
    if (!row) return 0;
    const parsed = parseDecimal(row.oder_crnc_oder_able_camt, NaN);
    if (!Number.isFinite(parsed) || parsed < 0) {
        throw new Error(
            `Meritz estimate: unreadable oder_crnc_oder_able_camt (${String(row.oder_crnc_oder_able_camt)})`,
        );
    }
    return parsed;
}

/**
 * 매도 가능 수량. 메리츠에는 종목별 조회가 없어 잔고에서 읽는다. **읽을 수 없으면 `null`이다 — 0이 아니다**
 * (호출부가 가드를 끄고 청산을 그대로 낸다). 잔고를 전부 읽었는데 종목이 없으면 팔 주식이 없는 것이라 0이다.
 * 조회 실패·못 읽는 행은 throw다 — 호출부가 `null`로 받는다.
 */
export async function getSellableQuantity(symbol: string): Promise<number | null> {
    const row = (await normalHoldingRows()).find((r) => sameSymbol(r, symbol));
    if (!row) return 0;
    if (row.seln_able_dqty == null) return null;
    const parsed = parseDecimal(row.seln_able_dqty, NaN);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

/**
 * 미국 시장이 **지금** 열려 있는가. 메리츠 장운영 조회는 날짜를 받지 않고 현재 상태만 준다 — `etDate`는
 * 쓰지 않는다. execute는 ET 시계로 정규장 시간일 때만 이 함수를 부르므로, 그 시간에 닫혀 있으면 휴장이다.
 *
 * 닫힘은 스펙이 문서화한 두 신호뿐이다: 코드 `012`, 또는 개시·종료 시각이 모두 `0000`. 문서화된 개장 코드
 * (`004`)는 시각과 무관하게 열림이고, 그 밖의 모르는 코드도 열림이다 — 스펙이 "목록에 없는 값을 오류로 다루지
 * 말라"고 하고, 휴장으로 잘못 읽으면 그 틱의 손절까지 건너뛴다(열림으로 잘못 읽으면 브로커가 주문을 거부할 뿐이다).
 */
export async function isUsMarketOpen(_etDate: string): Promise<boolean> {
    const env = await meritzFetch<{
        ovrs_mkop_cls_code?: string;
        mrkt_begn_time?: string;
        mrkt_fin_time?: string;
    }>('GET', '/reference/v1/overseas/market-hours', {
        query: { ovrs_stck_mrkt_tr_cls_code: US_MARKET },
    });
    const code = env.data?.ovrs_mkop_cls_code;
    if (!code) throw new Error(`Meritz market-hours: no status (rsp_cd ${String(env.rsp_cd)})`);
    if (code === MARKET_OPEN) return true;
    const noHours = env.data?.mrkt_begn_time === '0000' && env.data?.mrkt_fin_time === '0000';
    return code !== MARKET_CLOSED && !noHours;
}
