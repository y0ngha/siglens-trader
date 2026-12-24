import { isUnknown } from '@/lib/trade';

/** 아직 결말을 모르는 요청의 내용과 번호. 창을 닫으면 화면의 상태는 사라지므로 화면이 아니라 여기 둔다. */
const waiting = new Map<string, string>();

/**
 * 같은 내용의 요청에는 결말을 알 때까지 같은 번호를 쓴다. 답을 받지 못해 다시 눌러도, 그사이 창을 닫았다 열어도, 서버는 한 번만
 * 낸다. 결말을 안 뒤의 같은 내용은 새 요청이다.
 *
 * `asked`는 **사람이 적은 것**이다. 시세에서 계산한 가격을 넣으면 다시 누를 때마다 다른 요청이 되어 두 번 걸린다.
 */
export async function once<T>(asked: object, send: (requestId: string) => Promise<T>): Promise<T> {
    const key = JSON.stringify(asked);
    const requestId = waiting.get(key) ?? crypto.randomUUID();
    waiting.set(key, requestId);
    try {
        const answer = await send(requestId);
        waiting.delete(key);
        return answer;
    } catch (err) {
        if (!isUnknown(err)) waiting.delete(key);
        throw err;
    }
}
