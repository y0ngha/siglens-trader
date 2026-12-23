import userEvent, { type UserEvent } from '@testing-library/user-event';
import { vi } from 'vitest';

/**
 * 사람이 누르는 속도의 사용자. 두 번 누르는 버튼(`useConfirm`)은 방금 나타난 누름과 너무 빠른 두 번째 누름을 받지 않으므로,
 * 누를 때마다 시계(`Date`)를 1초 흘린다. 쓰는 파일은 `afterEach`에서 `vi.useRealTimers()`를 부른다.
 */
export function humanUser(options?: Parameters<typeof userEvent.setup>[0]): UserEvent {
    const user = userEvent.setup(options);
    const click = user.click.bind(user);
    return Object.assign(user, {
        click: (element: Element) => {
            vi.setSystemTime(Date.now() + 1000);
            return click(element);
        },
    });
}
