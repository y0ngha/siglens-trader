import { getAccessToken, forceRefreshToken, meritzBaseUrl } from './token.js';
import { delay } from '../_util.js';

const FETCH_TIMEOUT_MS = 10_000;
const MAX_RETRIES = 2; // 첫 시도 외 추가 재시도 횟수 (총 3회 fetch)
const BASE_DELAY_MS = 1000;
/** 초당 호출 한도 초과 — 게이트웨이가 요청을 처리하지 않았다는 뜻이라 POST도 다시 보낼 수 있다. */
export const RATE_LIMIT = 'EGW00200';
/** 게이트웨이 오류를 토큰 문제로 보고 재발급해 보는 최소 간격 — 토큰과 무관한 오류가 재발급 폭주로 번지지 않게. */
const GATEWAY_REFRESH_INTERVAL_MS = 10 * 60_000;
let lastGatewayRefreshAt = 0;
/** "조회할 자료 없음" — 오류가 아니라 0건이다. */
export const NO_DATA = '5820';
const LIST_MAX_PAGES = 10; // 한 페이지 30건

/** `code`는 응답 본문의 `rsp_cd`. 본문에 `rsp_cd`가 없으면(게이트웨이·인프라 장애) `http-{status}`. */
export class MeritzApiError extends Error {
    constructor(
        public code: string,
        message: string,
        public status: number,
    ) {
        super(message);
        this.name = 'MeritzApiError';
    }
}

/** 메리츠 응답 봉투. 성공 코드는 API마다 다르다(주문 `0001`, 조회 `5766`·`5762`, 시세 `0000`). */
export interface MeritzEnvelope<T> {
    data?: T;
    rsp_cd?: string;
    rsp_msg?: string;
    rsp_sub_msg?: string;
    tr_cont?: string;
    tr_cont_key?: string;
}

interface MeritzFetchOptions {
    query?: Record<string, string>;
    body?: unknown;
}

/** 12자리 MAC. 스펙: 헤더가 없으면 요청이 거부된다. 구분자(`:`·`-`)는 떼고 보낸다. */
function macAddress(): string {
    const mac = (process.env.MERITZ_MAC_ADDRESS ?? '').replace(/[^0-9a-fA-F]/g, '');
    if (mac.length !== 12) throw new Error('MERITZ_MAC_ADDRESS is required (12 hex digits)');
    return mac;
}

function parseError(status: number, text: string): MeritzApiError {
    try {
        const json = JSON.parse(text) as MeritzEnvelope<unknown>;
        if (typeof json.rsp_cd === 'string' && json.rsp_cd) {
            const message = [json.rsp_msg, json.rsp_sub_msg].filter(Boolean).join(' — ');
            return new MeritzApiError(json.rsp_cd, message || text, status);
        }
    } catch {
        /* non-JSON body — 아래 http-{status}로 */
    }
    return new MeritzApiError(`http-${status}`, text, status);
}

/**
 * 메리츠 REST 호출. 봉투째로 돌려준다(연속조회 키가 봉투에 있다).
 *
 * 메리츠는 **오류를 종류와 무관하게 HTTP 500으로** 내려준다. 그래서 5xx를 통째로 재시도할 수 없다 —
 * 본문에 `rsp_cd`가 있으면 서버가 요청을 읽고 거절한 것(재시도 무의미)이고, 없으면 인프라 장애다.
 * 주문 POST에는 **멱등 키가 없으므로** 인프라 장애에도 다시 보내지 않는다: 첫 요청이 접수됐다면 중복 주문이다.
 */
