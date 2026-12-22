import { createTokenManager } from '../oauth-token.js';

/**
 * REST 기본 주소. 스펙(2026-12-22)에는 웹소켓 주소만 있고 REST 도메인은 비어 있어서 기본값을 두지 않는다 —
 * 추측한 주소로 주문을 보내느니 설정이 없다고 말하는 편이 낫다.
 */
export function meritzBaseUrl(): string {
    const url = process.env.MERITZ_BASE_URL;
    if (!url) throw new Error('MERITZ_BASE_URL is required');
    return url.replace(/\/+$/, '');
}

export const { getAccessToken, forceRefreshToken } = createTokenManager({
    name: 'Meritz',
    prefix: 'meritz',
    tokenUrl: () => `${meritzBaseUrl()}/oauth2/token`,
    idEnv: 'MERITZ_APP_KEY',
    secretEnv: 'MERITZ_SECRET_KEY',
    scope: 'login',
});
