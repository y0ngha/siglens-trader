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
- Trade page (`/trade`, `pages/Trade.tsx`): 위는 고른 종목(탭 넷 — 차트 · 주문 · 분석 · 뉴스), 아래는 내 주문(대기 · 보유 · 내역).
    - 계좌 · 종목 · 탭 · 시간축은 주소(`?account=&symbol=&view=&tf=`)에 둔다 — 새로고침해도 보던 자리다. 주소가 비어 있으면 마지막에 본 종목과
      계좌를 연다(`lib/trade.ts`의 `trade:recent` · `trade:account`, 이 기기의 localStorage). 검색칸을 누르면 최근 본 종목이 나온다.
    - 현재가 · 전일 대비 · 시가 · 고가 · 저가는 5초마다 갱신한다. 차트 · 분석 · 뉴스 탭 아래에는 매도 / 매수 버튼이 붙어 있고, 누르면 주문 탭이 그쪽으로 열린다.
    - **주문 탭**(`components/OrderPanel.tsx`): 왼쪽 호가창(`OrderBook.tsx`, 2초마다, 위아래 5단계; 받은 단계가 모자라면 나머지는 잔량 없는 가격으로 채운다), 오른쪽 주문칸(지정가 ·
      시장가 · 예약). 호가를 누르면 그 가격의 지정가가 된다(가격 예약을 쓰는 중이면 조건 가격이 된다). 같은 버튼을 두 번 눌러 내고, 주문 내용이
      바뀌면 확인 단계가 풀린다(확인한 것과 다른 주문이 나가면 안 된다). 시세를 못 읽으면 시장가와 예약이 잠기고, 장이 닫혀 있으면 지정가로
      시작한다. 지정가 칸은 현재가로 한 번만 채운다(시세를 따라 움직이면 누르는 순간의 가격이 본 가격과 다르다). 팔 수 있는 수량은 봇 몫과
      대기 중인 매도를 뺀 것이다. 예약의 조건은 `readReservation`(`lib/trade.ts`)이 읽는다 — 걸자마자 나갈 조건은 받지 않는다.
    - 수동 몫이 있는 보유 종목이면 그 아래에 손절 · 익절 걸기(`StopTargetForm.tsx`: 평단 대비 % 또는 가격; 둘을 같이 걸면 한 짝(`groupId`)이 되어 하나가
      나가면 서버가 나머지를 취소한다).
    - **내 주문**(`components/MyOrders.tsx`): 대기는 살아 있는 주문과 예약을 함께 보여주고, 취소는 한 번, 정정 · 수정은 그 자리에서 열어 고친다. 대기 주문이
      있으면 4초마다 읽는다. 내역은 끝난 주문과, 주문으로 이어지지 않은 예약(만료 · 취소 · 실패)이다. 목록을 못 읽었으면 "없습니다"라고 하지 않는다.
    - **차트**(`components/PriceChart.tsx`, lightweight-charts — siglens와 같은 라이브러리·구성): 캔들 + 거래량 + 5·20·60·120·200 이동평균 + 시간축 고르기
      (5분 · 15분 · 30분 · 1시간 · 4시간 · 일 · 주; 분봉은 KST 시각 축이고 실시간 가격을 마지막 봉에 넣지 않는다) + 작도(캔들 패턴 표식, AI 분석의
      패턴·추세선 선분과 지지·저항·진입·손절·목표 가격선, AI 분석이 없으면 siglens-core의 기본 지지 / 저항; 묶음(서버가 주는 `layer`)마다 따로 끄고 켠다) +
      평단과 걸어 둔 주문의 점선(작도를 꺼도 남는다) + 아래 창의 RSI · MACD(하나씩 접고 편다, 이 기기에 기억한다 — `trade:panes`).
      지표 창은 처음에 다 만들어 두고 `setVisible`로 숨긴다: 켤 때마다 만들면 보던 확대 · 위치가 흔들린다. 창을 펴면 차트가 그만큼 길어진다. 마지막 봉이 오늘(ET) 봉이면 실시간 가격을 따라간다. 차트는 종목 · 시간축마다 한 번만 만들고
      갱신은 데이터만 바꾼다(보던 확대·위치 유지). 세로 터치는 페이지 스크롤로 넘긴다. 차트를 못 읽어도 주문은 막지 않는다.
    - **분석 · 뉴스**(`components/SymbolInsight.tsx`): AI 분석(요약, 시장 대비 등락, 접어 둔 패턴 · 캔들 · 전략 해석), 기본 분석(AI 없이, siglens-core), 보조지표,
      봇의 매수 조건(일봉에서만). 뉴스 탭(`components/SymbolNews.tsx`)은 종목 / 시장을 고르고, 최근 등락과 뉴스(`/api/moves`), AI 뉴스 요약, 머리기사
      링크를 보여준다. 등락의 날짜는 미국 날짜이고 뉴스의 시각은 한국 시간이다. `분석 받기`는 서버에 분석을 시작시키고 3초마다 끝났는지 물어, 끝나면 차트를
      다시 읽는다. 버튼이 뜰 때도 한 번 물어 돌고 있으면 이어서 기다리고, 기다리다 화면을 떠나면 결과를 묵은 것으로 적어 둔다 — 돌아왔을 때 그사이 끝난
      분석이 바로 보인다. 30분 안에 받은 분석이 있으면 버튼이 `새로 받기`로 바뀌어 한 번 더 누르면 재분석한다.
    - 문구는 짧게, 증권 앱에서 쓰는 말로. 줄표와 가운뎃점은 화면에 쓰지 않는다. 서버가 준 사유의 영문 코드는 `reasonText`가 말로 바꾼다.
- 화면 확대는 꺼 둔다: `index.html` viewport의 `maximum-scale=1, user-scalable=no`와 `index.css`의 `html { touch-action: pan-x pan-y }`(iOS Safari는 viewport 쪽을 무시해서 CSS가 실제로 막는다). 차트의 핀치 확대는 lightweight-charts가 직접 처리하므로 그대로 된다.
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
