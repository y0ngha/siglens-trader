# src/ — React SPA (Dashboard)

Mobile-first PWA dashboard for monitoring and controlling the auto-trading system.

## Rules

- **NEVER import from `lib/` (server code).** All data flows through `/api/*` endpoints.
- All pages are lazy-loaded (`React.lazy`) for code-splitting — except `Login.tsx`, eagerly imported
  (it is the logged-out critical path).
- `VersionBadge.tsx`는 번들·서버 버전을 **따로** 표기한다(푸터). 하나만 보여주면 "새 서버 + 옛 번들"을
  구분할 수 없어 목적이 죽는다.
- TanStack Query for all server state. 10s refetch interval, 5s staleTime.
- Dark theme: bg #0a0a0a, surface #141414, border #262626, text #fafafa.
- Mobile-first: `min-h-dvh`, safe area padding, 44px touch targets.
- Watchlist max 50 items (`MAX_WATCHLIST_SIZE` in `api/config.ts`, mirrored in `src/mocks/handlers.ts`).
- Trading mode and risk settings require explicit "저장" button (not auto-save).
- Trade page (`/trade`, `pages/Trade.tsx`): 계좌 고르기 → 종목(검색 또는 보유 종목 누르기) → 수량 → 두 번 눌러 시장가 주문. 현재가와 전일 대비 변동은 5초마다 갱신한다. 시세를 못 읽으면 주문 버튼이 잠기고, 주문 내용이 바뀌면 확인 단계가 풀린다(확인한 것과 다른 주문이 나가면 안 된다). 봇이 운용 중인 수량은 매도 최대 수량에서 빠진다. 고른 계좌·종목은 주소(`?account=&symbol=`)에 둔다 — 새로고침해도 보던 종목이 그대로다. 종목을 고르면 일봉 차트(`components/PriceChart.tsx`, lightweight-charts — siglens와 같은 라이브러리·구성: 캔들 + 거래량 + 5·20·200일선 + 작도(캔들 패턴 표식, AI 분석의 패턴·추세선 선분과 지지·저항·진입·손절·목표 가격선; `작도 끄기`로 한꺼번에 끈다 — 작도는 차트와 따로 얹어 켜고 꺼도 보던 위치가 유지된다) + 고른 계좌의 평단 점선(브로커가 준 평단이라 봇 몫과 수동 몫이 섞인 값이다; 작도를 꺼도 남는다), 마지막 봉이 오늘(ET) 봉이면 실시간 가격을 따라간다. 차트는 종목마다 한 번만 만들고 봉 갱신은 데이터만 바꾼다(보던 확대·위치 유지). 세로 터치는 페이지 스크롤로 넘긴다)와 분석 패널(`components/SymbolInsight.tsx`: siglens-core 지표, 봇 규칙의 판독, 저장된 AI 분석)이 붙는다. 차트를 못 읽어도 주문은 막지 않는다. 주문 시점은 셋이다 — `지금`(시장가) · `가격 도달 시`(조건 가격과 유효 기간 오늘/30일; 방향은 지금 가격에서 정한다: 조건 가격이 지금보다 높으면 "이상이 되면") · `장 마감 직전`. 뒤의 둘은 주문이 아니라 조건을 건다(`api.createCondition`) — 같은 두 번 누르기를 거치고, 조건 매수는 현금으로 막지 않는다(발동할 때 브로커가 판단한다), 조건 매도는 수동 몫까지만. 걸린 조건과 결과는 `components/ConditionalOrders.tsx`가 10초마다 읽어 보여주고 취소한다. 분석 패널의 `AI 분석 받기`는 서버에 일봉 AI 분석을 시작시키고 3초마다 끝났는지 물어, 끝나면 차트를 다시 읽는다(작도가 얹힌다). 30분 안에 받은 분석이 있으면 서버가 돌리지 않고 알려 주고, 버튼이 `다시 분석`으로 바뀌어 한 번 더 누르면 재분석한다.
- 입력칸 글자는 터치 기기에서 16px 이상이다(`index.css`의 `(max-width: 640px), (pointer: coarse)` 규칙) — iOS Safari가 16px 미만 입력칸에 포커스하면 화면을 확대한다. 입력칸에 더 작은 글자 크기를 강제하지 말 것(`!important` 금지).
- Status page: portfolio overview, position targets table (buy/current/TP/SL), watchlist ON/OFF color badges, skipped trade alerts.

## React Query Pattern

Always destructure `queryKey` inside `queryFn` to avoid stale closures:

```typescript
useQuery({
    queryKey: ['trades', filter] as const,
    queryFn: async ({ queryKey: [, qFilter], signal }) => {
        return api.getTrades(qFilter, signal);
    },
});
```

Never reference external variables inside queryFn — always derive from queryKey.

## MSW Mock Mode

`yarn dev:mock` sets `VITE_API_MOCK=true`, which activates MSW in `src/mocks/browser.ts`.
The handlers in `src/mocks/handlers.ts` provide full in-memory state for all dashboard features:
- Status, positions, trades (including skipped), pending orders, analysis results
- Config CRUD (all types: config, watchlist, analysis, notification)
- Position close, order approve/reject
- Ticker search passes through to real API

## New UI Features (Audit)

- **Auto mode confirmation dialog**: Browser `confirm()` prompt when switching trading mode to `auto`, preventing accidental activation of live trading
- **Trade-based PnL display**: Status page shows realized PnL based on trade calculations (not net cash flow)

## Design

- Minimal, dark, no unnecessary chrome
- Green (#22c55e) for profit/buy, Red (#ef4444) for loss/sell
- Cards with subtle borders, clean typography
- Accessible: semantic HTML, aria-labels, focus-visible, combobox pattern for search

## Testing

Pages tested with @testing-library/react + userEvent. Mock API at module level.
Test loading states, data display, empty states, error states, and user interactions.
