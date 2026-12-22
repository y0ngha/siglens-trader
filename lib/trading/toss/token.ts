import { createTokenManager } from '../oauth-token.js';

export const { getAccessToken, forceRefreshToken } = createTokenManager({
    name: 'Toss',
    prefix: 'toss',
    tokenUrl: () => 'https://openapi.tossinvest.com/oauth2/token',
    idEnv: 'TOSS_APP_KEY',
    secretEnv: 'TOSS_SECRET_KEY',
});
