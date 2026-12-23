import { UnknownOutcomeError } from '../types.js';
import { TossApiError } from './client.js';

/**
 * 주문을 고치거나 취소하는 요청의 실패: 거절이면 그대로, 접수됐는지 모르면 `UnknownOutcomeError`로 던진다. 4xx는 읽고 거절한 것이다.
 * 다음은 우리 요청이 적용됐을 수 있다: 408, 처리 중(`request-in-progress`), 그것을 다시 보냈을 때의 "이미 정정 · 취소된 주문"(앞의
 * 요청이 한 것일 수 있다).
 */
export function unlessRefused(err: unknown): never {
    const refused =
        err instanceof TossApiError &&
        err.status >= 400 &&
        err.status < 500 &&
        err.status !== 408 &&
        !['request-in-progress', 'already-modified', 'already-canceled'].includes(err.code);
    if (refused) throw err;
    throw new UnknownOutcomeError(err instanceof Error ? err.message : String(err));
}
