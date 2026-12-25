import { acquireLock, releaseLock } from '../lock.js';
import { Redis } from '@upstash/redis';
import type { OAuth2TokenResponse } from './types.js';
import { delay, getTradingRedis } from './_util.js';

const EXPIRY_MARGIN_S = 60;
const ISSUE_TIMEOUT_MS = 10_000;
const LOCK_TTL_S = 15; // > ISSUE_TIMEOUT_MS(10s) + 캐시 쓰기 여유
const POLL_INTERVAL_MS = 250;
const MAX_WAIT_MS = 25_000; // > LOCK_TTL_S: 락 보유자가 죽어도 TTL 만료 후 재획득 가능

export interface TokenManagerConfig {
    /** 오류 메시지에 쓰는 브로커 이름 (예: `Toss`). */
    name: string;
    /** Redis 키·로그 접두어 (예: `toss` → `toss:oauth:token`). */
    prefix: string;
    /** 호출 시점에 읽는다 — env가 없으면 여기서 throw한다. */
    tokenUrl: () => string;
    idEnv: string;
    secretEnv: string;
    scope?: string;
}

/**
 * OAuth2 `client_credentials` 토큰 수명 관리 — Redis 캐시 + 분산 재발급 락. 브로커마다 하나씩 만든다.
 */
export function createTokenManager(cfg: TokenManagerConfig) {
    const REDIS_TOKEN_KEY = `${cfg.prefix}:oauth:token`;
    const REFRESH_LOCK_KEY = `${cfg.prefix}:oauth:refresh`;

    let _redisWarnedOnce = false;
    function getRedis(): Redis | null {
        const r = getTradingRedis();
        if (!r) {
            if (!_redisWarnedOnce) {
                _redisWarnedOnce = true;
                console.warn(
                    `[${cfg.prefix}-token] Redis not configured: token cache + refresh lock disabled; not safe for production (token re-issue storms).`,
                );
            }
            return null;
        }
        return r;
    }

    async function issueToken(): Promise<{ token: string; ttl: number }> {
        const clientId = process.env[cfg.idEnv];
        const clientSecret = process.env[cfg.secretEnv];
        if (!clientId || !clientSecret) {
            throw new Error(`${cfg.idEnv} and ${cfg.secretEnv} are required`);
        }
        const body = new URLSearchParams({
            grant_type: 'client_credentials',
            client_id: clientId,
            client_secret: clientSecret,
            ...(cfg.scope ? { scope: cfg.scope } : {}),
        });
        const res = await fetch(cfg.tokenUrl(), {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: body.toString(),
            signal: AbortSignal.timeout(ISSUE_TIMEOUT_MS),
        });
        if (!res.ok) {
            const text = await res.text();
            let detail = `status ${res.status}`;
            try {
                const j = JSON.parse(text) as { error?: string; error_description?: string };
                if (j.error) detail = `${res.status} ${j.error}`; // OAuth2 표준 error code만 노출 (본문 원문 비노출)
            } catch {
                /* non-JSON body — keep status only */
            }
            throw new Error(`${cfg.name} OAuth2 token issue failed: ${detail}`);
        }
        const json = (await res.json()) as OAuth2TokenResponse;
        // 메리츠는 스펙상 문자열이라 숫자 문자열도 받는다.
        const parsed = Number(json.expires_in);
        const expiresIn = Number.isFinite(parsed) && parsed > 0 ? parsed : 3600; // 누락/비정상 시 1h — 24h로 잡으면 이미 죽은 토큰을 종일 캐시한다
        // (매 호출이 401 → forceRefreshToken으로 자가치유되지만, 그 사이
        //  모든 주문이 한 번씩 실패 경로를 탄다)
        return { token: json.access_token, ttl: Math.max(1, expiresIn - EXPIRY_MARGIN_S) };
    }

    async function cacheToken(token: string, ttl: number): Promise<void> {
        const r = getRedis();
        if (r) await r.set(REDIS_TOKEN_KEY, token, { ex: ttl });
    }

    // dev(Redis 미설정): 프로세스 로컬 캐시로 재발급 storm 방지 (토스는 재발급 시 이전 토큰 무효화)
    let devToken: { token: string; expiresAt: number } | null = null;
    let issuing: Promise<string> | null = null;
    async function issueDevToken(): Promise<string> {
        if (devToken && devToken.expiresAt > Date.now()) return devToken.token;
        // 함께 나간 조회 둘이 각자 발급하면 앞의 토큰이 무효가 된다.
        issuing ??= issueToken()
            .then(({ token, ttl }) => {
                devToken = { token, expiresAt: Date.now() + ttl * 1000 };
                return token;
            })
            .finally(() => {
                issuing = null;
            });
        return issuing;
    }

    // 항상 락 안에서만 발급한다(언락 발급 금지 — one-token-per-client 불변식).
    // allowReuse=true 이면, 다른 인스턴스가 이미 캐시한 (staleToken 과 다른) 토큰을 재사용한다.
    async function issueUnderLock(
        r: Redis,
        staleToken: string | undefined,
        allowReuse: boolean,
    ): Promise<string> {
        const deadline = Date.now() + MAX_WAIT_MS;
        for (;;) {
            const lockToken = await acquireLock(REFRESH_LOCK_KEY, LOCK_TTL_S);
            if (lockToken) {
                try {
                    if (allowReuse) {
                        const fresh = await r.get<string>(REDIS_TOKEN_KEY);
                        if (fresh && fresh !== staleToken) return fresh; // 락 대기 중 다른 인스턴스가 발급함
                    }
                    const { token, ttl } = await issueToken();
                    await cacheToken(token, ttl);
                    return token;
                } finally {
                    await releaseLock(REFRESH_LOCK_KEY, lockToken);
                }
            }
            // 다른 인스턴스가 발급 중 — 캐시에 토큰이 올라오면 재사용
            if (allowReuse) {
                const cached = await r.get<string>(REDIS_TOKEN_KEY);
                if (cached && cached !== staleToken) return cached;
            }
            if (Date.now() >= deadline) {
                throw new Error(`${cfg.name} token refresh timed out waiting for lock`);
            }
            await delay(POLL_INTERVAL_MS);
        }
    }

    async function getAccessToken(): Promise<string> {
        const r = getRedis();
        if (!r) return issueDevToken();
        const cached = await r.get<string>(REDIS_TOKEN_KEY);
        if (cached) return cached;
        return issueUnderLock(r, undefined, true);
    }

    // staleToken: 401 을 유발한(무효화된) 토큰. 전달 시 그 토큰과 다른 캐시 값은 재사용(stampede 방지),
    // 같으면 새로 발급. 미전달 시 무조건 재발급(allowReuse=false).
    async function forceRefreshToken(staleToken?: string): Promise<string> {
        const r = getRedis();
        if (!r) {
            devToken = null;
            return issueDevToken();
        }
        return issueUnderLock(r, staleToken, staleToken !== undefined);
    }

    return { getAccessToken, forceRefreshToken };
}
