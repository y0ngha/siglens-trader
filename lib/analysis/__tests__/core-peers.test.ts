// @vitest-environment node
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const read = (path: string) => JSON.parse(readFileSync(path, 'utf8')) as Record<string, never>;
const core = read('node_modules/@y0ngha/siglens-core/package.json');
const app = read('package.json');

/**
 * siglens-core 3.x는 LLM SDK를 선택적 peer로 둔다. 빠져 있어도 설치, 타입 검사, 테스트가 모두 통과하고 **분석을 돌리는
 * 순간에만** `MissingSdkError`로 실패한다. 설정 화면이 모든 제공자의 모델을 고르게 하므로 전부 있어야 한다.
 */
describe('siglens-core의 선택적 peer', () => {
    it.each(Object.keys(core.peerDependencies))(
        '%s가 dependencies에 있고 불러올 수 있다',
        (name) => {
            expect(Object.keys(app.dependencies)).toContain(name);
            expect(() => require.resolve(name)).not.toThrow();
        },
    );
});
