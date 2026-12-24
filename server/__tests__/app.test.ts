// @vitest-environment node
import { describe, it, expect, afterEach } from 'vitest';
import { existsSync, readdirSync } from 'node:fs';
import { app, CRON_JOBS, startCron } from '../app.js';

describe('CRON_JOBS', () => {
    it('keeps the 6 cron schedules (UTC): no hourly analysis crons', () => {
        expect(CRON_JOBS.map((j) => [j.name, j.schedule])).toEqual([
            // 5분마다 호출하고 실제 실행 여부는 핸들러의 `execute_interval_min` 게이트가 정한다.
            ['execute', '2-59/5 13-21 * * 1-5'],
            ['reconcile', '*/10 13-21 * * 1-5'],
            // Hourly, every day (Friday-night events must reach the operator on Saturday morning).
            // The delivery hour is `digest_hour_kst`, so the handler gates itself.
            ['digest', '0 * * * *'],
            // 판단 창(ET 15:40, 반일장 12:40) 이후를 덮는다.
            ['review', '*/10 16-21 * * 1-5'],
            // 조건 주문 감시 — 정규장 중 1분마다.
            ['conditions', '* 13-21 * * 1-5'],
            // 예약을 증권사에 걸어 두는 일. 증권사가 멈춰도 위의 손절 감시가 늦어지지 않게 따로 돈다.
            ['resting', '* 13-21 * * 1-5'],
        ]);
    });

    it('wires a handler function for each job', () => {
        for (const j of CRON_JOBS) expect(typeof j.handler).toBe('function');
    });

    it('node-cron이 파싱할 수 있는 표현식만 등록한다', async () => {
        // `7-59/5` 같은 step 표현식은 스케줄러가 받아주지 않으면 등록 시점에 터진다.
        const cron = (await import('node-cron')).default;
        for (const j of CRON_JOBS) expect(cron.validate(j.schedule)).toBe(true);
    });
});

describe('startCron', () => {
    const originalSecret = process.env.CRON_SECRET;
    const originalEnv = process.env.NODE_ENV;

    afterEach(() => {
        if (originalSecret === undefined) delete process.env.CRON_SECRET;
        else process.env.CRON_SECRET = originalSecret;
        process.env.NODE_ENV = originalEnv;
    });

    it('프로덕션에서 CRON_SECRET이 없으면 부팅을 실패시킨다', () => {
        // 종전에는 경고만 남기고 빈 배열을 돌려줬다 — 매매·정산·분석 크론이 하나도 돌지
        // 않는데 헬스체크는 200이라 배포가 성공으로 기록되고, 침묵을 감시하는 cron-health는
        // digest 크론이 돌아야 동작하므로 경보도 없다.
        delete process.env.CRON_SECRET;
        process.env.NODE_ENV = 'production';

        expect(() => startCron()).toThrow(/CRON_SECRET/);
    });

    it('계좌를 건드리는 크론은 계좌마다 따로 틱을 건다. 느린 계좌가 다른 계좌의 틱을 버리지 않는다', () => {
        expect(CRON_JOBS.filter((j) => j.perAccount).map((j) => j.name)).toEqual([
            'execute',
            'reconcile',
            'conditions',
            'resting',
        ]);
        process.env.CRON_SECRET = 'test-secret';
        const originalBroker = process.env.BROKER;
        try {
            delete process.env.BROKER;
            const single = startCron();
            process.env.BROKER = 'toss,meritz';
            const dual = startCron();
            for (const task of [...single, ...dual]) void task.stop();
            expect(single).toHaveLength(CRON_JOBS.length);
            expect(dual).toHaveLength(CRON_JOBS.length + 4);
        } finally {
            if (originalBroker === undefined) delete process.env.BROKER;
            else process.env.BROKER = originalBroker;
        }
    });

    it('개발 환경에서는 경고만 남기고 진행한다', () => {
        delete process.env.CRON_SECRET;
        process.env.NODE_ENV = 'test';

        expect(startCron()).toEqual([]);
    });
});