export async function meritzFetch<T>(
    method: 'GET' | 'POST',
    path: string,
    opts: MeritzFetchOptions = {},
): Promise<MeritzEnvelope<T>> {
    let url = `${meritzBaseUrl()}${path}`;
    if (opts.query) {
        // 연속조회 키는 뒤에 공백이 붙어 온다 — `+`가 아니라 `%20`으로 보낸다(스펙: URL 인코딩해 그대로).
        url += `?${Object.entries(opts.query)
            .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
            .join('&')}`;
    }
    const mac = macAddress();
    let triedRefresh = false;

    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
        const token = await getAccessToken();
        const headers: Record<string, string> = {
            authorization: `Bearer ${token}`,
            mac_address: mac,
        };
        if (opts.body != null) headers['content-type'] = 'application/json; charset=utf-8';

        const httpRes = await fetch(url, {
            method,
            headers,
            body: opts.body != null ? JSON.stringify(opts.body) : undefined,
            signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        });

        if (httpRes.ok) return (await httpRes.json()) as MeritzEnvelope<T>;

        const err = parseError(httpRes.status, await httpRes.text());
        if (err.code === NO_DATA) return { rsp_cd: NO_DATA, rsp_msg: err.message };

        // 401 → 실패한 토큰을 넘겨 강제 재발급 후 1회 재시도 (재시도 예산을 쓰지 않는다).
        // 메리츠는 오류를 전부 500으로 주고 스펙에 REST 토큰 오류 코드가 없다 — 죽은 토큰이 401이 아니라
        // 게이트웨이 코드(EGW…)로 올 수 있어서, **GET에 한해** 10분에 한 번 재발급해 본다. 캐시된 죽은 토큰을
        // 그대로 두면 TTL(최대 7일) 동안 모든 주문이 거절돼 청산이 막힌다. POST는 다시 보내지 않는다:
        // 게이트웨이 오류가 주문을 넘긴 뒤의 것이면 중복 주문이 된다 — 매 틱 앞서는 조회가 토큰을 고친다.
        const gatewayGuess =
            method === 'GET' &&
            err.code.startsWith('EGW') &&
            err.code !== RATE_LIMIT &&
            Date.now() - lastGatewayRefreshAt > GATEWAY_REFRESH_INTERVAL_MS;
        if ((httpRes.status === 401 || gatewayGuess) && !triedRefresh) {
            triedRefresh = true;
            if (httpRes.status !== 401) lastGatewayRefreshAt = Date.now();
            await forceRefreshToken(token);
            attempt--;
            continue;
        }

        if ((err.code === RATE_LIMIT || httpRes.status === 429) && attempt < MAX_RETRIES) {
            await delay(BASE_DELAY_MS);
            continue;
        }

        const infraFailure = httpRes.status >= 500 && err.code.startsWith('http-');
        if (method === 'GET' && infraFailure && attempt < MAX_RETRIES) {
            await delay(BASE_DELAY_MS * Math.pow(2, attempt));
            continue;
        }

        throw err;
    }

    /* c8 ignore next 2 — defensive fallback: all retry paths throw before loop exits */
    throw new MeritzApiError('exhausted', `Meritz API ${method} ${path} failed`, 0);
}

/**
 * 배열 응답을 연속조회(`tr_cont` / `tr_cont_key`)로 끝까지 모은다. 잘린 목록은 실패다 —
 * 다 못 본 채로 "없다"고 답하면 호출부가 주문을 종료 처리하거나 보유를 0으로 읽는다.
 */
export async function meritzList<T>(
    path: string,
    query: Record<string, string> = {},
): Promise<T[]> {
    const out: T[] = [];
    let key: string | undefined;
    for (let page = 0; ; page++) {
        if (page >= LIST_MAX_PAGES) throw new Error(`Meritz ${path}: too many pages`);
        const env = await meritzFetch<T[]>('GET', path, {
            query: { ...query, ...(key ? { tr_cont: '1', tr_cont_key: key } : {}) },
        });
        if (Array.isArray(env.data)) out.push(...env.data);
        else if (env.rsp_cd !== NO_DATA) {
            throw new Error(`Meritz ${path}: unexpected response (rsp_cd ${String(env.rsp_cd)})`);
        }
        if (env.tr_cont !== '1') return out;
        if (!env.tr_cont_key) throw new Error(`Meritz ${path}: more pages but no tr_cont_key`);
        key = env.tr_cont_key;
    }
}
