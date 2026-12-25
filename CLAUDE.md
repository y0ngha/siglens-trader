# siglens-trader — CLAUDE.md

## Overview

US equity auto-trading system. Trades a **daily RSI(2) mean-reversion rule** (price-only, deterministic) and
executes orders based on the configured mode. AI analysis (via siglens-core) runs only for symbols that signal,
as a **record-only review** — it never changes an order. Design and evidence:
[`docs/specs/2026-09-24-daily-mean-reversion-design.md`](docs/specs/2026-09-24-daily-mean-reversion-design.md).
Personal use only (Toss Securities Terms — trading data for personal use only).

---

## Layer Structure

Each directory has its own `CLAUDE.md` (role, files, invariants).

### Dependency Direction

```
api/ → lib/strategy, lib/analysis, lib/trading, lib/notification, lib/db
src/ → API calls only (NEVER import lib/ directly)
lib/strategy/ → No external deps (pure functions only). Exceptions: safe-extract.ts and trade-plan.ts
                import lib/validation.
lib/analysis/ → @y0ngha/siglens-core, lib/data, lib/strategy (types + pure helpers only — the arrow never points back)
lib/trading/ → External HTTP (Toss API · Meritz API), lib/data (가상 계좌 `paper`의 체결가 — FMP 시세). `BROKER` env가 계좌를 정한다
lib/data/ → External HTTP (FMP, Yahoo), @y0ngha/siglens-core (types only). live-price.ts → FMP quote API.
lib/notification/ → External HTTP (Resend)
lib/auth/ → lib/db (Db type + schema) only. cookie.ts and throttle.ts are pure.
lib/db/ → pg (node-postgres), drizzle-orm. recovery.ts → DB consistency checks. seed-operator.ts (CLI only) → lib/auth.
lib/lock.ts → @upstash/redis (SETNX distributed lock)
lib/market-session.ts → @y0ngha/siglens-core (거래일 달력) only. 지금 어느 장인가(데이장 · 프리장 · 정규장 · 애프터장)와 ET 시계 — 어느 층에서나 쓴다
lib/validation.ts → No external deps (pure guards)
lib/sleep.ts → No external deps (one place so tests can skip waits)
lib/broker-context.ts → No external deps. "지금 어느 증권 계좌의 일인가"(AsyncLocalStorage) — lib/trading과 lib/db가 같은 값을 읽는다
```

### Prohibited

- `src/` must NEVER import from `lib/` — communicate via API only
- `lib/strategy/` must NEVER perform I/O — pure functions only
- Changes to `lib/trading/` interface must NOT require changes in `lib/strategy/` (decoupled)

---

## Authentication

The app's own login (session cookie) is the primary path; a Cloudflare Access JWT is still
accepted. Details: [`api/CLAUDE.md`](api/CLAUDE.md) §Authentication, [`lib/auth/CLAUDE.md`](lib/auth/CLAUDE.md).

- There is **no signup endpoint** — accounts are provisioned with `yarn db:seed-operator`.
- There is **no `cf-access-authenticated-user-email` header-trust fallback**: with Access off the
  origin is reachable directly and a forged header would be an auth bypass.
- Every dashboard (non-cron) endpoint checks `isAuthenticated(req)`; cron endpoints verify `CRON_SECRET`.
- Reads are **not** scoped by `user_id` — correct only while exactly one account exists. Adding signup
  means dropping the column DEFAULT and scoping every read ([`lib/db/CLAUDE.md`](lib/db/CLAUDE.md) §Data Ownership).

---

## Design Principles

