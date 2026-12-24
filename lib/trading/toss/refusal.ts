import { UnknownOutcomeError } from '../types.js';
import { TossApiError } from './client.js';

/**
 * 주문을 고치거나 취소하는 요청의 실패: 거절이면 그대로, 접수됐는지 모르면 `UnknownOutcomeError`로 던진다. 4xx는 읽고 거절한 것이다.
 * 다음은 우리 요청이 적용됐을 수 있다: 408, 처리 중(`request-in-progress`), 그것을 다시 보냈을 때의 "이미 정정 · 취소된 주문"이나 호출
 * 한도(앞의 요청이 됐을 수 있다). 처음 보낸 요청에 바로 "이미 취소됐다"고 하면 우리가 한 것이 아니다: 토스 앱에서 거둔 것이다.
 */
export function unlessRefused(err: unknown): never {
    const isOurs = (e: TossApiError) =>
        e.code === 'request-in-progress' ||
        (e.mayHaveRun &&
            (e.status === 429 || ['already-modified', 'already-canceled'].includes(e.code)));
    const refused =
        err instanceof TossApiError &&
        err.status >= 400 &&
        err.status < 500 &&
        err.status !== 408 &&
        !isOurs(err);
    if (refused) throw err;
    throw new UnknownOutcomeError(err instanceof Error ? err.message : String(err));
}