describe('app routing', () => {
    it('serves GET /api/health', async () => {
        const res = await app.request('/api/health');
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({ status: expect.any(String) });
    });

    it('stamps X-Robots-Tag noindex on responses', async () => {
        const res = await app.request('/api/health');
        expect(res.headers.get('X-Robots-Tag')).toBe('noindex, nofollow');
    });

    it('404s unknown /api paths instead of falling back to the SPA', async () => {
        expect((await app.request('/api/nope')).status).toBe(404);
    });

    it('worst: api/의 모든 핸들러가 등록돼 있다. 등록을 빠뜨린 파일은 테스트가 다 통과해도 운영에서 404다', async () => {
        const root = new URL('../../api/', import.meta.url);
        const files = readdirSync(root, { recursive: true, encoding: 'utf-8' }).filter(
            (f) => f.endsWith('.ts') && !/(^|\/)(_|__tests__)/.test(f),
        );
        expect(files.length).toBeGreaterThan(20);
        for (const file of files) {
            const path = `/api/${file.replace(/\.ts$/, '').replace(/\[\w+\]/g, '1')}`;
            const handlers = (await import(new URL(file, root).href)) as Record<string, unknown>;
            for (const method of ['GET', 'POST'].filter((m) => typeof handlers[m] === 'function')) {
                const { status } = await app.request(path, { method });
                expect(status, `${method} ${path}`).not.toBe(404);
            }
        }
    }, 30_000);

    it('routes dynamic segments to their handler (403 auth, not 404)', async () => {
        // Handlers parse the id out of their own request URL, so the path must survive forwarding.
        expect((await app.request('/api/approve/123', { method: 'POST' })).status).toBe(403);
        expect((await app.request('/api/positions/45/close', { method: 'POST' })).status).toBe(403);
    });

    it('mounts cron endpoints behind the CRON_SECRET gate (401, not 404)', async () => {
        // No CRON_SECRET in the test env → the handler's own auth rejects with 401,
        // which also proves the route is registered (a missing route would 404).
        const res = await app.request('/api/cron/review');
        expect(res.status).toBe(401);
    });
});

describe('정적 자산 서빙: 청크 로드 실패 방지', () => {
    /**
     * 프로덕션 사고 재현: 배포 후 옛 문서를 든 탭이 사라진 청크를 요청하면, SPA 폴백이
     * `index.html`을 200 + `text/html`로 돌려줬다. 브라우저는 JS를 기대했으므로
     * "Failed to fetch dynamically imported module"로 실패했고, 원인이 "청크 없음"이
     * 아니라 "모듈 파싱 실패"로 위장됐다. 게다가 Cloudflare가 그 HTML 응답을 4시간
     * 캐시해(`max-age=14400`) 재배포로도 낫지 않았다.
     */
    it('없는 해시 자산은 404다. index.html로 폴백하지 않는다', async () => {
        const res = await app.request('/assets/Status-DOESNOTEXIST.js');

        expect(res.status).toBe(404);
        // 200 + text/html이면 브라우저가 JS로 파싱하려다 실패한다.
        expect(res.headers.get('content-type') ?? '').not.toContain('text/html');
    });

    it('알 수 없는 /api/*는 여전히 404: SPA로 새지 않는다', async () => {
        const res = await app.request('/api/does-not-exist');
        expect(res.status).toBe(404);
    });

    /**
     * 아래 둘은 **빌드 산출물(`dist/`)이 있어야** 의미가 있다. CI의 test-gate는
     * `yarn build` 없이 `yarn test`만 돌리므로 그 환경에서는 건너뛴다 — 없는 파일에
     * 404가 나는 것은 이 라우팅의 결함이 아니라 전제 부재다. 실제 서빙은 Docker 빌드가
     * `yarn build` 뒤에 이미지를 만들고, 배포 스텝의 온박스 헬스체크가 확인한다.
     */
    const hasDist = existsSync('./dist/index.html');
    const ifDist = hasDist ? it : it.skip;

    ifDist('SPA 라우트는 index.html을 받는다', async () => {
        const res = await app.request('/positions');

        expect(res.status).toBe(200);
        expect(res.headers.get('content-type') ?? '').toContain('text/html');
    });

    ifDist('SPA 문서는 캐시하지 않는다. 옛 문서가 살면 새 청크를 못 찾는다', async () => {
        for (const path of ['/', '/positions']) {
            const res = await app.request(path);
            expect(res.headers.get('cache-control'), path).toContain('no-cache');
        }
    });

    ifDist('응답 본문이 비어 있지 않다. 헤더만 보다 0바이트 응답을 놓쳤다', async () => {
        // 실제 사고: `c.res`를 갈아끼워 캐시 헤더를 얹었더니 본문 스트림이 소비돼 모든
        // 응답이 0바이트가 됐다. 상태 코드와 헤더는 멀쩡해 보였고, Cloudflare 520으로
        // 프로덕션에서야 드러났다. 헤더 단언만으로는 못 잡는다.
        const doc = await app.request('/');
        expect(doc.status).toBe(200);
        expect((await doc.text()).length).toBeGreaterThan(100);

        const asset = readdirSync('./dist/assets').find((f) => f.endsWith('.js'))!;
        const js = await app.request(`/assets/${asset}`);
        expect((await js.text()).length).toBeGreaterThan(0);
    });

    ifDist('실재하는 자산은 영구 캐시된다. 파일명에 콘텐츠 해시가 있다', async () => {
        const asset = readdirSync('./dist/assets').find((f) => f.endsWith('.js'));
        expect(asset, 'dist/assets에 js가 있어야 한다').toBeDefined();

        const res = await app.request(`/assets/${asset}`);

        expect(res.status).toBe(200);
        expect(res.headers.get('cache-control') ?? '').toContain('immutable');
        expect(res.headers.get('content-type') ?? '').toContain('javascript');
    });
});