1. **Domain/Infra separation** — Toss API format changes don't affect strategy logic
2. **DRY_RUN first** — Full flow testable without live API
3. **Decision tracking** — Every trade stores `reason` (the rule's numbers: RSI(2), SMA200, the exit that fired); every
   decision tick stores `cron_decisions.detail.mr`; the AI review of every signal lands in `trade_audit`.
4. **Configurable** — Strategy parameters, limits, models, watchlist all editable from dashboard
5. **Security** — Config POST uses allowlist (`ALLOWED_CONFIG_KEYS`); position close uses atomic DB update (race condition guard)
6. **MSW for dev** — `yarn dev:mock` enables Mock Service Worker for UI development without backend
7. **진입만 조인다** — 킬 스위치, 일일 거래·손실 한도, 종목별 노출 상한. 전부 멈추는 것은
   킬 스위치뿐이고, 두 한도는 **신규 진입만** 막고 청산은 그대로 돌린다. 리스크를 줄이는
   유일한 경로를 막는 리스크 차단기는 그 자체가 결함이기 때문이다.

   **이 원칙은 차단기에만 적용되지 않는다.** 진입을 어렵게 만드는 **어떤 변경도** —
   게이트든, 임계 상수든, 집계 방식이든 — 청산을 같이 어렵게 만들어서는 안 된다.
   실제로 그렇게 샜다: 컨플루언스의 상위 시간축·거래량 게이트는 의도대로 진입 전용이었는데
   두 트리거가 **같은 임계 상수**를 공유하는 바람에, 진입 문턱을 올리자 청산 신호가 실측
   5건 → 1건으로 함께 줄었다. 게이트만 보고 상수를 놓친 것이다. 조이는 변경은 어느 쪽에
   떨어지는지 **명시적으로 선언**해야 하고, 양쪽에 걸린다면 문턱을 분리해야 한다
   (당시의 `CONFLUENCE_MIN` / `CONFLUENCE_EXIT_MIN` — 컨플루언스 축은 2026-09-24에 걷어냈다).

8. **Order lifecycle** — Idempotency keys per order, order_tracking table, reconciliation cron for timeout detection
9. **DB atomicity** — Trade + position changes wrapped in DB transactions to prevent inconsistent state
10. **NaN defense** — `lib/validation.ts` guards + `lib/strategy/safe-extract.ts` for untyped AI JSON
11. **관측 가능성도 안전 요건이다** — "조일수록 안전"은 리스크 차원에서만 참이다. 신호가
    0에 수렴하면 시스템은 안전한 게 아니라 **꺼진 것**이고, 특히 `dry_run`에서는 데이터를
    만들지 못해 개선 자체가 불가능해진다. 감사 테이블(`trade_audit`)과 스냅샷 `params`는
    전후 비교를 위해 있는데, 파라미터를 "후"가 존재하지 않게 잡으면 그 장치가 무의미해진다.

    실패 형태는 늘 같다 — **각각 정당한 조임 여러 개의 곱이 검토되지 않는 것.** 계열
    집계·`expected` 반표·폭 축소·게이트 둘을 한꺼번에 켠 결과가 진입 트리거 12 → 2였고,
    그 숫자는 아무도 의도하지 않았다. 조임을 추가할 때는 **결합 효과를 실측**하고, 신호율이
    관측 가능한 수준으로 남는지 확인한다.

12. **임계값은 통과 쪽의 전진 수익률로 정한다** — (2026-09까지의 종합 점수 시절 교훈) 가중평균
    점수는 축의 극단이 상쇄돼 중앙으로 모여, 직관에서 온 임계 70은 신호 0.8%, 매도 임계 30은
    **0%**였다. 꼬리 비율로 다시 잡아도 그 구간의 전진 수익률은 기준선과 같았다 — 그 점수는
    +1일 수익률과 **역상관**이었다(스펙 §0). 지금 규칙의 임계(RSI(2) < 10)는 문헌값이고, 이웃
    값(5·15)도 같은 부호임을 백테스트로 확인했다. **임계를 바꿀 때는 분포가 아니라 그 구간의
    전진 수익률을 기준선과 나란히 본다.**


13. **게이트의 방향은 전진 수익률로 정한다** — 게이트를 넣을 때 "막았어야 할 손실을 막는가"만
    보면 **부호**를 검증하지 못한다. 상위 시간축 정렬 게이트는 손실 3건을 막는다는 사실과
    그럴듯한 추론("상위 추세에 정렬")으로 들어왔고, 한 달 뒤 처음 잰 전진 수익률은 그
    게이트가 고른 진입이 −0.54%/1일, 버린 진입이 +0.50%/1일이었다 — **가장 무거운 축의 진입
    필터가 반대 방향으로 켜져 있었다.** 트리거 개수·차단 건수는 게이트가 *작동하는지*만 말해
    주고 *옳은지*는 말해 주지 않는다. 게이트·필터·임계를 추가하거나 바꿀 때는 **통과시킨 쪽과
    버린 쪽의 전진 수익률을 기준선과 나란히** 놓고 본다(독립 표본, 심볼 제외 교차, 기간 분할).
    표본이 모자라면 그렇게 적고 옵션으로 둔다 — 추론은 가설이지 근거가 아니다.

---

## Strategy — 일봉 RSI(2) 눌림매수

`lib/strategy/mean-reversion.ts` (순수 함수, 백테스트 스크립트와 동등성 테스트로 고정).

- **진입**: 가격 > SMA200 **그리고** RSI(2) < `mr_rsi_entry`(10) **그리고** (`mr_regime_filter`면) SPY > SMA200.
  신호가 예산보다 많으면 RSI(2)가 낮은 순. 한 종목 한 포지션 — 물타기 없음. 오늘(ET) 판 종목은 다시 사지 않는다.
- **청산**(전량): 가격 > SMA5 · 보유 `mr_max_hold_days`(10)거래일 · 재난 손절 `positions.stop_price`
  (= 진입가 − `mr_stop_atr`(10) × 전일까지 ATR(14), 진입 시점에 고정). 재난 손절만 매 틱, 나머지는 판단 틱에서.
- **판단은 하루 1회** — 장 마감 20분 전 창의 첫 execute 틱(반일장은 12:40 ET). 오늘 봉의 종가 자리에
  실시간 가격을 넣는다. 멱등 기록은 `cron_runs.summary.decisionPhase = 'done'` — 데이터 오류·시한 초과·마감 임박
  중단이 있으면 남기지 않아 창의 다음 틱이 재시도한다. 주문 직전 마감까지 1분 이하면 더 내지 않는다.
- **소프트 국면 캡(옵션, 기본 OFF)** — `mr_soft_regime_enabled`가 켜져 있고 SPY 종가(판단 틱 실시간 가격) ≤ SPY SMA50이면
  열린 포지션(오늘 청산 반영 + in-flight 매수)이 `mr_soft_regime_max_positions`(기본 4, 1~8)에 닿은 뒤의 **신규 진입만**
  막는다(`mr_skip_soft_regime`). 기존 포지션·청산은 그대로(원칙 7). SPY를 못 읽으면 하드 필터가 켜진 경우 fail-closed, 캡만 켠 경우 캡을 활성으로 가정해 여유 안에서 진행. 같은 날 재시도 틱은 첫 실제 판독을 재사용.
  근거는 중간 수준이라 옵션이다(원칙 13, 스펙 §2.4.7).
- **휴장 전날 신규 진입 금지**(`mr_weekend_entry_block`, 기본 ON) — 내일이 주말·공휴일이면 신규 진입을 내지 않는다
  (`mr_skip_weekend`). 청산은 그대로(원칙 7). 10년 재생 7개 종목군 중 5개에서 수익/낙폭 비율이 나아졌고 2개는 같거나
  나빴다 — 근거가 중간이라 설정으로 끌 수 있다(스펙 `2026-12-18-current-rule-backtest.md`).
- 비중은 규칙이 정한다: 칸 예산(총자산 ÷ K) ∩ 종목 한도 ∩ 총 노출 한도 ∩ 현금(`planEntry`, fraction 1). 분할매수·1시간봉은 백테스트로 기각(스펙 §2.4.2).
- **칸 수 K와 금액 한도는 설정이 아니다** — 런마다 계좌 총자산에서 도출한다(`lib/strategy/sizing.ts`,
  [`docs/specs/2026-10-05-equity-scaled-sizing-design.md`](docs/specs/2026-10-05-equity-scaled-sizing-design.md)).
  K = 칸 하나로 감시 종목의 75%를 1주 이상 살 수 있는 가장 큰 값(≤ 8; 정수 주 주문이라 작은 계좌는 칸을 줄인다),
  종목 한도 = 칸, 총 노출 = 총자산, 일일 손실 한도 = 칸의 16%, 절대 상한 $25k/$110k. 총자산을 모르면 진입하지 않는다.
  지수 트랙이 주문을 내면 여기서 "총자산"은 **개별종목 몫**(총자산 × 35%)이다 — 아래 §두 번째 트랙의 자금 배분.
- **계좌별 봇 예산**(`bot_budget_<계좌>`, 설정 화면; `budgetCash`, [`docs/specs/2026-12-24-bot-budget-design.md`](docs/specs/2026-12-24-bot-budget-design.md)):
  봇은 그 계좌에 이만큼만 있는 것으로 본다. 쓸 수 있는 돈 = 저장한 금액 + 저장한 뒤의 봇 실현 손익 − 봇 포지션의 원가와 나가 있는 매수. 런 시작에 읽는 현금 하나를
  계좌의 달러와 이것 중 작은 쪽으로 바꾸고, 총자산 · 칸 · 한도 · 현금 구간은 모두 그 현금에서 나온다. 행이 없으면 달러 전부, **0이면 그 계좌에서 새로 사지 않는다**
  (`skip_bot_budget`). 진입만 조인다: 이미 예산보다 많이 들고 있어도 팔지 않고, 손절과 청산은 그대로다(원칙 7) — 손실 한도도 진입을 막는 것은 예산에서 나온 한도, 강제
  청산의 문턱은 예산이 없을 때의 한도다. 예산을 못 읽으면 그 틱은 사지 않는다. 손익을 반영하는 것과, 작은 예산에도 현금 구간이 그대로 걸리는 것은 운영자 결정이다(2026-12-24).

**근거**(스펙 §2): 12년 · 성장주 16 / 부진주 22 / ETF 4 모두에서 같은 청산 규칙의 기준선 대비 우위, 승률
60~72%. 부진주는 비용 차감 후 절대 수익 ≈ 0 — 우위는 있지만 수익의 크기는 종목의 드리프트가 정한다.
동시 5포지션 포트폴리오는 약세장에서 SPY보다 낫고 강세장에서 비슷하거나 못하며, 2023-26 MDD 30%였다.
종전 1시간봉 종합 점수·컨플루언스 전략은 비용 포함 거래당 −0.25~−0.30%(구조적 손실)였고, 컨플루언스를
이 규칙의 필터·청산으로 얹는 변형 7가지도 일관된 개선이 없었다(§2.4).

**목표는 승률과 기대값을 같이 보는 것이다** — 익절을 짧게, 손절을 길게 두면 승률은 오르고 돈은 잃는다.
청산 30건이 쌓이면 승률 ≥ 60%·거래당 평균 > 0을 확인한다(§0.5).

### 두 번째 트랙 — 지수 저가 마감 (실주문 + 가상 장부)

`lib/strategy/index-dip.ts`. SPY·QQQ·IWM·SMH(1배)와 UPRO·TQQQ·TNA·SOXL(3배)을 각자의 일봉으로 본다:
200일선 위 · 당일 변동폭 하위 20% 마감 · RSI(2) < 30이면 매수, 5거래일째에 전량 매도. **손절은 없다.**

- **주문**(`execute.ts`): 묶음별 스위치 `idx_orders_1x`·`idx_orders_3x`(행이 없으면 ON, `idx_track_enabled`가 꺼지면 둘 다 꺼진다).
  주문을 내는 묶음의 심볼은 **지수 규칙의 것**이다 — 감시 종목에 있어도 RSI(2)가 사지 않고, MA5·보유 기간 청산도 재난 손절가
  채우기도 적용하지 않는다. 진입은 판단 틱에서 개별종목보다 먼저 내고(`idx_entry`), 청산은 5거래일째(`idx_exit`)다.
  킬 스위치·일일 한도·마감 임박·시한은 RSI(2)와 같은 자리에서 같은 방식으로 건다 — 한도는 진입만 막는다(원칙 7).
  **예외 하나**: 일일 손실 차단기만 선 날은 1배 묶음의 진입을 막지 않는다(`INDEX_DIP_LOSS_BREAKER_EXEMPT`, 행에 `breakerExempt`).
  차단기가 선 날의 1배 신호는 10년에 18~21건, 5거래일 +2.2~+3.0%(나머지 날 +0.5~+0.6%)로 이 규칙의 가장 좋은 진입이었다
  (원칙 13). 3배는 같은 방향이어도 그대로 막는다 — 손절 없는 3배 ETF다. 거래 한도·시장 상태 조회 실패가 겹치면 1배도 막는다.
  묶음을 끄면 남은 포지션은 RSI(2) 청산 규칙이 넘겨받는다(그때 채워진 재난 손절가는 다시 켜면 보지 않는다). 살 종목의 시세·일봉·오늘 고저가가 비면 `idx_data_error`를 남기고
  그날의 판단을 끝난 것으로 적지 않는다(창의 다음 틱이 다시 본다). 보유 포지션은 일봉이 없어도 달력으로 거래일을 세어 판다 —
  손절이 없는 규칙의 유일한 청산이 데이터 공백에 막히면 안 된다. 시세까지 비어도 `auto`는 시장가로 판다(다른 모드는 가격이 있어야 기록하거나 승인을 올린다).
- **자금 배분**(`lib/strategy/allocation.ts`): 총자산을 겹치지 않는 세 몫으로 나눈다 — 1배 ETF `alloc_etf_pct`(50) ·
  3배 ETF `alloc_lev_pct`(15) · 나머지가 개별종목(35). 주문을 내지 않는 묶음의 몫은 개별종목으로 돌아간다.
  묶음의 칸 = 몫 ÷ (묶음 종목의 75%를 1주 살 수 있는 가장 큰 칸 수, ≤ 4). 노출은 묶음별로 따로 센다.
  일일 손실 한도는 계좌에서 가장 큰 칸(개별종목 칸 ∨ 지수 명목 칸 = 몫 ÷ 4)의 16% — 몫을 나눴다고 조여지지 않는다.
- **현금 구간**(`alloc_cash_bracket`, 기본 ON, `cashBracket`): 판단 틱의 런 시작 현금이 $3,000 미만이면 그 현금을 작은 계좌로 보고
  1배 묶음에만, $1,500 미만이면 3배 묶음에만 쓴다 — 칸과 상한을 그 현금에서 내고, 묶음 상한은 그 런에 산 것만 센다. 그 틱에 개별종목
  신규 진입은 없다(`mr_skip_cash_bracket`). 청산·손실 한도·칸 수 기록은 설정 배분 그대로다(원칙 7). 구간의 묶음이 주문을 내지 않으면
  적용하지 않는다. 정수 주 주문이라 작은 돈으로는 세 묶음을 나눠 살 수 없어서다: 10년 재생(오늘 가격 기준 계좌 $500 ~ $24,448 × 두
  종목군)에서 $2,000 이하는 수익과 Sharpe가 올랐고($1,000: 연 4.1 ~ 9.4% → 11.9%, 낙폭은 −18 ~ −22%로 비슷하거나 깊다), $10,000
  이상은 10년에 34 ~ 63일만 걸려 결과가 같다. 경계는 민감하다(1,000 / 2,000과 2,000 / 4,000은 $1,000 ~ $3,000 계좌에서 더 나빴다) —
  근거가 중간이라 설정으로 끌 수 있다. 운영자 결정(2026-12-18).
- **가상 장부**(`api/cron/_index-dip.ts`): 주문과 무관하게 8종의 신호·가상 손익을 `cron_decisions`의 `idx_buy`·`idx_sell` 행으로
  남긴다. 실주문 행은 다른 이름(`idx_entry`·`idx_exit`·`idx_keep`·`idx_skip_*`)을 써서 장부에 섞이지 않는다.
- **근거와 한계**(`docs/specs/2026-12-18-current-rule-backtest.md`): 운영 함수 그대로(정수 주·차단기 포함) 10년을 재생하면
  50 / 15 / 35는 개별종목 단독보다 수익이 비슷하거나 낮고(감시 40종 연 10.2% vs 12.2%, 당시 거래대금 상위 40종 8.4% vs 8.2%)
  최대 낙폭이 −21.5~−23.9% → −13.5~−15.3%다. 낙폭을 사는 배분이지 수익을 올리는 배분이 아니다. 근방 조합은
  평평하다 — 50 / 15 / 35는 최적값이 아니라 둥근 값이다. 다만 지수 규칙은 2004~2016년 연 −0.1%였고 수천 개 규칙 중에서
  고른 것이다. 원칙 13대로라면 옵션이어야 할 근거 수준이고, 실주문은 운영자가 정했다(2026-12-18). 청산 30건이 쌓이면
  백테스트(승률 60%, 거래당 1배 +0.65%·3배 +1.61%)와 맞는지 본다.
- 설정: `mr_enabled`(RSI(2) 트랙, OFF면 신규 진입만 멈추고 청산은 계속 — 원칙 7). 행이 없으면 ON.

## 여러 계좌 (`BROKER=toss,meritz`)

`BROKER`에 계좌를 쉼표로 여럿 적으면 **봇은 계좌마다 같은 규칙을 따로 돌린다** — 계좌별 총자산으로 사이징하고,
포지션·체결·주문·승인 대기·일일 한도·하루 1회 판단 기록(`cron_runs.broker`)이 모두 계좌별 장부다. 같은 종목을 두 계좌가
각자 들 수 있다. `execute`·`reconcile`·`conditions`·`resting` 크론은 계좌마다 **따로 건 틱**으로, 서로 격리되어 돈다(`server/app.ts`의 `perAccount`,
`api/_lib/brokers.ts`의 `perBroker`) — 한 계좌의 브로커 장애나 느린 런이 다른 계좌의 청산을 막지 않는다(원칙 7). 설정(`trading_mode`·킬 스위치·`mr_*`)과 감시 종목은 공용이다. 계좌마다 다른 설정은 봇 예산 하나이고,
한 계좌에서만 봇을 쉬게 하는 방법도 그것이다(0).

- "지금 계좌"는 인자가 아니라 비동기 컨텍스트다(`lib/broker-context.ts`의 `runWithBroker`). 컨텍스트 안에서는
  `lib/trading`의 디스패처가 그 계좌의 구현체를 부르고 `lib/db/queries.ts`가 그 계좌의 행만 읽고 쓴다. 컨텍스트 밖(대시보드
  조회)은 전 계좌를 읽는다. **계좌를 건드리는 새 경로는 반드시 컨텍스트 안에서 돌린다** — 수동 청산·승인은 행의 `broker`로 들어간다.
- 지수 트랙의 가상 장부와 AI 리뷰는 계좌와 무관한 하나의 기록이다(가상 장부는 첫 번째 계좌의 런만 쓴다).
- 가상 계좌 `paper`(`lib/trading/paper.ts`)는 실주문 경로를 그대로 타는 모의 증권사다 — `BROKER=toss,paper`처럼 실계좌 옆에 둘 수 있다.
- 통합 테스트: `api/cron/__tests__/dual-broker.integration.test.ts` — 실제 Postgres(PGlite)에 마이그레이션을 올리고 두 계좌로 크론을 돌린다.

## 수동 매매 (매매 화면)

운영자가 `매매` 화면에서 계좌를 골라 직접 내는 시장가 · 지정가 주문과 예약(`api/orders.ts`, `api/conditions.ts`). **봇과 장부가 다르다** — 수동 주문은
`manual_orders`에만 적고 `positions`·`trades`·`order_tracking`에는 쓰지 않는다. 그래서 봇의 거래 횟수·손익·포지션·청산 규칙에
닿지 않는다. **계좌의 현금만 같이 쓴다** — 그 영향은 아래에 있다.

- 수동 매도는 그 계좌의 **봇 몫을 뺀 만큼만** 받는다 — 봇의 주식을 팔면 봇의 청산이 깨진다. 봇 몫 = 열린 포지션 + 아직 포지션이
  되지 않은 봇 매수(미체결, 최근 7일의 `needs_review`)의 주문 수량. 같은 계좌·종목의 수동 주문은 한 줄로 세운다.
- **봇이 주문한 적 없는 주식은 운영자의 것이다**(앱에서 샀든 증권사 앱에서 샀든, 감시 종목이든 아니든; `lib/db/holdings-sync.ts`의 `diffHoldings`). 봇이 사면 반드시
  주문 기록이 남으므로, 봇 포지션보다 많이 있는 주식은 봇의 것으로 보지 않는다. 불일치로 알리지 않고, 설정의 보유 동기화도 **봇 포지션을 새로 만들거나 늘리지
  않는다**(줄이고, 닫고, 평단을 맞추기만 한다) — 넣으면 봇이 제 규칙으로 팔아 버린다(2026-12-22에 실제로 네 종목이 넘어갔다). 결과를 모르는 봇 주문(최근 7일의 미체결 ·
  `needs_review` · `timeout`)이 있으면 그 수량만큼은 봇의 것일 수 있어 메일로 알린다. 수동 몫은 체결을 시간순으로 더하되 0 아래로 내려가지 않는다(앱 밖에서 산 주식을 앱에서 판 기록이 나중에
  산 주식을 지우지 않게).
- **증권사 앱에서 판 주식은 장부에 자동으로 맞춘다**(`api/_lib/outside-sales.ts`, reconcile이 10분마다): 봇 포지션을 줄이거나 닫고, 앱에서 산 몫을 줄이고, 내 주식이 남지 않은 종목의
  손절 · 익절을 취소한다. 판 것은 주문 내역에 "증권사 앱에서"로 남고, 고친 것이 있으면 메일이 한 통 간다. **수량이 모자란 것만으로는 고치지 않는다** — 앞의 대조 뒤로 앱 밖에서 빠져나간
  수량이 증권사의 매도 체결로 모두 설명되어야 한다(보유 조회가 비어 왔거나 종목 변경으로 사라진 것을 "팔았다"로 읽으면 봇이 가진 주식을 잊어 손절이 꺼진다). 두 증권사 모두 자기 앱에서 낸
  주문을 목록에 준다(2026-12-23 실계좌에서 확인). 누구의 주식인지는 알 수 없어 앱 밖에서 산 것, (그 매도보다 먼저) 앱에서 산 것, 봇의 것 차례로 판 것으로 본다. 봇의 실현 손익에는 넣지 않고, 닫힌 종목을 봇이
  그날 다시 사지는 않는다.
  설명되지 않는 차이는 지금처럼 메일로 알린다.
- `trading_mode`·킬 스위치와 무관하다. 그 둘은 봇의 설정이고, 수동 주문은 `dry_run`에서도 그 계좌의 **실제 주문**이다
  (가상 계좌 `paper`만 가짜 돈).
- **시장가**는 미국 정규장에서만 받는다. **지정가**는 당일 유효 주문이고 장 시간을 보지 않는다 — 받을 수 없는 시간이면 증권사가 거절한다.
  걸려 있는 주문은 목록에서 한 번 눌러 취소하고, 그 자리에서 정정한다. 가격 정정은 증권사의 정정 주문(원주문이 닫히고 **새 번호**의 주문이 잇는다),
  수량 정정은 취소가 확인된 뒤의 새 주문이다(토스는 미국 주식의 수량 정정을 받지 않고, 메리츠는 정정 수량의 뜻이 문서에 없다). 취소가
  확인되지 않으면 새 주문을 내지 않는다 — 둘 다 체결될 수 있다.
- **대기 목록에는 증권사 앱에서 낸 미체결 주문도 보인다**(`api/open-orders.ts`): 두 증권사에 걸려 있는 주문 전부에서 이 앱이 낸 것을 뺀 나머지다. 어디서 냈는지 적고, 여기서 취소하고 가격을 정정할 수 있다(장부에는 적지 않는다 —
  체결되면 앱 밖에서 사고판 것이다). 차트의 점선, `대기 N`, 팔 수 있는 수량에도 들어간다. 메리츠 앱에서 맡겨 둔 예약주문("해외 예약")은 언제 나가는지와 함께 보기만 한다. 한 계좌를 못 읽었으면 그 증권사를 말한다.
  볼 수 없는 것: 메리츠 앱의 자동주문("해외 자동"), 토스 앱의 예약주문 — API가 주지 않는다.
- 봇의 총자산은 계좌 현금(봇 예산이 있으면 그 안에서) + 봇 포지션이다 — 수동으로 사면 현금이 줄어 봇의 칸과 **일일 손실 한도**(칸의 16%)가 그만큼 작아지고, 남은 현금이 $3,000 / $1,500
  아래면 봇은 그날 개별종목을 사지 않고 1배 / 3배 ETF에만 쓴다(현금 구간). 걸어 둔 지정가 매수도 증권사가 현금을
  묶으므로 체결 전에도 같다(싸게 사는 예약도 장이 열려 있으면 지정가로 걸린다). 직접 내는 매수나 값에 닿은 매수 예약이 현금이 모자라 거절되면, 걸어 두기만 한 매수 예약의 주문을 취소해
  현금을 풀고 한 번 더 낸다. 취소한 것은 앱이 남은 현금으로 다시 건다.
- 걸어 둔 수동 매수가 봇의 매도를 막으면(토스는 반대 방향의 대기 주문이 있으면 거절한다) 봇이 그 주문을 취소하고 다시 판다
  (`api/_lib/bot-sell.ts`, 원칙 7). 걸어 둔 수동 매도가 봇의 주식까지 묶고 있어도(증권사 앱에서 내 주식을 판 뒤에 그렇게 된다) 취소하고 판다. 예약이 걸어 둔 익절이 봇의 매수나 직접 내는 주문을
  막아도 같다: 예약이 건 것만 취소하고 내며, 앱이 곧 다시 건다.
- **주문의 종류를 고르게 하지 않는다**(`src/lib/order-plan.ts`): 고르는 것은 시장가와 지정가뿐이고, 적은 가격을 보고 앱이 정한다. 현재가보다 비싸게 파는 것과 싸게 사는 것은 지정가로 건다(`오늘만`이면 증권사의 당일 주문, `30일`이면 예약). 현재가를 지나친
  가격은 손절이나 돌파 매수라 예약이 된다. 직접 적은 가격만 1% 안쪽이면 지금 내는 지정가다. 장이 모두 닫혀 있으면 지정가는 다음에 열리는 장(데이장)에, 시장가는 정규장에 나간다. 시세를 못 읽어도 지정가는
  적은 그대로 걸 수 있다. 앱이 다르게 읽었으면 그 자리에서 한 번에 바꾼다. 언제 낼지(지금 · 장 시작 · 장 마감), 종가나 시가에서 몇 %인지, 몇 번에 나눌지도 "예약" 하나로 모으지 않고 각각 묻는 자리(시장가의 아랫줄, 가격의 기준, 수량 옆)에서
  고른다(운영자 결정, 2026-12-25: 맨 아래 작은 글자 뒤에 있어 찾을 수 없었다).
- **호가창**(`api/orderbook.ts`): 고른 계좌의 증권사에 묻고, 줄 수 없거나 얕으면(가상 계좌, 장애, 미국 주식에 1단계만 주는 토스) 다른 계좌에도
  물어 가장 깊은 것을 쓴다 — 호가는 계좌의 것이 아니라 시장의 것이다. 모자란 칸은 화면이 잔량 없는 가격으로 채운다. 가격을 누르면 그 가격의
  지정가가 된다.
- **장마다의 시세**(`lib/market-session.ts`, `api/quote.ts`): 정규장 가격과, 정규장 밖에서 지금 거래되는 가격을 따로 읽는다 — 섞지 않는다. 장은
  데이장(주간거래, 전날 20:00 ~ 04:00 ET; 새벽 쪽 날짜가 거래일일 때만) · 프리장(04:00 ~ 09:30) · 정규장 · 애프터장(~ 20:00, 조기 마감일은 17:00)이다.
  **시세는 증권사의 것이다**(운영자 결정, 2026-12-25). 계좌의 것이 아니라 시장의 것이라 고른 계좌와 상관없다. 정규장 가격은 토스, 메리츠, FMP의 차례로 묻는다. 답이 왔다고 끝내지 않는다: 마지막 체결이 3분 넘게 묵었거나 시가 · 전일 종가가 빠졌으면 다음 곳에 마저 묻고 가장 최근에 체결된 것을 쓴다(한 곳의 시세가 멈췄다고 손절이 나가지 않으면 안 된다; `api/_lib/regular-quote.ts`의
  `regularQuote` — 화면, 예약, 청산 확인이 같이 쓴다). FMP는 분당 호출 한도를 넘으면 매 분 48초쯤부터 다음 분 8초쯤까지 모두 거절해(실측), 매 분 0초에 도는 손절 감시가 시세 없이 지나갔다. **봇만 FMP가 먼저다**(`botQuote`: 규칙을 검증한 일봉과
  같은 곳; 못 읽으면 증권사의 온전한 답(방금의 체결, 시가와 전일 종가)으로만 메운다). 일봉과 차트도 FMP다. 정규장 밖의 가격은 모든 증권사에 함께 묻고 가장 최근 체결을 쓴다. 답한 증권사가 없을 때만 FMP(프리장 · 애프터장)다(`api/_lib/extended-price.ts`): 토스는 체결 시각을
  초까지 주고, 메리츠의 현재가에는 시각이 없어 1분마다 모은 체결에서 읽는다. 그 장 안의 체결일 때만 그 장의 가격이다. **모두 닫혀 있으면 마지막 애프터장의 가격이 보이고**(증권사 앱과 같다) 언제의 것인지 적는다. "아직 체결 없음"과 "읽지 못함"은 다르게
  보인다. 화면의 현재가 · 손익 · 지정가 기본값 · 호가 가운데 · 예약의 "현재가"는 지금 거래되는 가격이고,
  **예약의 발동과 봇은 정규장 시세만 본다.**
- 종목을 고르면 차트와 분석(siglens-core 지표 · 기본 분석 · 봇 규칙의 판독 · 저장된 AI 분석)을 같이 보여준다(`api/chart.ts`). 차트에는 작도가 얹힌다 —
  캔들 패턴 표식(siglens-core, 모든 종목)과 저장된 AI 기술적 분석의 패턴·추세선·가격선(봇의 진입 신호가 났거나 `분석 받기`를 누른 종목),
  고른 계좌에서 그 종목을 들고 있으면 평단 점선, 걸어 둔 지정가 주문과 가격 예약의 점선.
- **분석과 주문은 이어져 있다**: 차트에서 누르거나 길게 눌러 끌다 멈춘 가격, 분석 탭의 지지 · 저항 · 진입 · 손절 · 목표를 누르면 보던 화면 위에 그 가격으로 채운 주문 창이나 손절 · 익절 창이 뜬다. 끝나면 보던 자리 그대로다.
  현재가보다 높은 매수와 낮은 매도는 돌파 매수와 손절로 연다(지정가면 기다리지 않고 바로 체결된다). 고르는 것만으로는 주문이 나가지 않는다. **창은 뒤 화면을 막지 않는다**: 띄운 채로 차트와 분석을 넘기며 읽고, 거기서 고른 가격이 그 창에
  들어간다. 넓은 화면에서는 주문칸과 걸어 둔 것이 오른쪽에 늘 있다.
- **시간축**: siglens-core가 지원하는 일곱(5분 · 15분 · 30분 · 1시간 · 4시간 · 일 · 주; 주봉은 일봉 5년치를 core가 묶는다). 차트·기본 분석·AI 분석이 같은 시간축을 본다.
  봇 규칙의 판독은 일봉에서만 보여준다(일봉 규칙이다).
- **정규장만 ON / OFF**(차트 · 분석 탭, 이 기기에 기억한다; 기본 ON): 켜면 차트 · 기본 분석 · AI 분석이 정규장 봉만 본다(siglens와 같다). 끄면 분봉은 프리장 · 애프터장의
  봉까지, 일봉과 주봉은 정규장 밖에서 지금 거래되는 가격까지 본다(`api/_lib/extended-bars.ts`). **분석한 봉과 그리는 봉은 늘 같다** — core의 추세선은 봉 순서로
  기울기를 잡아, 다른 봉 위에 그리면 캔들을 뚫고 지나간다. 거래량으로 읽는 것(거래량 비율 · 매집 · 자금 흐름)과 봇 규칙의 판독은 꺼도 정규장 봉이다(시간외 거래량은 견줄 수 없다). AI 분석은
  시간축 이름에 `+ext`를 붙여 따로 저장해(`analysisTimeframe`) 봇의 리뷰나 정규장 화면이 모르고 집지 않고, core에는 `includesExtendedHours`로 알린다. 시간외를 읽지 못하면 기본 분석은
  정규장만으로 읽고 그렇다고 말하고, AI 분석은 실패로 끝낸다. 시간외를 넣은 분석이 더 맞는지는 재 본 적이 없다.
- **기본 분석**(`api/_lib/basic-analysis.ts`): AI 없이 봉만으로 읽는다 — 추세, 이동평균(단기 5 · 중기 20 · 중장기 60 · 장기 120)과 배열,
  고점 / 저점 흐름과 장세(ADX), 거래량(마지막으로 끝난 봉 ÷ 앞 20봉 평균)과 MFI · CMF, 가까운 지지 / 저항(`computeMarketReference`), siglens-core
  `detectSignals`의 신호(골든 / 데드크로스(50/200)와 단기(20/50), RSI 다이버전스, MACD 교차, 과매수 / 과매도 등). 화면은 상태를 말로 크게(강세, 과매수, 매집 중, 유입 중), 숫자를 작게
  보여주고, **그 상태가 며칠째이고 앞은 어땠는지**를 최근 60봉의 색 띠와 함께 적는다(core `computeIndicatorStateRuns`). 표시일 뿐이다 — 오래 이어진 상태가 다음 수익률과
  어떤 관계인지는 재 보지 않았다. 계산과 기준선은 siglens-core의 것이다(로컬 재구현 금지). **차트 패턴(이중 바닥, 헤드앤숄더, 컵앤핸들 등)은 AI 분석에서만 나온다** —
  core가 패턴 선별기를 패키지 밖으로 내보내지 않는다. AI 분석은 그 위에 패턴 해석과 가격 레벨을 더한다.
- **지표 창**: 차트 아래에 RSI(14)와 MACD(12, 26, 9)를 봉과 같은 시간축으로 그린다(siglens-core `calculateIndicators`). 하나씩 접고 편다.
- **뉴스**(`api/news.ts`): 뉴스 탭은 고른 종목과 **시장 전체**를 오간다. 시장은 종목 자리에 `MARKET`을 넣은 것이다(`lib/data/fmp-news.ts`의
  `MARKET_SYMBOL`) — 조회, AI 요약, 저장이 종목과 같은 길을 탄다. 최근 머리기사 8건의 링크와, `분석 받기`를 누르면 AI가 읽고 정리한 지금 주가를
  움직이는 것 · 주요 내용 · 예정된 일정. 종목은 review 크론과 같은 `runNewsAnalysis`, 시장은 siglens-core `runMarketNewsDigest`다. AI가 읽은 기사는
  한국어 제목으로 보여준다. 로펌의 원고 모집 광고는 버린다(`lib/data/law-firm-ads.ts`).
- **최근 등락과 뉴스**(`api/moves.ts`, 뉴스 탭의 위): "무엇 때문에 움직였나". 마지막 거래일과 2주 안에 크게 움직인 날마다 종목의 등락, S&P 500의
  등락, 그 장에 나온 뉴스를 한 줄에 놓는다. 시장도 평소보다 크게 같은 방향으로 움직였으면 그렇게 적고 시장 뉴스를 붙인다. AI 없이 siglens-core
  `alignNewsWithPriceMoves`가 정한다. 뉴스가 원인이라고 말하지는 않는다 — 그날 나온 뉴스를 보여줄 뿐이다.
- **보유와 손절 · 익절**(`src/components/MyPosition.tsx`, `StopTargetForm.tsx`): 들고 있는 종목이면 어느 탭에서나 종목 머리 아래에 수량 · 평단 · 손익 · 걸어 둔 손절과 익절이 보이고,
  수동 몫이 있으면 그 자리에서 현재가나 내 평단에서 몇 %, 분석이 낸 가격, 직접 정한 가격으로 건다. 새 주문 종류가 아니라 **매도 예약 둘**이다(30일). 익절은 증권사에 지정가로 걸리고, 손절은 서버가 지켜본다(아래 예약).
  이미 보유 수량만큼 걸려 있으면 하나 더 걸지 않고 **걸어 둔 것을 옮긴다**. 같은 수량의 둘은 따로 걸어도 한 짝(`conditional_orders.group_id`)이 되어, 하나가
  **체결된 만큼** 서버가 나머지를 줄이고 다 팔렸으면 취소한다. 체결되지 않았으면(거부 · 거절 · 취소) 짝은 그대로다 — 한쪽이 거절됐다고
  다른 쪽 보호까지 사라지면 안 된다. 평단은 내 몫의 것이다: 증권사는 계좌 전체의 평단만 주므로 봇이 산 값을 서버가 뺀다(`api/accounts.ts`의 `manualAvgPrice`). 결과를 모르는 봇 매수가
  섞여 셀 수 없을 때만 "봇 포함 평단"이라고 적고 계좌 전체의 것을 쓴다.
- **예약**(`api/conditions.ts`, `conditional_orders`): 화면을 닫아도 유효한 **수동 주문의 예약**이다. 조건은 넷이다 — 가격이 이 값 이상 / 이하 ·
  **시가 또는 전일 종가보다 몇 %**(날마다 그날 값으로 다시 계산한다) · 장 시작(개장 1분 뒤) · 장 마감 직전(5분 전). 현재가 · 내 평단에서 몇 %는 화면이 고를 때 가격으로 바꾼다.
    - **지정가로 걸 수 있는 것은 증권사의 정식 주문이 되고, 장을 가리지 않는다**(`api/_lib/resting.ts`, `api/cron/resting.ts`): 지금보다 비싸게 파는 익절과 싸게 사는 매수. 열려 있는 장(데이장 · 프리장 · 정규장 · 애프터장)이면 거는 그 자리에서, 모두 닫혀
      있으면 다음에 열리는 데이장 1분 뒤에 나가고 증권사 앱에도 보인다. 그 장에서 받지 않으면 다음 장에 다시 내고, 정규장에서까지 받지 않으면 그날은 아래처럼 지켜본다. 당일 주문이라 기간이 남았으면 날마다 다시 건다. 두 증권사 모두 데이장에 낸 것을 그날의 끝까지 둔다(토스는 19:50, 메리츠는 20:00(ET); 토스의 명세는 정규장이 끝날 때라고 해서, 그때 거두면 애프터장에 한 번 더 건다).
      30일짜리도 데이장부터인 것은 운영자 결정이다(2026-12-25): 정규장이 더 좋은 값에 열리는 날에도 그 전에 적은 값에 먼저 체결될 수 있다. 시가 · 전일 종가 대비 %는 그 값이 정해지는 정규장부터다. 증권사 앱에서 취소하면
      예약도 끝나고(다시 걸면 안 된다; 토스는 누가 거뒀는지 말해 주지 않아, 정규장이 끝난 뒤 30분과 애프터장의 마지막 1분에 취소한 것은 토스가 거둔 것으로 보고 다시 건다), 일부만 취소하거나 정정하면 그 수량과 값을 따라간다. 앱에만 두고 지켜보면 1분 사이에 스친 값을 놓치고, 증권사 앱에는 아무것도 없다.
    - **나머지는 서버가 정규장 중 1분마다 지켜보다 시장가로 낸다**(`api/cron/conditions.ts`): 손절, 값을 뚫으면 사는 매수, 장 시작, 장 마감. 메리츠에는 그런 주문이 없다. 가격은 두 번 읽어 둘 다 맞을 때만
      내고, 시세를 못 읽으면 넘긴다. 체결가는 조건 가격과 다를 수 있다.
    - 화면은 예약마다 지금 어디에 있는지 적는다: 증권사에 주문됐는지, 언제 되는지, 앱만 지켜보는지, 왜 아직인지.

  어느 쪽이든 매매 화면의 주문과 같은 함수(`sendQueued`)로 나가므로 같은 규칙을 탄다: 봇의 주식은 팔지 않고, 봇의 장부에 닿지 않고, `trading_mode`·킬 스위치와 무관하다(가상 계좌가 아니면 실제 주문).
  주식 분할이 있으면 걸려 있는 예약의 가격과 수량을 새 기준으로 바꾼다(아래 §주식 분할).
  시세는 **오늘 장의 것인지 확인하고** 쓴다: 가격 예약은 개장 전의 시각이 찍힌 시세를 넘기고(밤사이 오른 종목에 어제 종가보다 높게 건 손절이 개장하자마자 나가지 않게),
  시가와 전일 종가는 더 엄격하게 본다(`api/_lib/session.ts` — 개장 직후의 묵은 시세에는 어제 가격과 그저께 종가가 들어 있다).
  **예약은 다 체결될 때까지 살아 있고, 그 수량은 언제나 아직 체결되지 않은 수량이다.** 두 번 나가지 않는 것은 예약 하나에 끝나지 않은 주문이 하나뿐이기 때문이다(DB의 부분 유니크 인덱스, 주문은 내기 전에 적는다). 시장가가 거부되면 `failed`로 남기고 다시 두드리지 않는다(호출 한도, 연결 실패, 막고 있는 주문의 취소가 늦는 것처럼 나가지 못했을 뿐이면 다음 분에 다시 낸다).
  예약 매도는 **팔 수 있는 만큼만 판다**: 걸어 둔 뒤 일부를 먼저 팔았으면 남은 것만 팔고, 걸어 둔 지정가 매도나 매수가 막고 있으면 그것을 취소하고 판다(손절이 닿으면 익절부터 취소한다). 취소가 늦거나 증권사 앱에서 건 주문이
  묶고 있어 팔지 못한 나머지, 냈는데 체결되지 않고 끝난 나머지는 그 예약에 남아 다시 판다. 팔 주식이 없다는 답은 두 번 이어서 볼 때만 믿는다. 짝(손절 · 익절)은 체결된
  수량만큼 줄고, 그 종목의 내 주식을 다 팔면 남은 손절 · 익절도 취소한다. 증권사 앱에서 다 팔았으면 reconcile이 취소하고
  (13 ~ 21시 UTC에 10분마다), 그보다 먼저 앱에서 다시 사면 사기 직전에 취소한다. 봇의 매도가 아직 장부에 오르지 않은 동안에는 내 수량을 셀 수 없어 다음 분에 다시 본다. 걸려 있는 동안 가격 · % · 수량을 고칠 수 있다. **나눠 걸기**는 새 주문 종류가 아니라 가격을 나눠 놓은 예약 여러 개다(`src/lib/trade.ts`의
  `splitRows`, 2 ~ 5회; 누르면 3회로 채워지고, 회차마다 가격과 수량을 직접 고칠 수 있고, 서로 묶지 않는다). 유효 기간은 당일(장이 닫혀 있으면 다음에 열리는 장) 또는 30일(30일 뒤 장의 마감까지), 동시에 50개까지. 알림 메일은 없다(목록에서 본다).
- **즉석 AI 분석**(`api/analysis/trigger.ts`): 고른 종목의 기술적 분석(보고 있는 시간축) 또는 종목 · 시장의 뉴스 분석을 지금 돌려 저장한다 — 봇의 신호가 없던 종목에도 AI 작도가 생긴다.
  review 크론과 같은 러너·같은 등급(`ANALYSIS_TIER`)으로, 요청한 회원(로그인한 운영자)의 id를 실어 낸다. 주문과 무관하다.
  **작도는 회원 등급의 분석에서 나온다**: siglens-core는 비회원(`free`)에게 지지·저항·진입·손절·목표를 잠그고 회원(`member`)부터 연다 —
  분석 등급을 내리면 작도가 패턴 선만 남는다(`api/_lib/__tests__/chart-drawings.test.ts`가 고정한다).
  30분 안에 받은 분석이 있으면 알려 주고, 한 번 더 누르면 재분석한다. 동시에 2건까지만 돈다.
- 아직 없는 것: 예약 발동 알림, 정규장 밖의 시장가 주문.

## 주식 분할

10:1 분할로 가격이 1/10이 되면 옛 기준의 재난 손절과 손절 예약이 모두 "닿은 것"이 된다. 서버가 분할을 알아보고, 그 가격으로 판단하기 **전에** 장부를 새 기준으로
맞춘다(`api/_lib/stock-splits.ts`): 모든 계좌의 봇 포지션(수량 · 평단 · 손절가), 수동 몫, 가상 계좌의 보유, 걸려 있는 예약(가격 · 수량). 무엇을 바꿨는지 메일로 알린다.

- **근거가 둘 있어야 분할이다**: 분할 목록(FMP)과, 우리가 직접 본 가격 또는 증권사의 수량. 목록은 날짜가 하루 틀리고 같은 분할이 두 번 적히고 하지 않은 분할도 적혀 있다(2026-12 실측).
  가격만 보면 진짜 폭락과 가를 수 없다. **목록에 없는 폭락은 폭락이다 — 손절은 그대로 나간다.** 분할 전날이나 며칠 뒤의 폭락도 그 분할로 읽지 않는다.
- 분할 전 가격은 우리가 적어 둔 것(`price_marks`)만 믿는다. FMP는 분할 당일에 지난 일봉과 전일 종가까지, 첫 체결 전에는 어제 시각 그대로 마지막 가격까지 새 기준으로 바꿔 준다.
- 가릴 수 없는 동안(목록을 못 읽는다, 날짜가 하루 다르게 적혔는데 전일 종가가 아직 옛 기준이다, 가격이 바뀌어 왔는데 체결 시각을 모른다)에는 개장 뒤 30분까지 그 종목을 가격으로
  판단하지 않고, 그 뒤에는 진짜로 움직인 것으로 본다(원칙 7 — 그것 때문에 손절을 하루 종일 막을 수 없다). 오늘 체결이 아직 없는데 가격이 바뀌어 있으면 첫 체결까지 기다린다: 거래 없이 진짜로 움직일 수는 없다.
  장 시작 예약은 5분까지 기다린다. 끝내 모르면 파는 것은 내고 사는 것은 내지 않는다.
- **정규장이 열리기 전(데이장, 프리장)에는 분할일 수 있는 종목의 지정가를 내지 않는다**(`mayBeSplit`). 새 기준은 그날의 데이장부터인데 예약을 바꾸는 것은 정규장의 첫 체결을 본 뒤라, 옛 값으로 내면 곧바로 체결될 수 있다. 이 장의 체결이 앞 장에서
  적어 둔 가격에서 15% 넘게 벌어졌으면(실적으로 움직인 것도 같다) 정규장을 기다리고 그렇다고 적는다. 가까우면 기준이 그대로라 목록을 묻지 않는다 — FMP가 답하지 않는다고 주문이 밀리면 안 된다. 견줄 것이 없을 때만 목록을 본다.
- **증권사는 새 수량을 늦게, 또는 먼저 반영한다.** 장부에는 반영했는데 증권사가 아직이면 그 계좌에서 그 종목을 팔지 않는다(봇의 청산, 직접 낸 매도, 예약 모두). 증권사에 있는 것은 나누기 전의 주식이라
  새 가격에 팔면 안 되고, 수량을 장부와 견줄 수도 없다. 예약은 실패로 끝나지 않고 다음 분에 다시 본다. 불일치로 알리지도, 손절 · 익절을 "다 팔았다"며 지우지도 않는다. 새 수량을 한 번 보거나 닷새가 지나면
  끝난다. 증권사가 먼저 반영했으면 팔기 전에 장부부터 맞춘다.
- **증권사가 아직인지는 분할 전에 그 계좌에 있던 것과 견준다**(reconcile이 런마다 적어 두는 보유). 장부와 견주면 안 된다. 앱 밖에서 사고판 주식은 장부에 없어, 이미 반영한 것을 아직이라고 읽어 손절을 며칠씩 막거나
  그 반대가 된다. 견줄 기록이 없으면 아직이라고 하지 않는다.
- **분할 앞뒤에는 예약을 걸거나 고칠 수 없다**(전 장이 끝난 뒤부터 개장 30분 뒤까지, 이미 장부에 반영했으면 개장까지). 화면의 가격과 증권사의 수량이 따로 바뀌어, 그때 정한 "5주, 95달러"가 어느 기준인지 알 수 없다. 걸려
  있던 것은 분할을 반영할 때 함께 바뀌고(증권사에 옛 가격으로 걸린 주문이 남아 있으면 취소하고 새로 건다), 취소는 언제든 된다. 목록에 늦게 오른 분할이라 이 시간에 걸린 예약이 있으면 취소하고 메일로 알린다. 증권사가 아직이면 개장 뒤에도 매도 예약은 받지 않는다(화면의 수량이 옛것이다).
- **한계**: 하룻밤에 15%보다 적게 바뀌는 조정(주식 배당, 작은 분사)은 다루지 않는다. 처음 보는 종목은 견줄 가격이 없다(증권사의 수량으로만 안다). 증권사가 분할 날 수량을 언제 바꾸는지는 실제로 본 적이 없다.

## AI Entry Review (기록 전용)

`api/cron/review.ts`가 그날 신호 종목마다 "이 하락은 노이즈인가, 악재인가"를 물어 `trade_audit`에 남긴다.
**주문에 영향을 주지 않고 주문도 기다리지 않는다.** 흐름·승격 기준 → [`api/CLAUDE.md`](api/CLAUDE.md) §AI Entry Review.

## Cron Schedule (요약)

Cron은 node-cron으로 **인프로세스** 실행되고 스케줄은 UTC다 (`server/app.ts`의 `CRON_JOBS`):
`execute`(5분 호출, 5·10분 게이트), `reconcile`(10분), `digest`(매시, 설정 시각 `digest_hour_kst` 이후 하루 1회 발송), `review`(10분, 16-21 UTC),
`conditions`(1분, 13-21 UTC — 손절 등 지켜보는 예약), `resting`(1분, 온종일 — 증권사에 걸어 두는 예약; 장이 모두 닫혀 있으면 바로 끝난다).
시간당 분석 크론은 없다 — AI 분석은 `review`가 신호 종목에, 그리고 운영자가 매매 화면에서 누른 종목에만 돈다.

- 스케줄 표 → [`server/CLAUDE.md`](server/CLAUDE.md)
- execute의 위험 단계·판단 단계, 차단기, quiet hours(00:00부터 `digest_hour_kst` 전까지, 기본 00:00–09:59 KST) → [`api/CLAUDE.md`](api/CLAUDE.md)

**진입만 막고 청산은 절대 막지 않는다** — 일일 손실/거래 한도, 국면 필터, 예산 전부 진입만 막는다
(원칙 7). 이 규칙은 어느 디렉터리에서 작업하든 유효하므로 여기 남긴다.

---

## Commands

전체 목록은 `package.json`의 `scripts`. 이름만으로는 알 수 없는 것들:

```bash
yarn dev              # Vite dev server — 포트 6270
yarn dev:mock         # MSW 목킹으로 백엔드 없이 UI 개발
yarn start            # tsx server/index.ts — Hono 서버 + cron. 컨테이너가 실제로 돌리는 것
yarn db:seed-operator # 운영자 계정 생성 (OPERATOR_EMAIL / OPERATOR_PASSWORD). 가입 엔드포인트가 없으므로 유일한 계정 생성 경로
yarn db:clear         # 전체 삭제 (확인 프롬프트 있음)
yarn release --ci     # 릴리스 = 배포 트리거. v* 태그 푸시가 .github/workflows/deploy.yml을 돌린다
```

---

## skills/

A **synced copy** of `siglens/skills/` — do not author or edit skill files here. They are
written and digest-maintained in the siglens repo (`yarn skills:digest-update` /
`validate:skills` live there); this repo only ships them so the analysis prompt can load
them at runtime. To pull updates: `rsync -a --delete ../siglens/skills/ ./skills/`.

Skills whose `PROMPT_DIGEST` block is missing fail to load (siglens-core ≥0.42), and the
analysis silently falls back to a degraded prompt — so a stale copy here is a quality
regression, not a crash.

---

## Deployment

Runs on a single EC2 instance behind a Cloudflare Tunnel (no ALB, no inbound ports).
Pushing a `v*` tag triggers `.github/workflows/deploy.yml`: test-gate → arm64 image → ECR →
`infra/aws/deploy.sh` (SSM pull + restart + on-box health check).

- Secrets live only in SSM `/siglens-trader/*`; the container re-reads them on every start.
- Runbook: [`infra/aws/README.md`](infra/aws/README.md). Setup + cutover: [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md).
- Design rationale: [`docs/specs/2026-07-19-vercel-to-aws-migration-design.md`](docs/specs/2026-07-19-vercel-to-aws-migration-design.md).
- `docs/` is local-only except `docs/product/` (`.gitignore`). Links and comments that cite other `docs/` paths in tracked files point at these local-only docs — they resolve on the owner's machine and worktrees, not on a public clone. New worktrees get it via `.worktreeinclude`; the pre-commit hook rejects staged docs outside the allowed paths. Never put runbooks, infra IDs, or strategy evidence in `docs/product/`.
