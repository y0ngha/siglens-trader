# api/ — HTTP handlers (dashboard REST API + cron)

Web-standard `(Request) => Response` handlers. They are **not** a filesystem router: `server/app.ts`
imports each named export and mounts it on a Hono route (`app.get('/api/health', fwd(healthGET))`),
and node-cron calls the cron handlers in-process. A new file is invisible until it is mounted there.

## Handler Pattern

Handlers use the standard Web `Request`/`Response` API, exported as **named HTTP-method
functions** (`GET`, `POST`, …). Do NOT use `export default` — `server/app.ts` imports by method
name, and unit tests do the same (`(await import('../status')).GET`). The convention outlived
Vercel, where a default export was silently treated as the legacy `(req, res)` Node signature.

```typescript
async function handler(req: Request): Promise<Response> {
    // req.method dispatch happens inside; the same handler can back multiple methods
    return Response.json(data);
}
export const GET = handler;   // add `export const POST = handler;` for multi-method routes
```

Single-purpose routes can also export the method function directly
(`export async function GET(req: Request) { ... }`).

## Authentication

- **Dashboard routes**: `isAuthenticated(req)` is async (`Promise<boolean>`) and evaluates, in order:
  1. `DISABLE_AUTH=true` in a non-production environment → pass (ignored in production).
  2. A `trader_session` cookie resolving to a live session row → pass. **This is the primary path.**
     Lookups are cached in-process for 5s because the dashboard polls several endpoints every 10s.
  3. `CF_ACCESS_TEAM_DOMAIN` + `CF_ACCESS_AUD` set *and* a valid `Cf-Access-Jwt-Assertion` → pass.
     Kept so the app works while Cloudflare Access still fronts the origin.

  Returns 403 on failure. There is **no `cf-access-authenticated-user-email` header-trust
  fallback** — with Access removed the origin is directly reachable and that header is forgeable.
- **Caller identity**: `getSessionUser(req)` returns the `SessionUser` behind the cookie, or `null`.
  It ignores `DISABLE_AUTH` on purpose (a flag cannot conjure an identity); `api/auth/me.ts` layers
  a clearly-labelled `DEV_BYPASS_USER` on top for local development only.
- **Auth routes** (`api/auth/*`): unguarded by design — the login form has to be reachable while
  logged out. `login.ts` is throttled to 10 failures per client per 15 minutes.
- **Cron routes**: `verifyCronSecret(req)` checks `Authorization: Bearer <CRON_SECRET>` header
  with a constant-time compare. Returns 401 on failure; a missing `CRON_SECRET` fails closed.
- **`health`**: the shallow check is unauthenticated (uptime monitoring). `?deep=true` is **not** —
  it returns consistency alert strings carrying symbols and idempotency keys, and each call scans
  24h of `order_tracking`/`trades`. Its `version` is the deployed image tag (`APP_VERSION`).

## Config POST Security

The config endpoint uses an allowlist (`ALLOWED_CONFIG_KEYS`) to prevent arbitrary key writes. Numeric keys are
bounds-checked (0 to 1,000,000), and strategy keys carry their own ranges (`NUMERIC_BOUNDS`):

| Key | Range / type | Default |
|---|---|---|
| `trading_mode` | `dry_run` / `semi_auto` / `auto` — crossing the `dry_run` ↔ live boundary is **409 while any position is open** (positions don't record their mode; a live mode would send real sells for paper positions, and `dry_run` would paper-sell real shares). `semi_auto` ↔ `auto` is unrestricted | `dry_run` |
| `trading_enabled` | boolean (kill switch) | true |
| `digest_hour_kst` | integer 1–23 — morning digest hour (KST); quiet hours are 00:00 up to it | 10 |
| `max_trades_per_day` | count | 20 |
| `execute_interval_min` | **5 or 10** only (the decision window needs ≥ 2 ticks) | 10 |
| `dry_run_cash_usd` | USD | 5,000 (seed 25,000) |
| `mr_rsi_entry` | 1–50 | 10 |
| `mr_max_hold_days` | integer 1–60 | 10 |
| `mr_stop_atr` | 0–20 (0 = no disaster stop) | 10 (5 until 2026-10-15) |
| `mr_regime_filter` | boolean | true |
| `mr_soft_regime_enabled` | boolean — SPY ≤ SMA50이면 동시 보유를 아래 값으로 묶는다(신규 진입만, 옵션) | false |
| `mr_soft_regime_max_positions` | integer 1–8 (SMA 기간 50은 상수 `SOFT_REGIME_MA_PERIOD`, 설정 아님) | 4 |
| `mr_enabled` | boolean — RSI(2) 트랙. `false`면 신규 진입만 멈춘다(`mr_track_off`); 손절·규칙 청산은 계속 | true |
| `idx_track_enabled` | boolean — 지수 저가 마감 트랙 전체(가상 장부 + 주문). `false`면 아래 두 주문 스위치도 꺼진 것으로 본다 | true |
| `idx_orders_1x` / `idx_orders_3x` | boolean — 그 묶음(1배: SPY QQQ IWM SMH / 3배: UPRO TQQQ TNA SOXL)의 **실제 주문**. `false`면 그 묶음은 가상 기록만 하고 몫은 개별종목으로 돌아간다 | true |
| `alloc_etf_pct` / `alloc_lev_pct` | integer 0–100, 합 ≤ 100 — 총자산 중 1배·3배 지수 ETF 몫(%). 나머지가 개별종목. 합 ≤ 100은 설정 화면이 두 값을 함께 보고 막는다(이 API는 키를 하나씩 받는다); 합이 넘은 채 저장되면 런타임은 기본값을 쓴다 | 50 / 15 |
| `alloc_cash_bracket` | boolean — 판단 틱의 런 시작 현금이 $3,000 미만이면 그 현금을 1배 묶음에만, $1,500 미만이면 3배 묶음에만 쓴다(`cashBracket`). 진입 예산만 바꾼다 | true |
| `bot_budget_toss` / `bot_budget_meritz` / `bot_budget_paper` | USD 0–1,000,000, or `null` — 그 계좌에서 봇이 쓸 수 있는 돈(`_lib/bot-budget.ts`). `null`은 행을 지운다(제한 없음); 0은 그 계좌의 신규 진입을 끈다. 빈칸을 0으로 바꿔 보내면 봇이 멈추므로 화면과 이 API가 각각 가른다. 손익은 그 행의 `updated_at`부터 센다 — 다시 저장하면 새로 센다 | 행 없음 |
| `mr_weekend_entry_block` | boolean — 내일이 휴장이면 RSI(2) 신규 진입을 내지 않는다(`mr_skip_weekend`). 청산은 계속 | true |
| `dry_run_cost_bps` | 0–100 (one-way) | 10 |

The two `mr_soft_regime_*` keys have **no data migration**: like every `mr_*` key, the runtime reader
(`readMrParams`) falls back to the defaults (OFF / 4) when the row is missing, and the dashboard shows the same
defaults, so an existing production DB needs nothing. `db:seed` inserts them with `ON CONFLICT DO NOTHING`;
the first dashboard save creates the row.

Retired keys (`buy_threshold`, `sell_threshold`, `score_weights`, `confluence_*`, `min_rr`, `min_stop_room_pct`,
`entry_window`, `entry_cooldown_min`, `fixed_exit_enabled`, `stop_loss_percent`, `take_profit_percent`,
`analysis_timeframe`) are rejected as unknown and their stored rows were deleted by migration 0019.
**`mr_slots`, `max_position_size`, `max_total_exposure`, `max_daily_loss_usd` are rejected too (2026-10-05)** — the
slot count and the three USD caps are derived from account equity every run
([`docs/specs/2026-10-05-equity-scaled-sizing-design.md`](../docs/specs/2026-10-05-equity-scaled-sizing-design.md)).
Their stored rows are left in place (nothing reads them; a data-only migration was not worth its snapshot risk).
The endpoint **rejects** bad values rather than coercing them — the runtime readers (`api/_lib/mr-config.ts`,
`parseExecuteInterval`) fall back to defaults only as defense against a corrupt row, and using that fallback here
would hide the operator's typo.

Watchlist cap: **50** (`MAX_WATCHLIST_SIZE`). It was 5 while every symbol cost hourly LLM calls; the rule is
price-only now and AI runs only on signals. Raised 30 → 50 (2026-10-01) for the 40-symbol universe (current 18 +
semis 9 + software 13): 8 slots, 2018–2026.09 annual 8.9% → 14.7%, MDD 23.3% → 21.6% in backtest. Analysis types: `technical`, `news`, `fundamental`, `entry_review`.

## Market calendar

`isEtRegularSessionOpen` (siglens-core ≥0.44) knows NYSE holidays and 13:00 half days, so the
session gate at the top of every cron now closes the market on Thanksgiving and after an early
bell — **in every mode, dry_run included**. Before 0.44 it read weekday + clock only, and the
`isUsMarketOpen()` broker call in `execute` was the sole holiday defense, which left dry_run (and
the analysis crons that existed then) running on closed days.

That broker call stays, with a narrower job: **unscheduled closures** (a national day of mourning).
Those cannot be derived from rules and reach core's literal list only when someone updates it, so
the live-order path asks the broker directly. The review cron has no session gate — it only reads
today's recorded signals, so on a closed day there is nothing to review.

**`reconcile` deliberately has no session gate.** Its job is order aftercare, not market activity:
an order placed Friday afternoon and left unfilled needs its 30-minute timeout processed over a
long weekend, and this cron is the only thing that does it. Gating it on the session would take
the safety net down exactly when it has the most to do.

What it *does* skip on a closed day is the **broker holdings comparison** — and only when there is
nothing to reconcile (no in-flight orders, nothing recovered **and nothing failed to recover** this
run; a failed recovery means the books are already known to disagree). Broker holdings move on
fills, and a closed market has none, so the same question asked 39 times in a day has the same
answer 39 times; each one is a broker API call. The previous session's runs already compared and
the next session's will again, so the skip delays nothing that could have changed. The audit row
records `summary.holdingsCheckSkipped: 'market_closed'` so a quiet day is distinguishable from a
broken check.

The comparison (`diffHoldings`) only looks at the bot's open positions. Bot buys always leave an
`order_tracking` row, so shares beyond the bot's position are the operator's own purchase — in this app
or the broker's, in a watchlist symbol or not — and are neither reported nor adopted. Two things are
still mailed: shares that may belong to a bot order whose outcome never reached the ledger
(`orphanMessages` over `getUnbookedBotQuantities`: in flight, or `needs_review` / `timeout` within 7
days), and an undetected split — the same cost with a share count 15% or more apart (bot-only symbols
in `diffHoldings`; symbols the operator also holds in `mixedSplitMessages`, against the holdings the
previous run recorded, so that one is mailed once).
The mismatch mail is deduped per ET day by a hash of its sorted content (`claimOnce`) — a changed
mismatch mails at once, an unchanged one at most daily; a failed send releases the key so the next
run retries. `summary.holdingsMismatches` still counts every run.

## Per-account crons

`execute`, `reconcile`, `conditions` and `resting` are exported as `perBroker(handler)` (`api/_lib/brokers.ts`): with `BROKER=toss,meritz`
the handler runs once per account, isolated, each inside that account's context (`runWithBroker`). Everything below
this heading describes one account's run.

- **The scheduler fires one tick per account** (`CRON_JOBS[].perAccount` → `/api/cron/execute?broker=<name>`), so
  node-cron's `noOverlap` is per account. One combined tick would let a slow account (a run may take up to its 900s
  deadline) swallow the other account's next ticks — no disaster-stop check, and possibly the day's decision retry.
- Called over HTTP without `?broker=` the handler runs every account in parallel: a throw in one account becomes that
  account's `{ error }`, the others finish, and the response is `{ brokers: { toss: …, meritz: … } }` with the worst
  status code. With one account (or `?broker=`) the handler's response is returned unchanged; an unconfigured name is 400.

Per account: the Redis lock (`cron:execute:lock:<broker>`, `cron:reconcile:lock:<broker>`), the once-a-day mail keys
(`brokerKey`), the `cron_runs` row (`broker` column — so the once-a-day decision, the carried slot count, the soft
regime lock and the no-price streak are per account), cash, equity, sizing, exposure and both daily limits.
Shared: config, the watchlist, quotes and daily bars (FMP calls are bounded by the process-wide semaphore), and the
index track's virtual ledger — only the **first** account's run writes it. Mail subjects carry the account
(`[Trader/meritz]`) when more than one is configured. The digest's `no_decision` check requires a finished decision
on **every** account.

## Execute Cron Flow

Design: [`docs/specs/2026-09-24-daily-mean-reversion-design.md`](../docs/specs/2026-09-24-daily-mean-reversion-design.md) §4.
The handler decides; `api/cron/_orders.ts` executes (dry_run ledger tx / semi_auto approval / auto broker order +
`order_tracking` + partial/rejected/needs_review handling — moved verbatim from the old handler).

0. **Interval gate** — node-cron fires every 5 min (`2-59/5`); `execute_interval_min` (5 or 10) decides whether the
   tick runs. Before the audit row. `?force=1` bypasses it.
1. **Decision tick?** — inside the last 20 minutes before the close (`minutesUntilUsMarketClose`, so early closes
   move the window) on a trading day, **and** no execute run since ET midnight has `summary.decisionPhase = 'done'`.
   A lookup failure counts as "not done": deciding twice is guarded (below), skipping a day is not recoverable.
2. **Idle exit** — not a decision tick and nothing held → return **without an audit row**.
3. Audit row, session gate (`market_closed`), lock `cron:execute:lock` (30 min TTL, 900s run deadline),
   kill switch (stops everything, exits included), expire pending approvals.
4. Quotes (`fetchLivePriceDetail`, with `previousClose`) for held symbols + in-flight orders (+ watchlist + SPY on a
   decision tick). Failures are fetched once more after 5s. On a decision tick a quote more than 25% from its
   previous close is re-fetched and kept only if the two agree within 2% — otherwise it is treated as missing
   (`reason: 'unconfirmed_divergence'`): a corrupt tick must not become today's close for an entry or an MA5 exit.
4s. **Stock splits** (`_lib/stock-splits.ts` `settleSplits`, before anything is judged by these quotes) — reflects a split in the ledger, then
   re-reads the open positions. A symbol whose overnight jump could not be told apart from a split (within 30 min of the open), or whose ledger
   update failed, is not judged this tick (`skipped_split`, one mail a day). It never counts as a missing price, so the loss breaker does not
   market-sell it. A throw here never stops the exits.
4a. **Sizing** (`lib/strategy/sizing.ts`) — equity = cash (`getAvailableCashUsd`, capped by the account's bot budget:
   `budgetCash(cash, readBotBudget, committed)`, committed = cost of open positions + in-flight buys + pending approvals) + open
   positions at live price, fixed for the run. A failed budget read, or a budget with an in-flight buy whose price is unknown → cash unknown
   (nothing is bought, the window retries; exits run). Equity itself is not reduced by the buys still out — that money is the bot's too, and
   reducing it would shrink the slot and the recorded loss limit on every retry (a queued buy could block its own approval).
   `summary.botBudget = { usd, realized, since, committed }`. **Any held position without a live price → equity unknown** for the tick (an avg-price mark inflated
   it by the dip, 2026-10-16 $4,079 → $4,300): the loss limit comes from the last record and nothing is bought. Slot count K: on a decision tick with known equity, from the watchlist quotes
   (largest K ≤ 8 whose slot buys ≥ 1 share of 75% of them); otherwise carried from the latest `slotsSource = 'prices'`
   record (`getLatestSizing`), else 8. Caps: per-symbol = slot ∧ $25k, total = equity ∧ $110k, daily loss = per-symbol
   × 16%. Unknown cash → loss limit from the record's equity (none → no loss check). Written to `summary.sizing`; with a bot budget
   `summary.sizing.account = { equity, slots }` also keeps what the account would have without it (the forced-exit threshold, step 5).
5. **Breakers** — daily trade limit, realized loss, then realized + **today's** unrealized change
   (`lib/strategy/daily-loss.ts`). A tripped loss breaker blocks entries and sets `forceFullExit`. With a bot budget the two part: entries are
   blocked by the budget's limit, `forceFullExit` by the limit the account would have without it — a budget must not create sells. When only the
   latter trips (budget 0) the mail and the run record say so without mentioning entries. Breach
   and quote-divergence mails go **once per ET day** (`claimOnce`).
6. Live modes ask the broker for unscheduled closures (`isUsMarketOpen`). A failed lookup blocks **entries only**
   (`entriesBlockedBy: 'market_status_unavailable'`, one mail per ET day, decision not marked done) — it used to
   skip the whole tick, disaster stops included. If the market really is closed the broker just rejects the sell.
7. Exposure (cost basis + in-flight buys + pending approvals). Cash for in-run spending comes from step 4a. Every entry goes through `enter`,
   which takes its cost off both; an order that **threw** counts as spent (it may have filled), as it will on the next tick's in-flight list —
   the broker cannot stop the next one while the account still holds dollars outside the budget.
8. **Risk phase (every tick)** per held position: skip if a sell is in flight or queued for approval; fill an empty
   `stop_price` from daily bars (ATR14 before the entry date × `mr_stop_atr`; bars unavailable → `stop_backfill_failed`
   + one mail per symbol per ET day); no price → `skipped_no_price` (auto under the loss breaker exits at market
   `mr_forced_exit` only when the price was also missing on the **2 previous execute runs** — `getNoPriceStreak`,
   `detail.noPriceStreak`; streak lookup failure holds); price ≤ `stop_price` → **re-fetch the quote**: still ≤ stop
   (or the re-fetch fails) → full exit `mr_stop_atr`, recovered → `stop_unconfirmed` + one mail per symbol per ET day.
   Quotes that fail in the prefetch are fetched once more after 5s (`fmpGet` alone retries 429 for only ~2s).
9. **Decision phase (once a day)** — daily bars for SPY + held + watchlist (`lib/analysis/daily-bars.ts`, today's
   close = live price). Held positions: no live price or bars unreadable → `mr_data_error` (the window's next tick retries;
   never a forced sell); otherwise `evaluateRuleExit` → `mr_exit_ma5` / `mr_exit_time` / `mr_hold`.
   Entries: SPY bars **or SPY live price** unreadable with the regime filter on → one `mr_data_error` row, no entries;
   symbols sold today (ET, trades or live sell orders — `getSymbolsSoldSince`) → `mr_hold` `sold_today` (query failure
   → `mr_data_error`, no entries); SPY < SMA200 → one
   `mr_regime_off` row; with `mr_soft_regime_enabled` the same SPY read also feeds the soft cap (SPY unreadable + hard filter on → the same
   `mr_data_error`; cap only → cap assumed active, see §Soft regime cap); otherwise signals ranked by RSI(2) → `mr_skip_breaker` (entry block) /
   `pending_order_in_progress` (in-flight buy incl. `error`, or needs_review — **the idempotency guard for a retried
   decision**) / `pending_exists` (semi_auto) / `mr_skip_soft_regime` (soft cap, see below; checked before the equity check so a cut signal never causes an
   `equity_unavailable` retry) / `mr_data_error` `equity_unavailable` (cash unknown — fail closed, the
   window retries) / `mr_skip_budget` (`planEntry` quantity 0) / kill-switch re-check /
   `executeEntry` → `mr_buy` (or the order outcome's action); every entry-signal row carries `detail.mr.signal = true`.
   Before each order the phase re-reads `minutesUntilUsMarketClose`; ≤ 1 → stop submitting, `summary.closeCutoffHit`.
10. `summary.decisionPhase = 'done'` only if: no run-deadline hit (quote prefetch included), no close cutoff, and no
    `mr_data_error` in this run — so the window's next tick retries a transient FMP failure.
11. `finishCronRun` + `cron_decisions` (every decision carries `detail.mr`).

## AI Entry Review (review cron)

`api/cron/review.ts` — **record-only**; it never touches an order. Every 10 min 16–21 UTC it picks today's signal
decisions (rows with `detail.mr.signal = true`, whatever action the order path left — `auto` overwrites `mr_buy`
with `order_submitted` etc.), deduped to one per symbol, without a `trade_audit` row keyed `review-<ET date>-<SYMBOL>`,
up to 5 per run. The key is re-checked after the lock (a previous run may have just finished it). Reviews that run
after the regular close record `afterClose: true` on the decision row. Nothing pending → no audit row. For each: reuse today's technical (1Day) / news / fundamental rows or
run them (`lib/analysis/run-*.ts`, saved to `analysis_results` with `timeframe = '1Day'`), then
`runEntryReview` (`lib/analysis/entry-review.ts`, `callAnalysisAi`, pro tier, reasoning off) and write
`trade_audit` kind `entry_review` — **also on error**, so a failing signal is not retried every tick.
Output: `{ fraction, dropCause: noise|news|earnings|macro|unknown, confidence, reason }`.
The model is `analysis_model_config['entry_review']`.

**승격 기준**: 신호 30건이 쌓이면 AI가 거부한 쪽(`fraction 0`)과 나머지의 규칙 수익률을 비교해 거부권·비중으로
승격할지 정한다(루트 원칙 13).

## Soft regime cap (옵션)

SPY 종가(판단 틱 실시간 가격으로 오늘 봉을 대체 — SMA200 필터와 같은 계열)가 SPY SMA50 **이하**(같으면 포함)이면
열린 포지션이 `mr_soft_regime_max_positions`에 닿을 때까지만 새로 산다. 계산은 `lib/strategy/mean-reversion.ts`의
`readRegime`(SMA50, 같은 SPY 일봉 — SMA200이 이미 ≥ 200봉을 요구하므로 추가 조회 없음)과 `softRegimeCap`(순수)이고,
execute는 진입 루프에서 여유(`room`)를 소진한 뒤의 신호를 `mr_skip_soft_regime`으로 자른다. 순위(RSI(2) 낮은 순)는
그대로라 캡은 뒤쪽 신호만 자른다.

- **fail 동작**: 하드 필터(`mr_regime_filter`)가 켜져 있으면 SPY 일봉 또는 실시간 가격이 없을 때 종전 그대로 그날 진입 전체를
  막고 `mr_data_error`(`detail.regime: 'unavailable'`)를 남겨 창의 다음 틱이 재시도한다. **캡만 켜져 있고 하드 필터가 꺼진 경우**
  (비례성): 진입 전체를 막지 않고 캡을 **활성으로 가정**해 여유 `max(0, cap − 열린 포지션)` 안에서 진행한다
  (`softRegime.assumed = true`, `reason: 'spy_unavailable_assume_active'`, `regime: 'unavailable'`). 이때도 `mr_data_error`
  행(`assumedCap: true`)을 남기되, **진입이 하나라도 나갔으면 판단을 'done'으로 남기고**(재시도하면 같은 날 두 번째 판단이 이미 낸
  진입 위에 또 산다), **하나도 없었으면 'done'을 남기지 않아** 다음 틱이 실제 SPY로 다시 본다. 청산은 SPY와 무관하게 계속 돈다.
  받아들인 트레이드오프: 'done'으로 남긴 날 가정 캡이 자른 신호(`mr_skip_soft_regime`, `summary.softRegime.signalsCut`)는 실제 SPY가
  50일선 위였더라도 그날 다시 보지 않는다 — 이중 매수보다 덜 사는 쪽을 택했다.
- **같은 날 재사용**: 판단이 재시도되는 날 SPY가 50일선 경계를 오가면 캡이 켜졌다 꺼질 수 있으므로, 같은 ET 날짜의 앞선 execute 런이
  `summary.softRegime`에 남긴 **첫 실제 판독**(`assumed`가 아닌 것)의 `active`를 그대로 쓴다(`getFirstSoftRegimeActiveSince`,
  `softRegime.locked = true`). 앞선 판독이 없거나 조회가 실패하면 지금 판독을 쓴다. 재사용하는 것은 `active`뿐이다 — 상한·열린 포지션 수는
  매번 새로 센다.
- **열린 포지션 수**: 오늘 청산이 **실제로 나간** 종목만 뺀 보유(체결, 또는 auto 주문 접수 `order_submitted`/`order_partial`; 거절·`needs_review`·
  semi_auto 승인 대기 매도와 앞선 틱의 미체결 매도는 계속 보유) + 아직 포지션이 아닌 in-flight 매수(auto 미체결, semi_auto 승인 대기) +
  `needs_review` 심볼(브로커에 살아 있을 수 있음). 세 집합은 심볼로 중복 제거한다.
- **칸 사용**: 주문이 나간 진입(체결·접수·승인 대기)이 칸을 쓴다. `executeEntry`가 호출된 뒤 **던지면** 주문이 나갔는지 모르므로 칸을
  쓴 것으로 센다(안 세면 다음 신호가 캡을 넘긴다). 호출 전에 던진 경우(승인 대기 조회 실패 등)는 세지 않는다.
- **기록(원칙 3)**: 켜져 있으면 모든 신호 행의 `detail.mr.softRegime = { active, spyPrice, spySma50, cap, openPositions, room,
  assumed, locked }`(가정 캡이면 `regime: 'unavailable'`, `reason: 'spy_unavailable_assume_active'`도 붙는다), 모든 행의
  `detail.mr.spySma50`, 잘린 행의 `detail.mr.reason = 'soft_regime_cap'`, 런 요약 `summary.softRegime`(위 필드 + `signalsCut`).
  가정 캡 틱의 `mr_data_error` 행은 같은 객체를 `detail.softRegime`(최상위)에 싣는다. `summary.softRegime.assumed = true`인 런은
  같은 날 재사용(`getFirstSoftRegimeActiveSince`) 대상이 아니다. 꺼져 있으면 `summary.softRegime`이 없다.
- 잘린 신호도 `detail.mr.signal = true`라 AI 리뷰(기록 전용)는 그대로 돈다.

## 매수 가능 현금

**매수 가능 현금은 세 모드 모두 같은 뜻의 숫자다 — "지금 쓸 수 있는 돈".**
계산은 `api/_lib/cash.ts`의 `getAvailableCashUsd` 하나뿐이고 **execute cron과
`/api/status`(대시보드 `보유 현금`)가 그 함수를 공유한다.** 계좌에 봇 예산이 있으면 사이징은 이 현금이 아니라 예산에서 남은
만큼까지만 쓰고, 대시보드는 그것을 `봇 예산`으로 따로 적는다(`accounts[].botBudget`: 손익을 더한 `limit` · 손익 `realized` · 저장한 때 `since`; 산 원가는 예산이 없어도 `accounts[].invested`). 두 벌로 두면 화면에 찍히는
현금과 실제 사이징이 쓰는 현금이 조용히 갈라진다 — 대시보드가 "$4,500 있음"이라 하는데
주문은 다른 예산으로 나가는 상태가 된다.

| 모드 | 출처 | 조회 실패 시 |
|---|---|---|
| `auto` | 브로커 실잔고 `getBuyingPower('USD')` | `null` → **fail closed** (그 런의 매수 전부 skip) |
| `semi_auto` | 같음 — 승인 시점에 실주문이 나가므로 실계좌 현금으로 사이징해야 한다 | `null` → 총자산을 모르므로 판단 틱이 진입하지 않는다(`equity_unavailable`, 2026-10-05) |
| `dry_run` | `dry_run_cash_usd`(예치금, 기본 $5,000) + **체결 원장 순현금흐름** | 원장 조회 실패 → 흐름 0, 예치금 그대로 |

`dry_run` 잔고는 컬럼에 저장하지 않고 `trades`에서 도출한다(`getDryRunCashFlowUsd`) —
저장 잔고는 갱신 누락·롤백으로 원장과 어긋날 수 있고 한 번 틀어지면 스스로 복구되지 않는다.
매도가 현금을 되돌려주므로 **손익이 그대로 반영된다**: 이익 난 계좌는 현금이 예치금을 넘는다.

**노출을 따로 빼지 않는다.** 매수는 원장에서 이미 차감됐고 노출은 그 현금이 형태를 바꾼
것이다. 둘 다 빼면 같은 돈을 두 번 센다 (예치금 $5,000 → $1,000 매수 → 현금 $4,000 +
노출 $1,000 = 총액 $5,000). 런 안에서는 매수마다 차감한다 — 그러지 않으면 한 런의 매수 여러
건이 전부 같은 잔고를 보고 승인된다. semi_auto 승인 요청도 계획 금액만큼 현금에서, auto 미체결 매수도
계획 금액만큼 노출에서 런 안에서 차감한다(판단 단계가 한 런에서 여러 종목을 산다).

dry_run 체결가에는 `dry_run_cost_bps`가 붙는다(매수 ×(1+c), 매도 ×(1−c)) — 현금 원장과 실현 손익이
같은 가격에서 나와야 어긋나지 않으므로 trade·포지션·알림 모두 그 값을 쓴다(`api/cron/_orders.ts`).

> **운영 주의 — Toss는 IP 허용목록을 쓴다.** 로컬에서 `/oauth2/token`을 호출하면
> `403 access_denied / "IP address not allowed"`가 난다(2026-08-22 확인). 프로덕션 EC2의 IP만
> 등록돼 있다는 뜻이고, **그 IP가 바뀌면(인스턴스 교체·EIP 변경) `auto`는 매 런 fail closed로
> 매수가 전부 막힌다.** 증상은 `skipped_no_buying_power` 감사 행뿐이라 조용하다.
> 실거래 전환 전에 EC2에서 `getBuyingPower('USD')`가 실제로 값을 내는지 확인할 것.

**노출 한도는 투입 원가 기준이다 (2026-08-17 변경).** `existingSymbolExposure`와
`currentExposure`는 `avgPrice × quantity`, 즉 **투자 금액**이다. 종전에는 `currentPrice ×
quantity`(평가액)였는데, 그러면 가격이 내릴수록 남은 예산이 커진다: 한도 $1,000에 $100로 10주를
산 뒤 주가가 $50이 되면 평가액 $500 → "예산 $500 남음"이 되어 10주를 더 살 수 있고, $25에서
반복하면 한도 $1,000짜리 종목에 원가 $2,000 이상이 들어갔다. 한도가 실제로 아무것도 한정하지
못한 것이다. 설정 라벨("종목당 최대 **투자 금액**")과도 어긋났다.

부수 효과로 노출 계산 루프의 시세 조회가 사라졌다 — 원가는 DB에 이미 있다. 청산 시에도 판
가격이 아니라 그 주식의 **원가**만큼 노출을 줄인다. 미실현 손익 차단기는 별개다: 그쪽은
평가액을 봐야 하므로 여전히 실시간 시세를 쓴다.

## 수동 청산 / 승인 (dashboard 경로)

수동 청산과 승인은 **그 행의 계좌**(`positions.broker` / `pending_orders.broker`) 컨텍스트에서 돈다 — 매도 주문,
in-flight 가드, 손실 한도 기록이 모두 그 계좌의 것이다.

`POST /api/positions/:id/close`는 **`dry_run`이 아닌 모든 모드에서 브로커 주문을 낸다.**
`semi_auto`도 승인 경로(`shouldPlaceLiveOrder = semi_auto || auto`)가 실주문을 내므로 그 모드의
포지션은 실계좌에 실재한다 — DB만 닫으면 손절·강제청산 어디에도 닿지 않는 유령 보유가 된다.
같은 이유로 이 엔드포인트는 execute의 매도 경로와 같은 가드를 갖는다: 같은 심볼의 in-flight
매도(`submitted`/`pending`/`partial` — **`error`는 제외**, 결말 미확정 한 건이 30분 동안 수동
청산을 막는 것은 원칙 7 위반이다)가 있으면 409, `getSellableQuantity` 클램프, 그리고 체결
확정(`filled`) 기록은 booking 트랜잭션 **안에서** — 밖에 두면 booking이 경합으로 롤백됐을 때
"trade 없는 filled" 행이 남고 reconcile 자동 복구가 그 행을 근거로 다른 포지션을 건드린다.

**앞선 매도의 결말을 모르면 직접 산 주식을 빼고 센다**(`_lib/bot-sell.ts`의 `botSellable` — 수동 청산 · 승인 · execute의 매도가 같이 쓴다). 답을 받지 못한
매도(`error`)나 7일 안의 `needs_review` · `timeout`(취소하기 전에 일부가 팔렸을 수 있다)이 있으면 봇의 주식은 이미 팔렸을 수 있고, 장부의 포지션은 그대로다. 그때 증권사의 매도 가능 수량에 남은 것은
수동으로 산 주식이라 그대로 내면 그것을 판다. 수동 몫(걸어 둔 매도가 묶은 만큼은 이미 빠져 있다)을 뺀 만큼만 팔고, 남는 것이 없으면 청산은 409, 승인은 422,
execute는 `skipped_not_sellable`(`order.kept`)이다. 앞선 매도가 있는지 못 읽었으면 막지 않는다(원칙 7). **한계**: 앱에서 산 것만 안다 — 증권사 앱에서 산 주식은
봇의 것과 가를 수 없고, 앱에서 산 주식을 증권사 앱에서 팔았으면 그만큼 봇의 주식을 덜 판다(`manualShortfallMessages`가 알린다).

매도가능 수량이 0이면 409지만, 브로커에 실제로 없는 유령 행을 정리할 길이 막히므로
`{ "force": true }`가 **주문 없이 장부만 닫는** 관리자 경로로 남아 있다(거래 사유에 명시된다).

`POST /api/approve/:id`:

- **미국 정규장이 아니면 거부한다**(409, 대기 주문은 건드리지 않음). 판단이 마감 20분 전이라 승인 요청은 전부
  마감 직전에 생기고, 만료도 `min(15분, 마감)`으로 잘린다 — 마감 뒤 시장가 주문을 막는다.

- 매수 승인의 일일 손실 한도는 **최근 판단 틱의 사이징 기록**(`getLatestSizing({ pricedOnly: true })`)이다. 기록이
  없거나 못 읽으면 한도를 모르므로 409로 거부하고 대기 주문을 되돌린다(fail-closed). 매도 승인은 보지 않는다. 지수 규칙의 1배 묶음은 손실 한도를 보지 않는다(execute와 같은 면제).
- 매도 승인은 **그 포지션이 아직 열려 있을 때만** 낸다. 승인을 기다리는 사이 직접 청산했으면 409로 답하고 요청을 닫는다 — 그대로 내면 계좌에 남은, 운영자가 직접 산 주식을 판다. 청산 주문이 나가 있어도 409(요청은 남긴다). 수량은 지금 포지션까지다.
- 기록되는 `mode`는 **실제 `trading_mode`**다. dry_run 승인을 `semi_auto`로 남기면 시뮬레이션
  손익이 `getTodayRealizedPnl`에 섞여 실계좌 손실 차단기를 오염시킨다.
- 매도 승인도 `getSellableQuantity`로 클램프한다 — 대기 주문은 큐잉 후 승인까지 최대 15분이
  비고, 그 사이 execute가 같은 포지션을 부분 청산했을 수 있다.
- 주문 호출이 **던지면 대기 주문을 되살리지 않는다.** 예외는 "주문이 나가지 않았다"가 아니라
  "결말을 모른다"이고, 토스 멱등키는 10분만 유효해 그 뒤의 재승인은 새 주문으로 처리된다.
  확정은 reconcile이 브로커에 물어서 한다.
- **체결된 뒤 장부 기록이 실패해도 되살리지 않는다**(실주문 모드) — 재승인은 두 번째 실주문이다. 증권사 주문 번호를 `order_tracking`에 남기고
  reconcile이 장부에 올린다. `dry_run`은 나간 주문이 없으므로 대기로 되돌린다.

## 수동 주문 (dashboard 경로)

`매매` 화면의 엔드포인트. 봇의 장부와 분리된다는 것이 설계의 전부다 — 루트 `CLAUDE.md` §수동 매매.

| Route | What |
|---|---|
| `GET /api/quote?symbol=` | **정규장**의 현재가·전일 종가·변동(금액, %), 오늘의 시가 · 고가 · 저가 · 거래량, 회사 이름, `marketOpen`(정규장인가 — 시장가를 낼 수 있는가), `session`(`day` 데이장 · `pre` · `regular` · `after` · `closed` — `lib/market-session.ts`), `tradesAt`(장이 모두 닫혀 있으면 다음에 열리는 장(데이장)의 시작 — 지정가는 그때 나간다; 열려 있으면 null), 다음 정규장의 `opensAt` · `closesAt`(장중의 마감은 오늘 마감; 화면이 "당일"이 언제까지인지 시각으로 적는다), 지금 30일로 거는 예약이 끝나는 `monthUntil`, **`extended`**(정규장 밖에서 지금 거래되는 가격 `{ price, change, changePct(정규장 종가 대비), volume, at(체결 시각), source }`; 모두 닫혀 있으면 마지막 애프터장의 것, 체결이 없으면 null). `price`와 `extended`는 섞지 않는다 — 예약과 봇이 보는 것은 `price`다. **시세는 증권사가 준다**: 정규장 가격은 `_lib/regular-quote.ts`의 `regularQuote`(토스 → 메리츠 → FMP, 증권사마다 1.5초까지; 3분 안에 체결됐고 시가 · 전일 종가까지 있는 답을 받거나 두 곳이 오늘의 같은 체결을 말할 때까지 묻고, 정규장 중에는 가장 최근에 체결된 것을 쓴다; 거기에 빠진 시가 · 전일 종가는 다른 곳의 **오늘** 답에서 채운다), 시간외는 `_lib/extended-price.ts`(모든 증권사에 함께 1.5초까지 묻고 가장 최근 체결, 답한 증권사가 없을 때만 FMP; 3초 돌려쓴다). 시간외를 아무 데서도 못 읽었으면 `extendedFailed: true`(정규장 가격은 그대로 준다). 한산한 종목은 몇 시간 전 체결일 수 있어 화면이 `at`을 적는다. 장이 열렸는데 오늘 체결을 아직 못 받았으면 `waiting: true`(어제 종가다). 가격을 못 읽으면 `price: null`(200) — 0이나 직전 값으로 채우지 않는다. `open`은 오늘 장의 것이 확실할 때만 준다(예약의 기준이 된다) |
| `GET /api/orderbook?symbol=&broker=` | 호가 10단계까지(가까운 것부터)와 그것을 준 계좌(`source`). 고른 계좌가 못 주거나 얕게 주면(토스는 미국 주식에 1단계만 준다) 다른 계좌에도 물어(1초까지) 가장 깊은 것을 쓴다. 1초 동안 돌려쓴다. 줄 계좌가 없으면 `source: null`(200), 아무도 못 줬는데 실패한 계좌가 있으면 502 |
| `GET /api/chart?symbol=&timeframe=&extended=` | 차트 묶음(`extended=1`이면 정규장 밖까지 본다 — `_lib/extended-bars.ts`: 분봉은 04:00 ~ 20:00 ET의 봉, 정규장 밖이면 지금 거래되는 가격(모두 닫혀 있으면 마지막 애프터장의 것)이 마지막 봉(일봉은 그 장이 속한 거래일의 봉, 거래량 0)이다. 이동평균 · 지표 · 가격대 · 작도가 모두 그 봉에서 나오고, 거래량 비율 · MFI · CMF(와 그 신호) · 봇 규칙의 판독만 정규장 봉으로 읽는다. AI 분석은 `timeframe`이 `<시간축>+ext`인 것만 쓴다. 못 읽으면 정규장만으로 주고 응답의 `extended`가 false다. `otherAnalysis`는 스위치 반대쪽으로 받아 둔 이 시간축의 AI 분석이 있는가다; `timeframe`: `5Min`·`15Min`·`30Min`·`1Hour`·`4Hour`·`1Day`·`1Week`, 기본 `1Day`, 모르는 값은 400; 주봉은 일봉을 받아 core `aggregateBarsToWeekly`로 묶는다; 읽는 기간은 `_lib/timeframes.ts` — FMP 5분봉은 요청당 약 10일까지만 준다): 최근 130봉(OHLCV), 5·20·60·120·200 이동평균(봉과 같은 길이, 기간이 모자란 곳은 null), **기본 분석**(`basic`, `_lib/basic-analysis.ts`: 추세 · 이동평균 넷의 마지막 값과 배열(`maStack`) · 고점 / 저점 흐름과 장세(`structure`) · 거래량(`volume.ratio` = core `computeRelativeVolume`: 마지막으로 끝난 봉 ÷ 앞 20봉 평균 — 과 MFI · CMF) · siglens-core `detectSignals`의 신호; 계산이 던지면 null), **가격 목록**(`levels`: 분석 탭 · 주문칸 · 손절과 익절칸이 같이 쓴다. AI가 지지나 저항을 냈으면 그것, 아니면 core `computeMarketReference`의 가까운 셋씩, 그리고 AI의 진입 · 손절 · 목표; `note`는 출처나 AI가 적은 이유), 봇 규칙의 판독은 일봉에서만(다른 시간축은 null), AI 기술적 분석은 **보는 시간축의 것만**(요약과 작도 모두), **오래된 분석은 쓰지 않는다**(기술적 분석은 core `analysisHistoryQuery`의 기간(1시간봉 14일, 일봉 51일)과 화면의 첫 봉까지, 뉴스 7일, 실적 45일 — 운영에는 1시간봉 시절의 분석이 남아 있다), AI 분석의 패턴·캔들·전략 해석(`analysis[].details`, 600자까지), 골든 / 데드크로스와 RSI 다이버전스 표식, siglens-core `calculateIndicators`의 마지막 값(RSI(14)·MACD 히스토그램·볼린저), **상태가 이어진 구간**(`flows`: 기간별 이동평균 위 / 아래, 추세, 배열, MACD, RSI, 볼린저, CMF, MFI마다 `{ state, bars }`를 오래된 것부터, 최근 60봉과 적어도 앞 구간 하나까지; `atLeast`면 받아 온 봉의 맨 앞에서 시작했다 — core `computeIndicatorStateRuns`)과 지표 창에 그릴 시계열(`oscillators`: RSI · MACD · 시그널 · 히스토그램, 봉과 같은 길이; MACD는 싼 종목 때문에 소수 넷째 자리까지), **봇 규칙의 판독**(`readSymbol` — RSI(2)·200일선·5일선, 종목 조건만 보고 국면·예산·한도는 보지 않는다; 봉 200개 미만이면 null; `watched` 감시 종목인가, `byIndex` 지수 규칙의 종목인가(`_lib/exit-rules.ts`)), 저장된 AI 분석(유형별 최신 한 건의 신호·요약; 뉴스는 요약이 `currentDriverKo`이고 `events` · `upcoming`이 붙는다, 기술적 분석에는 시장 대비 등락 `market`이 붙는다), **작도**(`drawings`, `_lib/chart-drawings.ts`): 최근 캔들 패턴 표식(siglens-core가 봉에서 바로 찾는다 — 다봉 하나 + 단봉 하나까지)과 보는 시간축의 최신 AI 기술적 분석의 선분(`chartOverlays`의 가격 pane 선)·가격선(작도의 레벨은 지금 가격에 가까운 4개까지 — 패턴의 돌파선(`breakout`: 이중 · 삼중 천장 / 바닥, 컵앤핸들의 넥라인)은 그 상한 밖에서 늘 긋는다, 지지·저항 각 3개까지, 진입·손절·목표). AI가 지지·저항을 내지 않았으면 core의 기본 지지 / 저항을 둘씩 긋는다. 그려진 작도의 이름(`patterns`: 패턴은 AI가 낸 이름, 그 밖은 피보나치·엘리어트 파동·다이버전스·추세선)도 같이 내고, 표식·선·가격선마다 화면이 켜고 끄는 묶음 이름(`layer`)을 단다. AI JSON은 모양을 믿지 않는다 — 숫자가 아닌 가격, 보이는 봉 밖의 점은 그 선만 버린다. 다른 시간축의 분석은 쓰지 않는다. 봉을 못 읽으면 502, 부가 정보 실패는 null·빈 배열(작도 계산이 던지면 작도만 비운다). 이 엔드포인트는 AI 분석을 **새로 돌리지 않는다** — 돌리는 것은 review 크론과 `POST /api/analysis/trigger`다 |
| `GET /api/accounts` | 계좌별 현금과 **브로커가 실제로 든** 미국 주식. 보유는 `botQuantity`(그 계좌의 열린 봇 포지션, `dry_run`이면 0)와 `manualQuantity`로 가른다. `botUnbooked`는 봇 몫 가운데 아직 포지션에 오르지 않은 것이다: 화면이 따로 읽은 두 목록을 빼서 셈하면, 방금 청산한 포지션이 "결과를 확인하는 중인 봇 매수"로 보인다. 한 계좌의 조회 실패는 그 계좌의 `error`; 봇 포지션을 못 읽으면 보유를 내지 않는다 |
| `GET /api/orders?limit=` | 최근 수동 주문. 살아 있는 것은 몇 건이든 다 주고(먼저 온다), `limit`(기본 30, 최대 200)은 끝난 것의 수다. 살아 있는 것에는 `chainFilled`(가격 정정으로 이어진 앞 주문까지 모두 체결한 수량)와 `amending`(접수된 정정이 아직 확정되지 않았다)이 붙는다. 그 전에 결말이 안 난 주문을 브로커에 다시 묻는다(`refreshManualOrders`) |
| `POST /api/orders` `{ broker, symbol, side, quantity, limitPrice?, requestId? }` | 시장가 주문, `limitPrice`가 있으면 지정가. 같은 `requestId`가 다시 오면(답이 화면에 닿지 못해 다시 눌렀다) 또 내지 않고 앞의 주문을 `duplicate: true`와 함께 돌려준다(그 주문의 결말을 모르면 처음처럼 502). 내용이 다르면 409. **예약과 번호를 같이 쓴다**: 답을 잃은 사이 장이 열리거나 닫히면 같은 것이 예약이다가 주문으로(그 반대로) 온다. 그 번호의 예약이 있으면 내지 않고 409로 무엇이 됐는지 말하고, `POST /api/conditions`도 그 번호의 주문이 있으면 그렇다. 같은 번호의 요청은 한 줄로 세운다(`inRequestQueue` — 앞의 것이 장부에 적기 전이면 없는 것으로 읽는다) |
| `POST /api/orders` `{ action: 'cancel', id }` / `{ action: 'amend', id, limitPrice, quantity?, filled? }` | 대기 주문 취소 / 정정(지정가만; `quantity`는 남은 수량을 몇 주로 바꿀지, `filled`는 그때 화면이 알던 체결 수량 — 목록의 `chainFilled`). 가격 정정의 답에 `pending: true`가 있으면 증권사가 접수만 했다. 답의 주문은 목록의 한 줄과 같다(`getListedOrder` — 수량, `chainFilled`, `amending`을 한 순간의 장부에서 읽는다): 화면이 목록을 다시 읽기 전에 그 줄에 바로 넣고, 이어서 고칠 때 돌려보낸다 |
| `GET /api/open-orders` | 증권사에 걸려 있는데 이 앱이 내지 않은 것: `orders`(증권사 앱에서 낸 미체결 주문), `reserved`(메리츠의 예약주문과 다음에 나가는 때 `startsAt`), `failed`(읽지 못한 계좌 — 없는 것과 다르다). 아래 §증권사 앱에서 낸 주문 |
| `POST /api/open-orders` `{ action: 'cancel', broker, orderId }` / `{ action: 'amend', broker, orderId, limitPrice }` | 그 주문의 취소 / 가격 정정 |
| `GET /api/conditions` | 예약 100건(걸려 있는 것이 먼저). 살아 있는 것에는 `state` · `startsAt` · `filledQuantity`가 붙는다 |
| `POST /api/conditions` `{ broker, symbol, side, quantity, condition, triggerPrice? \| triggerBasis + triggerPct, validDays?, groupId?, requestId? }` / `{ action: 'cancel', id }` / `{ action: 'amend', id, quantity?, triggerPrice?, triggerPct?, validDays?, groupId? }` | 예약 걸기 / 취소 / 수정 — 아래 §예약 |
| `GET /api/news?symbol=` | 최근 7일 머리기사 8건(`{ id, title, source, url, publishedAt }` — 본문은 보내지 않는다, http(s)가 아닌 주소는 버린다)과 저장된 AI 뉴스 요약(`analyses`, 최신 한 건까지; 종목 7일, 시장 24시간이 지난 것은 쓰지 않는다). `symbol=MARKET`이면 시장 전체다: `news/general-latest`에서 시장을 말하는 제목이 먼저(`lib/analysis/telling-news.ts`). AI가 읽은 기사는 `news_cards`의 한국어 제목으로 바꾼다. 못 읽은 쪽은 null이다(200 — 빈 배열은 "없음"); 화면이 묵히지 않고 다시 읽는다. LLM을 부르지 않는다 |
| `GET /api/moves?symbol=` | 마지막 거래일과 2주 안에 크게 움직인 날(core `alignNewsWithPriceMoves`, 최대 넷, 최신순)마다 `{ date(ET), changePct, marketPct, withMarket, items(3), marketItems(2) }`. 뉴스는 **그 장에 속한 것만**(전날 마감 뒤의 기사는 다음 장의 것) 앞 거래일 ~ 그날로 날마다 따로 묻는다 — 기사가 많은 종목은 한 번의 조회(250건)가 며칠치뿐이다(연휴를 낀 날은 그것도 모자라 이어서 받는다). `withMarket`은 SPY가 평소(중앙값)보다 크게 같은 방향으로 움직인 날이고 그때만 `marketItems`가 있다. 못 읽은 것은 빈 값과 가른다: 그날의 뉴스 `items: null`, 시장 뉴스 `marketItems: null`, SPY 일봉 `marketPct: null`(종목의 등락과 뉴스는 그대로 준다). 그런 답과, 장이 열린 날인데 오늘 봉이 빠진 답(일봉 공급자는 오늘 시세를 못 읽으면 말없이 어제까지만 준다)은 `complete: false`이고 화면이 묵히지 않는다. **봇의 시세 조회와 같은 FMP 통로(동시 4건)를 쓴다**: 하루씩 차례로 읽어 뉴스는 한 번에 둘까지만 묻고, 읽은 것을 조각마다 돌려쓴다(일봉과 마지막 장의 기사 5분, 지난 장의 기사 하루, 시장 기사는 모든 종목이 같이) — 다시 읽을 때는 묵었거나 실패한 조각만 읽는다. 종목의 일봉을 못 읽으면 502. LLM을 부르지 않는다 |
| `POST /api/analysis/trigger` `{ symbol, type?, timeframe?, extended?, force? }` / `GET ?symbol=&type=&timeframe=&extended=` | 즉석 AI 분석(`technical` 고른 시간축, 기본 일봉 / `news`) 시작 / 진행 상태 — 아래 §즉석 AI 분석 |

`POST /api/orders`:

- 검증(400) → 시장가면 정규장 확인(409; 지정가는 장 시간을 보지 않는다 — 증권사가 거절한다) → 매도면 `getSellableQuantity − 봇 몫`까지만(409, `manualSellable`; 못 읽으면 502로 거부 —
  봇의 주식과 경계를 모르는 채로 팔지 않는다) → `manual_orders`에 `submitted`로 먼저 적고 → 주문 → 결과 기록.
  봇 몫 = 열린 포지션 + `getBotClaimedBuyQuantities`(미체결 봇 매수와 최근 7일 `needs_review` 매수의 주문 수량 — 체결됐지만 아직
  포지션이 아닌 주식을 수동으로 팔면 reconcile이 없는 주식의 포지션을 연다). `/api/accounts`의 `botQuantity`도 같은 기준이다.
- 확인부터 주문까지를 계좌·종목별로 한 줄로 세운다(프로세스 안 — 두 탭의 동시 매도가 같은 수량을 보고 둘 다 나가지 않게). 취소와 정정도
  같은 줄에 선다.
- **취소**: 취소를 내고 확정까지 잠깐(3회) 기다린다. 확정 전이면 살아 있는 주문을 그대로 돌려준다(다음 조회가 맞춘다). 증권사가 거절하면 상태를
  다시 읽어, 그사이 끝났으면 무엇으로 끝났는지(체결 · 취소 · 정정) 409로 답한다. **답만 잃은 것(`UnknownOutcomeError`)은 거절이 아니다**: 똑같이 확정을 기다려 보고, 취소됐으면
  취소했다고, 아직 살아 있으면 502로 "취소됐는지 확인하지 못했습니다"라고 한다(`cancelManualOrder`).
  취소하려던 주문이 **정정된 것으로 끝났으면 취소된 것이 아니다**(`slippedAway`): 이은 주문이 살아 있다. 취소로 읽고 새 주문을 내면 둘 다 체결된다. 여럿을 거둘 때(`cancelAll`)도 그것은 거두지 못한 것(`stuck`)으로 센다.
- **정정**: 가격만 바꾸면 증권사의 정정(`modifyOrder`) — 원주문은 `replaced`로 닫히고 새 번호의 주문이 **새 행**(`client_order_id`가
  `amend-<원주문 id>-…`)으로 남은 수량을 잇는다. 새 행은 주문과 같이 **내기 전에** `submitted`로 적는다: 서버가 멈추거나 응답을 못 받아도 바꾸려던
  가격이 장부에 남고, 그사이 목록 조회가 원주문을 `replaced`로 읽어도 잇는 행이 이미 있다. **접수된 것은 된 것이 아니다**: 원주문이 정정된 것으로 끝나는 것까지 3회 묻고 답한다. 결과는 다섯이다.
    - 새 번호를 받았다 → 그 행이 `pending`이 된다. 아직 확정되지 않았으면 답에 `pending: true`다(화면은 "요청했습니다"라고 한다). 접수된 정정이 나중에 거절되면(토스 `REPLACE_REJECTED`는 **정정 주문 쪽**에 남고 원주문은
      되살아난다) 그 행은 `rejected`, 답은 409 "기존 주문은 그대로"(그사이 체결됐으면 "이미 체결된 주문"). 확정되기 전에는 원주문과 새 행이 둘 다 살아 있어, 목록에는 하나만 준다(`getRecentManualOrders`: 접수되기 전이면 원주문, 접수됐으면 새 행). 1분이 지나도 확정되지 않으면 어느 쪽이 걸려 있는지 모르므로 둘 다 준다. 그동안 새 행을 다시 정정하면 409다.
    - 거절이 확실하다 → `rejected`, 502와 사유.
    - 됐는지 모른다(`UnknownOutcomeError`: 시간 초과, 5xx) 또는 접수됐는데 번호를 모른다 → 원주문이 `replaced`로 끝났으면 이은 주문을 찾아 잇고 정정했다고 답한다(메리츠는 `replacedBy`, 토스는 `adoptLost`). 못 찾았거나 원주문이 아직 살아 있으면
      `error`(`amend-unknown` · `no-order-id`), 502 "정정됐는지 확인하지 못했습니다". 실패라고 하지 않는다. 나중에 정정된 것으로 드러나면 목록 조회가 찾아 잇는다.
    - 원주문이 체결 · 취소로 끝났다(그때든 나중이든) → 정정은 되지 않은 것이다(`rejected`, `not-amended`).
    - 증권사 앱에서 정정했다 → 잇는 행이 없으므로 원주문을 닫으면서 한 줄을 같이 적는다: 새 번호를 알면(메리츠 — `replacedBy`) 그 주문이고, 모르면(토스) `error`(`replacement-unknown`)다.

  원주문을 끝낼 때 정정 행들을 한 트랜잭션에서 맞추는 곳은 `settleReplacement`(`lib/db/manual-orders.ts`) 하나다. 새 주문의 수량도 거기서 원주문의
  마지막 체결을 뺀 값으로 고친다(정정하는 사이 더 체결됐을 수 있다).

  수량까지 바꾸면(`replaceOrder`) 취소 → 확정 확인 → 새 주문이고, **화면이 수량을 보여준 뒤**와 취소하는 사이에 체결된 만큼은 새 주문에서 뺀다. 화면이 알던 체결 수량(`filled`)에서 센다 — 남은 수량이 준 것으로 세면 증권사 앱에서 일부만 취소한 것까지 산 것으로 센다. 그 체결 수량은 **가격 정정으로 이어진 앞 주문까지 합친 것**(`chainFilled`)이다: 정정이 확정되기 전에 원주문이 체결되면 새 주문의 수량이 줄 뿐 새 주문의 체결 수량은 그대로라, 새 주문의 것만 보면 그만큼을 더 사거나 판다. 그래서 고치기 전에 원주문이 확정됐는지도 먼저 묻는다. 새 주문이
  거절되면 200이 아니라 409다(기존 주문은 이미 취소됐다). 앞 주문만 사라지고 끝나지 않게 세 가지를 한다.
    - 거절될 것이 뻔하면 취소하기 **전에** 막는다(409): 매도는 팔 수 있는 수량, 매수는 현금(지금 쓸 수 있는 것 + 이 주문이 묶은 것 + 예약이 묶은 것). 못 읽으면 바꾸지 않는다(502). 줄이는 것은 묻지 않는다.
    - 취소가 확정될 때까지 약 6초 기다린다(`REPLACE_ATTEMPTS`; 증권사가 얼마나 걸리는지는 명세에 없다). 증권사가 느리면 횟수를 다 채우지 않고 10초에서 그만둔다(`askUntil`): 그 종목의 줄을 잡고 있는 동안 손절이 기다린다. 그래도 확정되지 않았거나 답을 잃어 모르면 새 주문을 내지 않고 그렇게 말한다(409 · 502) — 둘 다 체결될 수 있다.
    - 풀린 주식(`freed`)과 현금(`expectedCash`)이 돌아올 때까지 몇 초 기다렸다가 낸다. 먼저 내면 모자란 것으로 거절된다. 예약을 고칠 때(`amendReservation`)도 같다.

  바꿀 것이 없으면(그사이 증권사 앱에서 그만큼 줄였다) 아무것도 내지 않는다. 토스와 메리츠가 같은 순서로 나가고, 답이 끊기거나 늦어도 같은 결과인지는 `api/__tests__/amend.integration.test.ts`가 고정한다.
- **끝난 행은 고치지 않는다**(`updateManualOrder`의 `resolved_at is null`): 화면이 몇 초마다 다시 묻기 때문에 취소 · 체결과 겹친 옛 조회가 늦게 도착할 수
  있고, 그것이 덮으면 체결 수량이 수동 몫에서 사라진다. 체결 수량은 낮아지지 않는다.
- 목록은 증권사의 답을 3초까지만 기다린다(다시 묻기는 뒤에서 이어지고 한 번에 하나만 돈다). 목록 조회는 한 계좌에 8초, 20건까지만 묻고, 부를 때마다
  다음 주문부터 묻는다 — 멈춘 증권사나 늘 시간이 넘는 주문 하나가 다른 주문을 가리면 안 된다. reconcile은 다 묻고, 보유 동기화는 1분까지 묻는다(잡고 있는
  크론 락 120초보다 짧아야 한다). 동기화는 체결 여부를 끝내 알지 못한 종목에 차이가 있으면 502로 멈춘다 — 그 차이가 수동으로 산 주식일 수 있다.
- 주문을 내기 직전에 같은 종목의 걸린 주문을 먼저 다시 묻는다(3초까지, 실패해도 낸다): 수동 몫은 체결을 알게 된 순서로 세므로(`manual_orders.fills`)
  앞선 체결을 먼저 적어야 한다.
- **주문을 내기 전의 실패는 던지지 않고 주문이 없는 502로 답한다**(장부에 못 적은 것 포함) — 예약 감시가 그것을 보고 까닭을 적은 뒤 다음 분에 다시 본다. 409면 예약이 거기서 끝난다.
- **봇의 매도를 막지 않는다**(원칙 7): 토스는 같은 종목에 반대 방향의 대기 주문이 있으면 거절한다(`opposite-pending-order-exists`). 봇 주식의 매도(재난 손절 ·
  규칙 청산 · 승인 · 수동 청산)는 수량을 `_lib/bot-sell.ts`의 `botSellable`로 센다: 모자라면 걸어 둔 수동 매도가 봇의 주식까지 묶은 것이라(증권사 앱에서 내 주식을 판 뒤) 예약이 건 것부터 취소하고 다시 센다. **두 번 물어 두 번 다 모자랄 때만 취소한다**: 직접 건 주문은 되돌려 놓을 수 없다. 보유가 걸린 매도의 합보다 적게 왔으면 잘못 읽은 것이라 취소하지 않고 가드 없이 낸다. 앞선 봇 매도의 결말을 모르면 취소하지 않는다. 내는 것은 `sellForBot`을 거쳐, 걸어 둔 수동 매수 때문에 거절되면 그 주문을 취소하고(사유
  `canceled-for-bot`) 한 번 더 낸다. 메리츠는 이 거절의 코드가 문서에 없어, 무관한 것이 분명한 사유(호출 한도 · 부족 · 초과 · 장 시간)만 빼고 해 본다. 치우고 다시
  파는 동안 수동 주문과 같은 줄(`inOrderQueue`)에 선다. **한계**: 증권사 앱에서 직접 건 매수와 결말을 모르는 수동 매수는 취소할 수 없다. 봇 주식을 파는 새 경로는 `executeSellOrder`를 직접 부르지 말 것.
- 결말이 안 난 주문의 끝(`refreshManualOrders`): 그 거래일이 끝나고 5분이 지났는데(20:00 ET, 조기 마감일은 17:00, `tradingDayEnd` — 메리츠는 그때까지 미체결 지정가를 두고, 끝났다고 말하지 않는다) 메리츠에 남은 대기 주문은 `expired`(일부 체결됐으면 `partial` + `resolved_at`), 그때까지
  조회하지 못한 것은 `error`다. 증권사가 "그런 주문이 없다"고 하는 것(`OrderNotFoundError` — 조회 실패가 아니라 답이다)은 다음 정규장이 열린 뒤에도 그러면 닫는다. 두면 그 예약은 다시 걸리지 않는다.
- **체결은 알게 된 그때 장부와 예약에 옮긴다**(`updateManualOrder` 한 트랜잭션, 행 잠금): 정정으로 이은 행(`settleReplacement`), 그 주문을 낸 예약과 그 짝(`settleReservation`). 증권사 앱에서 일부만 취소했으면 주문 수량이 줄고(`quantity`),
  정정했으면 새 번호를 찾아 잇는다(메리츠는 원주문 번호를 준다 — `replacedBy`; 원주문과 같은 날의 주문으로 적는다 — 알게 된 시각으로 적으면 어제 끝난 주문이 오늘 것이 된다). 새 번호를 말해 주지 않는 증권사면 `replacement-unknown`이다.
- **주문 번호를 모르는 주문은 증권사의 목록에서 찾아 잇는다**(`adoptLost`): 답을 못 받았거나, 번호를 못 읽었거나, 적기 전에 서버가 멈춘 것. 같은 종목 · 방향 · 수량 · 지정가이고 시각이 우리 기록의 2분 전 ~ 10분 뒤인, 장부에 없는 주문이 **하나뿐이면** 그것이다.
  5분이 지나도 하나도 없으면 접수되지 않은 것이라 `rejected`(`not-accepted`)로 닫고, 둘 이상이거나 목록을 못 읽었거나 봇이 같은 주문을 내고 있으면 `error`로 두고 확인을 안내한다. 둘 이상인 채로 다음 정규장이 열리면 가장 많이 체결된 것으로 본다(체결된 것을 안 된 것으로 읽으면 두 번 산다).
  찾는 일도 그 종목의 줄에 선다(지금 내고 있는 주문을 제 것으로 잇지 않게). 정정으로 생긴 행은 **원주문이 `replaced`로 끝난 뒤에만** 찾는다 — 토스는 새 번호를 말해 주지 않아, 찾지 않으면 살아 있는 주문이 어디에도 보이지 않는다. 못 찾아도 다음 정규장이 열릴 때까지는 닫지 않는다. 48시간까지, 예약이 건 것은 40일까지 다시 묻는다.
- **직접 내는 주문은 예약보다 먼저다**: 예약이 걸어 둔 익절이 주식을 묶고 있거나 반대 방향이라 거절되면 그것만 취소하고(사유 `canceled-for-order`) 낸다. 남은 만큼은 앱이 다시 건다. 직접 건 지정가는 건드리지 않는다(`clears`). 취소가 확정되지 않았으면 내지 않고 502다(반대 방향 · 현금 때문이면 한 번 더 내 보고, 그래도 막혀 있으면 사유가 `STILL_BLOCKED`인 거절이다). 매수가 현금이 모자라 거절되면 그 계좌에서 예약이 걸어 둔 지정가 매수를 종목을 가리지 않고 취소하고, 풀린 현금이 돌아온 것을 보고 한 번 더 낸다(`freeReservedCash`; 값에 닿아 나가는 매수 예약도 같다).
- 결말이 안 났는데 브로커 주문 id가 없으면(`pending` + 빈 id — 메리츠가 접수 응답을 못 읽은 경우) `error`(`no-order-id`)로 남기고 502.
  "체결"인데 체결 수량이 0이면 닫지 않고 `pending`으로 둔다. 주문이 나간 뒤 기록에 실패하면 502로 "주문은 나갔다"고 알린다 —
  평범한 오류로 돌려주면 다시 눌러 두 번째 주문이 나간다.
- 주문 호출이 **던지면 거절이 아니라 `error`(결말 미확정)**로 남기고 502를 준다. 다음 조회가 증권사의 목록에서 찾아 잇는다(위). 끝내 못 찾은 채 실제로 체결됐다면 수동 몫에서 빠져 reconcile이 불일치로 알린다 — 의도된 경보다.
- `trades`·`positions`·`order_tracking`에 쓰지 않는다. `trading_mode`·킬 스위치·일일 한도를 보지 않는다.
- reconcile은 보유 대조 전에 `refreshManualOrders`를 부르고, id 없는 봇 주문을 브로커 목록에서 찾을 때 수동 주문의 id를 후보에서
  뺀다(`getManualBrokerOrderIds`) — 수동 체결이 봇 주문에 붙어 봇 장부에 오르면 안 된다.

## 증권사 앱에서 낸 주문 (`open-orders.ts`, `_lib/open-orders.ts`)

장부가 아니라 **증권사의 목록이 답이다**: 계좌마다 `listOpenOrders` + `listReservedOrders`를 5초 동안 돌려쓰고(답을 기다리는 동안에는 새로 묻지 않는다), 6초 안에 답이 없으면 그 계좌를 `failed`로 준다. 둘 중 하나만 못 읽었으면 읽은 것은 준다.

- **이 앱이 낸 것을 뺀다**(`withoutOurs`): 번호를 아는 것은 번호로(`order_tracking` 전부, `manual_orders`는 끝나지 않은 것과 끝난 지 1분이 안 된 것), 번호를 모르는 것(내는 중이거나 답을 잃었다)은 종목 · 방향 · 수량 · 지정가 · 시각으로(`couldBe` —
  `adoptLost`와 같은 기준; 하나가 하나만 가린다. 새 가격을 모르는 앱 밖의 정정과, 1분이 지나도 원주문이 살아 있는 — 그래서 되지 않은 — 정정은 아무것도 가리지 않는다). 이 앱의 주문을 증권사 앱에서 정정한 것도 뺀다(곧 장부가 잇는다). **장부에서는 끝났는데 증권사에 살아 있으면 보인다** — 어디에도 보이지 않는 주문이 있으면 안 된다.
- 취소와 정정은 지금 목록에 있는지, 이 앱의 것이 아닌지 다시 확인하고(아니면 409) 그 종목의 줄(`inOrderQueue`)에서 증권사에 그대로 넘긴다. 취소의 응답은 거둔 수량(`quantity`)과 확정됐는지(`pending`)이고, 정정도 확정될 때까지 3회 묻고 `pending`을 준다. 거절되면 그사이 무엇으로 끝났는지 409로 말한다. 답을 잃었으면(`UnknownOutcomeError`) 지금 상태를 물어
  이루어졌으면 그렇다고, 모르면 502로 모른다고 한다. 수량 정정은 없다. 예약주문은 취소도 없다: 목록의 번호가 취소에 쓰는 번호와 같은지 명세가 말하지 않는다.
- 테스트: `api/__tests__/open-orders.integration.test.ts`(실제 Postgres, 가짜 메리츠).

## 예약 (dashboard 경로 + `resting` · `conditions` 크론)

`conditional_orders` 한 줄이 예약 하나다. 나가는 길은 둘이고, 어느 쪽이든 `POST /api/orders`와 **같은 함수**(`sendQueued`)를 지나 계좌·종목별 직렬화, 봇 몫을 뺀 매도 가드,
`manual_orders` 기록이 그대로 적용된다. 봇의 장부·한도·킬 스위치와 무관하다.

- `condition`: `price_gte`(가격 ≥ 조건 가격) · `price_lte`(가격 ≤) · `at_open`(개장 1분 뒤 — 여는 순간에는 증권사가 거절할 수 있고 거절된 예약은 다시
  나가지 않는다) · `at_close`(마감까지 `AT_CLOSE_MINUTES` = 5분 이하). 방향은 화면이 지금 가격에서 정해 보낸다(조건 가격이 지금보다 높으면 `price_gte`).
- 조건 가격은 고정 값(`triggerPrice`)이거나 **기준 + %**(`triggerBasis`: `open` 시가 / `prev_close` 전일 종가, `triggerPct` −90 ~ 100, 부호가 방향)다. 뒤의
  것은 틱마다 그날 값으로 다시 계산한다. 기준은 **오늘 정규장의 시세일 때만** 쓴다(`_lib/session.ts`): 개장 5분 뒤부터, 시세의 시각이 오늘 09:30(ET)
  이후이고, 시가는 오늘의 고가 · 저가 안에 있어야 한다. 아니면 그 틱은 판단하지 않는다 — 개장 직후의 묵은 시세에는 어제 가격과 그저께 종가가 있어
  어제 크게 움직인 종목의 % 예약이 열자마자 나간다.
- 걸 때: 검증(400) → `at_close`는 창 안이면 409 → 걸린 예약이 `MAX_ACTIVE_CONDITIONS`(50)이면 409 → 고른 계좌로 삽입 → 장이 열려 있으면 바로 증권사에 건다(아래). 장이 닫혀 있어도 받는다: 당일
  예약(`validDays` 1)과 `at_close`는 **지금 열려 있는 장, 닫혀 있으면 다음에 열리는 장**의 마감까지(`nextSession` — siglens-core의 거래일 달력, 휴장과 조기
  마감 포함), `at_open`은 다음 개장 15분 뒤까지(서버가 멈췄다가 한낮에 살아나 "장 시작" 주문을 내면 안 된다), 나머지는 30일(`priceExpiry`). 애프터장에 거는 당일 지정가만 그 증권사의 애프터장이 끝날 때까지다(`expiryOf`, 토스는 19:50 ET — 지금 걸리는데 다음 날 장까지 이어지면 오늘만이 아니다). 그것을 증권사가 받지 않았으면 더 낼 장이 없으므로 `failed`로 끝내고 409로 까닭을 말한다(고치다 그랬으면 예약이 끝났다는 말도 한다). 받아 놓고 거듭 거뒀으면 크론이 끝낸다. 시각 예약에 `expects`(화면이 적은 그 장의 개장이나 마감)가 있으면 서버가 아는 것과 같을 때만 건다(409): 누르는 사이 장이 열리면 "장 시작"은 하루 뒤에 나간다. 걸 때는 보유·현금을
  보지 않는다 — 나갈 때의 값이 기준이다. 같은 `requestId`(UUID)가 다시 오면(답이 화면에 닿지 못했다) 새로 걸지 않고 앞에서 건 예약을 `duplicate: true`와 함께 돌려준다. 그것이 체결되지 않고 끝났으면(취소 · 만료 · 실패) 409로 그렇게 말한다 — 걸려 있지 않은 손절을 걸었다고 하면 안 된다. 가격이 같고 방향만 뒤집혔으면(그사이 시세가 회차를 모두 지나쳐 싸게 사려던 것이 돌파 매수로 왔다) 앞의 것을 돌려준다. 그 밖에 계좌 · 종목 · 조건이 다르면 409다.
- **`direct: true`는 지금 나가는 지정가를 30일로 낸 것이다**(화면이 "지금 지정가로 팝니다"라고 적었다; 어느 장이든 열려 있을 때). 직접 내는 주문과 같게 다룬다(`restAtOnce`): 예약이 건 것만 거두고 직접 건 주문은 둔다. **그 자리에서 나가거나 아무것도 남지 않는다**: 팔 주식이 모자라거나, 증권사가 받지 않거나, 호출 한도에 걸리면 예약을 `failed`로 닫고 409로 까닭을 말한다.
  남겨 두면 1분 뒤 크론이 직접 건 주문을 거두고 내거나 시장가로 낸다 — 누른 것이 아니다. 답을 잃었으면 나갔을 수 있으므로 남는다(`checking`). 적고 내고 닫는 것까지 그 종목의 줄 하나에서 해, 크론이 끼어들지 못한다. 누르는 사이 장이 닫혔으면 여느 예약이다.
- 응답의 예약에는 **지금 어디에 있는지**(`state`, `whereIs`)가 붙는다: `placed` 증권사에 걸려 있다 · `checking` 냈는데 걸렸는지, 또는 하루가 끝난 뒤 어떻게 됐는지 아직 모른다 · `scheduled` 때가 되면 증권사로 나간다 · `watching` 서버가
  지켜본다. 값에 닿아 나간 손절도 다 팔릴 때까지는 `placed`나 `checking`이다. `filledQuantity`는 이 예약이 지금까지 체결한 수량이다(여러 장에 걸쳐 다시 걸었어도 모두 더한다). `atMarket`은 나가 있는 주문이 시장가인가다(지정가를 받지 않아 지켜보다 낸 익절을 화면이 "지정가"라고 적지 않게). `startsAt`은 `scheduled`가 나가는 때(`restsFrom`: 지정가는 이 장이나 다음 장이 열리고 1분 뒤, 시각과 %는 정규장)나 `watching`이 시작되는 때(정규장의 개장)이고, 이미 지났으면 null이다. 걸려 있으면 `quantity`는 **그 주문에 남은 수량**이다(예약한 것보다 적을 수 있다 — 증권사 앱과 같은 수를 보인다).
  못 걸었으면 `note`에 까닭이 있다.

### 예약과 주문 (`lib/db/manual-orders.ts`)

**예약의 `quantity`는 언제나 아직 체결되지 않은 수량이다.** 증권사에 걸어 둔 지정가든 값에 닿아 낸 시장가든 같고, 다 체결돼야 `triggered`다. "나갔다"고 먼저 적고 잘못되면 되살리는 길을 두지 않는다 — 어디서 서버가 멈추고 무엇이 어떤 순서로 일어나도
남은 주식은 계속 지켜진다.

- **내는 관문은 `insertManualOrder` 하나다**(주문은 내기 **전에** 적는다): 예약 행을 잠그고, 살아 있고 판단할 때의 수량 그대로일 때만 적는다. 예약 하나에 끝나지 않은 주문은 하나뿐이다(`condition_id`의 부분 유니크 인덱스, `resolved_at is null` — 결말을 모르는
  `error`도 센다). 어느 하나라도 아니면 던지고 아무것도 나가지 않는다. 다른 주문에 묶여 있어 담지 못한 수량은 같은 트랜잭션에서 예약에 남는다(`fires.left`).
- **결과를 옮기는 곳도 하나다**(`settleReservation` — 주문을 고치는 트랜잭션 안): 늘어난 체결만큼 예약과 짝(손절이나 익절)을 줄인다. 주문이 끝날 때 한꺼번에 빼면, 그사이 남은 수량에 맞춰 고친 손절에서 한 번 더 빠진다. 다 체결되지 못하고 끝났으면 `afterCut`이 정한다:

| 무엇으로 끝났나 | 걸어 둔 지정가 | 값에 닿아 낸 시장가 |
|---|---|---|
| 사람이 증권사 앱에서 취소했다 | 예약도 취소. 증권사가 당일 주문을 거둔 것이면 아니다(`isCleanup`, 두 증권사의 앱에서 낸 주문 2년치에서 확인): 메리츠는 취소 주문이 있었는지 말해 주고(`wasCanceled`), 있었으면 언제든 사람의 것이다. 말해 주지 않는 토스는 시각으로 가른다 — 애프터장이 끝나기 1분 전부터(19:49)와, 그 앞에 낸 것이면 정규장이 끝난 뒤 30분은 토스가 거둔 것으로 본다. 넓게 잡으면 사람이 거둔 주문을 다시 건다 | 예약도 취소. 거래소도 나머지를 거두므로 취소 주문이 있었다고 증권사가 말할 때만(시장가는 정규장과 함께 끝나므로 마감 뒤의 것은 아니다) |
| 취소 주문 없이 사라졌다(메리츠 자동취소 · `DFD`). 일부만 체결되고 나머지가 낸 지 5초 안에 취소된 것도 어느 증권사든 이것이다(`INSTANT_MS` — 사람이 그사이 취소할 수는 없다) | 살아 있다. 다시 건다 | 매도는 다시 판다. 매수는 거기서 끝난다 |
| 앱이 취소했다 | 살아 있다. 다시 건다 | 살아 있다. 다시 낸다 |
| 장이 끝나 사라졌다 | 살아 있다. 다시 건다 | 매도는 다시 판다. 매수는 거기서 끝난다 |
| 나가지 못했을 뿐이다(`passingNote`): 호출 한도(`EGW00200`, `rate-limited`), 내기 전의 조회 실패(`not-sent`), 막고 있는 주문의 취소가 아직 확정되지 않았다(`STILL_BLOCKED`) | 다음 분에 다시 건다 | 다음 분에 다시 낸다 |
| 접수된 적이 없다(`not-accepted`) | 다음 분에 다시 건다 | 매도는 다시 판다. 매수는 거기서 끝난다(목록에서 못 찾았을 뿐이면 두 번 산다) |
| 증권사 앱에서 낸 반대 방향의 주문이 막고 있다(토스 `opposite-pending-order-exists` — 이 앱의 것은 거두고 다시 낸 뒤다) | 위와 같다 | 매도는 살아 있다. 그 주문이 없어질 때까지 내지 않고(`hasOutsideBuy`) 까닭을 적어 둔다. 매수는 `failed` |
| 증권사가 거절했다 | 그 장에는 다시 내지 않고 다음 장에 낸다. 정규장이면 그날은 지켜보다 시장가로 낸다 | `failed` — 매 분 두드리지 않는다. 일부가 체결된 뒤의 거절은 아래 줄이다 |
| 일부만 체결되고 끝났다 | 나머지를 다시 건다 | 매도는 나머지를 다시 판다, 매수는 거기서 끝난다 |

- 일부만 취소했거나 정정했으면 그 수량과 값을 따라간다(새 주문이 무엇인지 알 수 없는 정정이면 끝낸다). 가격만 정정했으면 수량은 그대로다 — 모자라게 걸려 있던 나머지도 이 예약의 것이다. **끝난 예약의 수량도 맞춘다**: 취소하는 사이 알게 된 체결을 빼 두지 않으면, 증권사가 취소를 받지 않아 되살아났을 때 판 것을 또 판다. 앱이 취소하는 까닭(`canceled-for-…`)과 시각(`cancel_requested_at`)은 취소를 내기 **전에** 적는다: 취소됐는데 까닭이 없으면 사람이 거둔 것으로 읽는다. 거절되면
  앞의 것으로 되돌리고(앞의 취소가 이미 접수돼 있을 수 있다), 앱이 낸 지 5분이 넘어 취소된 것은 사람이 거둔 것으로 본다.

### 증권사에 걸어 둔다 (`_lib/resting.ts`, `cron/resting.ts`)

`restsAtBroker`: 매도 `price_gte`(익절)와 매수 `price_lte`. 지정가로 낼 수 있는 것은 이 둘뿐이다 — 손절과 돌파 매수는 그 값에 닿기 전에 지정가로 내면 바로 체결된다.

- **장을 가리지 않는다**: 데이장(전날 20:00 ET)부터 애프터장까지 늘 걸려 있게 한다. 거는 때는 걸거나 고친 그 자리(`readyToRest` — %와, 정규장인데 오늘 시세를 아직 못 받은 것, 분할일 수 있는 것은 크론에 맡긴다), 그리고 `resting` 크론(1분마다, 온종일;
  모두 닫혀 있으면 바로 끝난다)이 걸려 있지 않은 것을. 언제 내는지는 `restsFrom` 하나가 정하고 화면의 `startsAt`도 그것이다: 장이 열리고 1분 뒤, %는 정규장이 열리고 5분 뒤. 정규장에서는 오늘 장의 시세를 본 뒤에만 낸다(분할과 % 기준을 거기서 확인한다). 당일 주문이라 예약의 기간이
  남았으면 날마다 다시 건다. 두 증권사 모두 데이장에 낸 것을 그날의 끝까지 둔다(토스 19:50, 메리츠 20:00). 그 앞에 거두면(토스의 명세는 정규장이 끝날 때라고 하고, 메리츠는 데이장의 것에 `DFD`를 붙인 적이 있다) 1분 안에 이어지는 장에 다시 건다. **토스가 닫힌 10분(19:50 ~ 20:00)에는 내지 않는다**(`orderSession`): 그날의 주문인지 다음 날의 주문인지 알 수 없다.
- **정규장 밖에서는 걸어 두기만 한다**: 다른 주문을 거두지 않고(`clears: 'none'`), 데이장과 프리장에는 분할일 수 있으면 정규장을 기다린다(`mayBeSplit`; `note`가 `WAITS_REGULAR`이면 그날 정규장까지 다시 보지 않는다). 확인하지 못했으면 다음 분에 다시 본다.
- **거절**되면 그 장에는 다시 내지 않고 다음 장이 열리고 1분 뒤에 낸다(까닭은 `note`, 때는 `startsAt`). 받자마자 거둔 지정가도 거절이고(`DROPPED_AT_ONCE` — 첫 조회에서 이미 `canceled`), 받아 놓고 잠시 뒤에 거두는 것은 한 번 다시 걸어 보고 두 번째부터 거절로 본다(`MAX_DROPS`). 정규장에서 거절되면 그날은 `watching`이 되어 감시 크론이 시장가로 낸다. 접수된 적이 없는 것(`not-accepted`)과 초당 호출 한도(`EGW00200`)는 거절이 아니라 다음 분에 다시 건다. 한 장에 20번 걸었는데도 걸려 있지 않으면 거절된 것으로 본다. 고치면 다시 건다.
- 하루가 끝났는데(20:00 ET) 끝났다고 말하지 않는 메리츠의 주문은 5분을 더 보고 닫는다(`LATE_FILL_MS`). **토스의 주문은 대기 목록에 아직 있으면 닫지 않는다**(`closeUnlessResting`) — 닫고 하나 더 내면 둘 다 체결된다. 목록에 없으면 한 번 더 묻고(두 번 묻는 사이 체결됐을 수 있다) 닫는다: 명세는 일부만 체결되고 끝난 주문이 `PARTIAL_FILLED`로 남을 수 있다고 하고, 두면 남은 주식을 아무도 지키지 않는다. 5분인 까닭: 마지막 순간의 체결이 늦게 보이는데 이어서 열리는 데이장에 또 내면 두 번 산다. 그래서 날마다 20:05쯤 다시 걸린다.
- `cancelStray`가 예약과 어긋난 주문을 취소한다: 예약이 끝났다(취소했는데 그 주문은 거두지 못한 것; 거래정지로 기다리는 손절의 시장가도 같다), 수량이 줄었다, 값이 바뀌었다(분할), 더 팔 수 있게 됐는데 모자라게 걸려 있다, 넘치게 걸려 있다(증권사 앱에서 내 주식을 팔아 걸어 둔 매도가 봇의 주식까지 묶는다).
  취소한 분에는 다시 걸지 않는다 — 풀린 주식이 매도 가능 수량에 늦게 돌아오면 모자라게 걸고 또 취소하는 일이 되풀이된다.
- 손절이나 시각 매도가 지금 나가야 하면 그동안 익절을 다시 걸지 않는다(`isSellDue`) — 서로 취소하고 거는 일이 되풀이된다. 짝인 손절이 낸 시장가의 결말을 모르는 동안에도 걸지 않는다(`isPartnerSelling`) — 둘 다 나갈 수 있다.
- 손절 감시와 크론을 나눈 까닭: 이 일은 증권사를 여러 번 부른다. 한 증권사가 멈춰도 손절이 늦어지면 안 된다(원칙 7).

### 지켜보다 시장가로 낸다 (`cron/conditions.ts`)

- `* 13-21 * * 1-5`: 만료 처리 → 정규장이 아니면 끝 → `watching`인 가격 예약과 시각 예약을 판단. 가격 조건은 **두 번 읽어 둘 다 맞을 때만** 낸다(깨진 한 틱이 실제 주문이 되면 안 된다). 시세를 못 읽거나 시세의 시각이 오늘 개장 전이면(열린 직후의 어제 종가) 그 틱은 넘긴다.
  시간외 가격은 보지 않는다. 한 곳의 시세가 어제에 멈춰 있으면 다른 곳의 오늘 가격으로 판단한다(`regularQuote`). 증권사에 걸려 있는 예약의 종목도 시세는 읽는다 — 오늘 본 가격(`price_marks`)이 있어야 내일 아침에 분할을 알아본다.
- **내기 전에 짝(익절)이 걸어 둔 주문을 취소한다**(`ready` · `cancelPartner`; 번호를 모르는 주문이 있으면 먼저 찾아 잇는다). 풀린 주식이 넉넉해도 거둔다 — 한쪽이 나간 뒤에도 다른 쪽이 살아 있으면 짝으로 건 수량보다 많이 팔린다. 그사이 체결된 만큼은
  그 자리에서 이 예약에서 빠지므로 수량은 거둔 뒤의 것을 쓴다. 거두기부터 주문까지 그 종목의 줄 하나에서 한다. **취소가 확정되지 않았으면(짝이 낸 시장가의 결말을 모르는 것, 번호를 모르는 익절을 목록에서 찾지 못한 것도 같다) 한 번은 기다리고, 다음 틱에도 그러면 판다**: 지금 팔면 둘 다 나갈 수 있지만, 취소 하나가 손절을 계속 막으면 안 된다. 풀린 주식은 매도 가능
  수량에 늦게 돌아올 수 있어 몇 초 기다린다(`freed`).
- **예약 매도는 팔 수 있는 만큼만 판다**(`upTo`): 거절하면 손절이 아무것도 팔지 않고 끝난다. 걸어 둔 매도(직접 건 지정가 포함)가 주식을 묶고 있거나, 걸어 둔 매수 때문에
  증권사가 거절하면 그것을 취소하고(사유 `canceled-for-exit`) 낸다. 취소부터 모두 내고 확정은 함께 기다린다(`cancelResting`, 손절이면 약 4초). 기다리는 시장가 매도는 거두지 않는다 — 거래가 멈춘 동안 손절 둘이 매 분 서로의 것을 거두며 돈다. **계좌에 있는데 지금 팔 수 없는 나머지는 그 예약에 남긴다**(`left`: 취소가 늦는 주문, 증권사 앱에서 건 주문, 봇의 매수가 잡은 몫):
  풀린 것부터 팔고 다음 분에 나머지를 다시 판다. 하나도 못 팔면 주문이 없는 502라 예약이 그대로 남는다. 몇 주가 있는지 셀 수 없으면(결말을 모르는 봇 주문) 아직 있는 것으로 보고, 확실히 내 것인 만큼만 판다.
- **팔 주식이 없다는 답은 이어진 두 틱에서 볼 때만 믿는다**(`isRepeated`, 프로세스 메모리; 그사이 조건이 풀렸거나 장이 바뀌었으면 처음부터 센다 — 몇 분 전인지로는 세지 않는다, 느린 증권사의 한 틱은 몇 분이 걸린다): 잔고가 잠깐 비어 오면 30일짜리 손절이 끝난다.
- **봇의 매도가 나가 있는 동안**(체결됐지만 아직 장부에 오르지 않은 때 포함) 내 수량이 모자라 보이면 409가 아니라 주문 없는 502다 — 증권사는 봇의 주식을 이미 뺐고 장부의
  봇 포지션은 그대로라 두 번 빠진다. 409면 손절이 거기서 `failed`로 끝난다.
- **내지 못했을 때**: 일시 장애(5xx이고 응답에 주문이 없다 — 매도 가능 수량 조회 실패 등)면 까닭만 적고 다음 틱이 다시 본다. 낼 수 없는 것이 확실하면(4xx — 팔 주식이 없다) `failed` + `note`이고 다시 시도하지 않는다. 예외 한 번에 끝내지 않는다. 한 장에 스무 번 냈는데도 다
  못 팔았으면 `failed`다(증권사가 처리한 적이 없는 것(`isUnsent`: 호출 한도, 연결 실패)과 반대 방향의 주문에 막힌 거절(`isBlockedByOpposite`)은 세지 않는다 — 몇 번을 거절돼도 그 주문이 없어지면 나간다).

### 취소, 수정, 짝

- **취소**(`cancelReservation`): 예약부터 닫고(크론이 다시 걸지 않게) 걸린 주문을 취소한다. 확정되기 전이면 응답에 `pending: true`와 그 주문의 번호 `placedId`가 있다(화면이 그것이 어떻게 끝나는지 보고 말한다). 응답의 `quantity`는 실제로 거둔 수량이다(일부 체결된 뒤면 예약한 것보다 적다). 증권사가 취소를 받지 않아 주문이 살아 있으면 예약을 되돌리고 502, 늦어서 다 체결됐으면 409다.
  걸려 있던 주문이 증권사 앱에서 정정됐는데 이어진 번호를 모르면(토스 — `isLost`) 취소했다고 하지 않고 409로 대기 목록을 보라고 한다.
  예약이 낸 주문을 `POST /api/orders`로 직접 취소 · 정정하면 409다 — 앱이 다시 낸다. 거래정지로 기다리는 손절의 시장가도 예약을 취소하면 함께 취소된다.
- **수정**(`amend`, `amendReservation`): 수량 · 조건 가격 · %를 바꾼다. 걸려 있으면 취소가 확정된 뒤에 고치고 다시 건다(확정되지 않으면 고치지 않고 409 — 둘 다 체결될 수 있다). `filled`는 고치기 시작할 때 화면이 보여준 `filledQuantity`이고, 그 뒤로 이 예약이 더 체결한 만큼은 바꾸려던 수량에서 뺀다(짝이 판 것은 빼지 않는다 — 고치기 전에 짝의 체결을 먼저 적으므로 적은 수량이 곧 남길 수량이다). 오늘까지인 예약을 정규장이 끝난 뒤에 고치면, 애프터장에 다시 걸리는 지정가는 그날이 끝날 때까지고 나머지는 다음 장의 것이 된다.
  `validDays`를 주면 유효 기간을 지금부터 다시 세고, `groupId`를 주면 그 묶음의 짝이 된다(매도 가격 예약만). 가격 예약에 %를, 시각 예약에 가격을 줄 수 없다(400). 고치는 사이 다 나갔으면 409다
  (`WHERE status = 'active'`). 감시 크론은 판단할 때 본 조건 그대로일 때만 낸다. 방향은 그대로라, 고친 조건이 현재가(정규장 밖이면 그 장의 가격 — `tradedPrice`)에 이미 맞으면 409(곧바로 주문이 나간다), 시세를 못 읽으면 502다. 시가 · 전일 종가 기준은 장이 열려 있을 때만 본다(끝난 장의 기준은 다음 장의 것이 아니다). 앞선 시도의 사유(`note`)는 지운다.
- **짝 조건**(`groupId`, UUID — 손절 + 익절): 매도 가격 조건만 묶는다(매수 · `at_close`는 400). 화면이 번호를 주지 않으면 서버가 하나 붙인다(나중에 반대쪽을 걸면 짝이 될 수 있게). 한쪽이 **체결된 만큼** 같은 묶음의 걸려 있는 나머지를
  줄이고, 남는 것이 없으면 취소한다(`settleConditionGroup`, `note`에 사유; 같은 계좌와 종목의 것만). 체결을 장부에 적는 트랜잭션 안이라 함께 되거나 함께 안 된다. 체결되지 않았으면 짝은 그대로다 — 한쪽이 거절됐다고 다른 쪽 보호까지 사라지면 안 된다.
- **짝이 아니어도 그 종목의 내 주식을 다 팔면 남은 가격 예약 매도를 취소한다**(`cancelExitsIfSoldOut` — 다시 샀을 때 옛 손절이 나가면 안 된다). 수동 매도가 체결됐을 때와, 앱에서 다시 사기 직전(10분보다 전에 건 것만)에 본다.
  남은 수량은 브로커의 보유와 매도 가능 수량 가운데 큰 쪽(못 읽은 보유가 0으로 올 수 있다)에서 봇의 열린 포지션과 **체결된 만큼의** 봇 매수를 빼고 센다(`sharesHeld`). 1초 사이로 두 번 물어 두 번 다 없을 때만 하고, 봇의 매도가 나가 있거나 장부에 오르지 못했거나(`hasUnbookedBotSell`) 수량을 모르면 손대지 않는다.
  사기 직전에는 **그 예약을 건 뒤에 판 기록이 증권사의 목록(이레)에 있어야** 한다: 아직 없는 주식에 미리 건 손절이면 지우면 안 된다. 이 확인이 10초 안에 끝나지 않거나 조회가 실패하면 **사지 않는다**(주문 없는 502) — 산 뒤에
  끝나는 확인은 방금 산 주식을 보고 옛 손절을 남긴다. 결말을 모르는 봇의 주문이 있어 셀 수 없는 것은 다시 물어도 같으므로 막지 않는다.
- 두 크론 모두 `cron_runs` 감사 행을 쓰지 않는다(1분 크론) — 예약 행과 그것이 낸 주문(`manual_orders.condition_id`)이 기록이다(`fired_price`, `resolved_at`, `manual_order_id`, `note`).
  메일도 없다.
- 테스트: `api/__tests__/resting.integration.test.ts`(실제 Postgres, 실제 크론과 핸들러, 가짜 메리츠), `conditions.test.ts`(감시).

## 즉석 AI 분석 (dashboard 경로)

`POST /api/analysis/trigger`는 그 종목의 **기술적 분석**(고른 시간축, 기본 일봉) 또는 **뉴스 분석**(`type: 'news'`)을 review 크론과 같은 러너(`runTechnicalAnalysis` / `runNewsAnalysis`, `ANALYSIS_TIER`)로,
요청한 회원(`getSessionUser` — 세션 없는 Access·개발 우회 로그인이면 익명)의 id를 core `tierContext.userId`에 실어 돌려
`analysis_results`에 저장한다. 등급이 회원 등급 이상이어야 지지·저항·진입·손절·목표가 걸러지지 않는다(core `filterAnalysisResult`). 차트의 AI 작도(`/api/chart`의 `drawings`)가 그 행에서 나온다. 주문과 무관하다.

- 요청 안에서 기다리지 않는다: 시작하고 202 `{ status: 'running' }`. 화면이 `GET ?symbol=`으로 끝났는지(`idle`)와 마지막 실패 사유를 묻는다.
- `symbol: 'MARKET'` + `type: 'news'`는 시장 전체의 요약이다: 하루치 시장 뉴스에서 시장을 말하는 기사 20건을 읽고 core `runMarketNewsDigest`로 정리한다.
- `extended: true`면 기술적 분석이 정규장 밖의 봉과 가격까지 본다(`extendedBarsProvider`, core `includesExtendedHours`). `<시간축>+ext`로 저장해 정규장 분석을 찾는 곳(review 크론의
  재사용, 지난 분석 참고, 정규장 화면)이 집지 않는다. 시간외 시세를 못 읽으면 실패로 끝낸다 — 정규장만 본 결과를 시간외까지 봤다고 저장하지 않는다.
- 진행 상태 · 방금 받은 분석 · 마지막 오류는 **종목 + 종류 + 시간축 + 시간외 포함 여부**마다 따로 본다. 뉴스는 시간축이 없고 review 크론과 같이 `1Day`로 저장한다.
- 비용 가드: 30분 안에 받은 같은 시간축의 분석이 있으면 200 `{ status: 'fresh' }`(돌리지 않는다 — `{ force: true }`면 건너뛴다: 화면이 그 답을
  보여준 뒤의 두 번째 누름 = 재분석), 같은 종목이 돌고 있으면 그대로 202,
  동시에 2건까지(429), 설정에서 그 종류의 분석이 꺼져 있으면 409. 런 하나의 시한은 300초.
- 진행 상태와 마지막 오류는 **프로세스 메모리**에 있다 — 재시작하면 사라지고(결과는 DB에 있으면 남는다), 서버가 여러 대면 맞지 않는다.

## 주식 분할 (`_lib/stock-splits.ts`)

왜와 한계는 루트 `CLAUDE.md` §주식 분할. 여기는 어떻게 도는가다.

- `settleSplits(db, quotes, now)` — `execute`와 `conditions` 크론이 시세를 읽은 직후, 포지션과 예약을 판단하기 전에 부른다(포지션 청산 API도 장중이면 먼저 부른다). **어제 시각의 시세까지 거르지 않고
  넘긴다.** 종목마다 적어 둔 마지막 가격(`price_marks`)과 오늘 정규장의 첫 시세를 견준다. 15% 넘게 벌어졌으면 분할 목록을 읽어 `splitBehind`가 그 차이를 설명하는 것을 고른다(`explain`). 그대로 받는 날짜는
  마지막으로 본 날의 **다음 날부터 오늘까지**다. 사흘 앞까지와 내일로 적힌 것은 **공급자의 전일 종가까지 새 기준으로 와 있을 때만** 받는다 — 아니면 분할 전날이나 며칠 뒤의 폭락이 분할로 읽혀 손절이 멈춘다. 분할 당일에 전일 종가를 바꿔 주는 것을 확인한 곳은 FMP뿐이라, 증권사의 것으로 가릴 수 없으면 FMP의 전일 종가도 본다. 전일 종가는
  첫 체결 뒤에 늦게 바뀔 수 있어, 우리가 이미 반영한 분할이 아니면 개장 뒤 30분까지는 `hold`로 두고 기다린다.
  오늘 체결이 없는데 가격이 벌어져 있으면(공급자가 첫 체결 전에 새 기준으로 바꿔 놓았다) 시간과 상관없이 첫 체결까지 `hold`다. `execute`는 비어 있는 손절가를 채우기 **전에** `hold`를 본다 — 평단은 옛 기준인데 일봉은 이미 새 기준일 수 있다.
  돌려주는 `hold`는 이번 틱에 가격으로 판단하면 안 되는 종목, `priorClose`는 앞 장의 끝에 우리가 본 가격(새 기준)이다. 공급자의 전일 종가와 그것이 15% 넘게 다르면 지금 가격에 가까운 쪽을 쓴다(`withPriorClose`).
  한 종목의 실패가 다른 종목의 판단을 바꾸지 않는다.
- `settleSplitsByHoldings(db, holdings, now)` — 브로커 보유를 장부와 견주기 전에 부른다(`reconcile`, 보유 동기화, `isAwaitingSplit`; 그 계좌의 컨텍스트). 증권사가 장이 열리기 전에 수량을 먼저 바꾸면 그것과 목록으로 알아본다:
  수량이 비율과 정확히 맞고, 봇의 주식이면 증권사의 평단까지 새 기준이어야 한다(증권사 앱에서 두 배로 산 것은 평단이 그대로다). 적힌 날의 장을 우리가 보았는데 가격이 벌어지지 않은 분할은 다음 장까지 두고 본다.
  돌려주는 종목은 장부에는 반영했는데 이 증권사가 아직 바꾸지 않은 것이다. 분할 앞의 마지막 대조에 적힌 그 계좌의 보유(`cron_runs.summary.held`, `heldBefore`)와 견준다(`isUnsplit`): 그 뒤로 앱이 사고판 것까지 더해 수량이
  맞으면 바꾼 것이고, 맞지 않으면 앱 밖에서 팔아도 그대로인 평단으로 가른다. 새 수량을 한 번 보면 `settled_brokers`에 적고 더 견주지 않는다.
- `isAwaitingSplit(db, symbol, mixed)` — 파는 길(봇 · 수동 · 예약)과 "다 팔았으면 예약 취소"가 수량을 믿기 전에 묻는다. 최근에 나눈 종목이 아니면 증권사에 묻지 않는다. 봇의 주식과 섞여 있으면 묻는다 — 증권사가 먼저 바꿨을 때 옛
  장부로 봇 몫을 빼면 봇의 주식을 판다. 파는 종목만 본다. 분할로 보이는데(수량과 평단이 같은 비율로 바뀌었다) 목록을 읽지 못했거나, 평단은 새 기준인데 수량이
  맞지 않으면(앱 밖에서 산 주식이 섞여 있다) 던진다: 직접 내는 매도는 받지 않고, 봇의 청산은 막지 않는다. 뒤의 것은 장이 열려 가격으로 알아보면 풀린다.
- `mayBeSplit(db, symbol, now)` — 데이장과 프리장에 이 종목의 지정가를 내면 안 되는가(`resting`). 이 장의 체결과 앞 장에서 적어 둔 가격(`price_marks`)이 있으면 둘만 견주고 목록을 묻지 않는다. 하나라도 없으면 `isSplitPending`과 증권사의 마지막 종가를 본다. 읽지 못했으면 던진다(그 분에는 내지 않는다).
- 크론은 목록을 `listedSplits`로 읽는다: FMP가 거절하는 때(매 분 48초 ~ 8초)를 넘겨 8초 뒤 한 번 더, 모두 합쳐 15초까지. 크게 벌어진 종목이 여럿이면 함께 묻는다 — 차례로 기다리면 다른 종목의 손절이 그만큼씩 늦는다. 읽은 목록은 10분 돌려쓴다.
- `isSplitPending(db, symbol, now)` — 이 무렵으로 적혔는데 아직 반영하지 않은 분할이 있는가. 오늘 체결을 보지 못한 장 시작 **매수**는 이것을 보고 내지 않는다.
- `splitRefusal(db, symbol, side, now)` — 예약을 걸거나 고치기 전에 묻는다(`conditions.ts`). 앞 장의 날짜부터 다음 장의 이튿날까지 적힌 분할이 있으면 개장 30분 뒤까지, 이미 반영한 분할이면 다음 장이 열릴 때까지 받지 않는다.
  목록을 3초 안에 못 읽었으면 받는다 — 확인 하나의 실패가 예약을 막으면 안 된다. 분할이었으면 증권사에 내기 전에 다시 보고(`mayBeSplit`), 장부에 반영할 때 그 무렵에 정한 예약을 취소하고 알린다.
- `applyStockSplit`(`lib/db/stock-splits.ts`) — 종목마다 줄을 세워 한 트랜잭션에서 모든 계좌의 포지션과 예약을 고치고 `stock_splits`에 적는다. 같은 종목의 열흘 안 분할은 같은 분할로 보아 **한 번만** 반영한다. 새 기준은 그 거래일의
  데이장(전날 20:00 ET)부터다. 그 뒤에 연 포지션은 건드리지 않는다. 그사이 보유 동기화가 증권사의 새 수량으로 덮었으면 **덮기 전의 장부에** 곱한다. `trades`에는 쓰지 않는다 — 분할은 체결이 아니다. 1주가 되지 않은 포지션은 닫고 예약은 취소한다.
  예약은 새 기준이 시작되기 전에 정한 것(`set_at`, 없으면 `created_at`)만 바꾼다. 그 뒤 첫 개장까지 정한 것은 어느 기준인지 알 수 없어 취소한다.
- 예약을 걸 때 `markPrice`가 그 종목의 마지막 정규장 가격을 적어 둔다 — 밤에 건 예약이 다음 날 분할을 만나도 견줄 가격이 있어야 한다.
- 분할을 반영한 뒤에 알게 된 그 앞의 봇 체결은 자동으로 복구하지 않는다(`needs_review`).
- 저장된 AI 기술적 분석은 분할을 반영하기 전의 것을 쓰지 않는다(`lastSplitAt` — `/api/chart`와 지난 분석 참고).
- 테스트: `api/__tests__/stock-splits.integration.test.ts`(실제 Postgres, 실제 크론과 핸들러).

## Toss 보유 동기화 (dashboard 경로)

`GET /api/positions/sync`가 미리보기, `POST { hash }`가 적용이다. 한 계좌의 일이다 — `?broker=<name>`으로 고르고(없으면 첫 번째 계좌,
설정에 없는 이름은 400), 그 계좌의 크론 락 둘을 잡는다. 그 뒤는 계좌 하나일 때와 같다(설정 페이지의 계좌별 "보유 동기화" 카드 — 토스·메리츠·가상 계좌 모두 같은 경로다,
[`docs/specs/2026-11-06-holdings-sync-design.md`](../docs/specs/2026-11-06-holdings-sync-design.md)).
비교는 reconcile과 **같은 함수**(`lib/db/holdings-sync.ts`의 `diffHoldings`)다. 봇 포지션의 수량을 줄이고 평단을 브로커 값으로 고치고(`update`),
브로커에 없는 포지션은 닫는다(`close`, `close_price` NULL). **새로 만들거나 늘리지 않는다** — 봇 장부보다 많은 주식은 운영자가 직접 산 것이다. 결과를 모르는 봇 주문의
주식일 수 있는 것은 reconcile이 메일로 알리기만 한다(`orphanMessages`). 소수 주는 내린다(정수 컬럼).

- **trades에는 쓰지 않는다** — 장부 교정은 체결이 아니다. 가짜 거래는 실현 손익·일일 한도를 오염시킨다.
  감사는 `cron_runs`(`cron_type = 'holdings_sync'`, `summary.items`에 전후 값).
- 거부(409): `dry_run`, in-flight 주문(`error` 포함) 또는 최근 7일 `needs_review`, execute·reconcile 락 경합,
  미리보기 이후 diff 해시 변경, 적용 중 포지션 변경(0행 → 롤백). 브로커 조회 실패는 502, 변경 없음.
- 적용은 두 락을 잡은 **뒤에** 주문 상태를 보고 브로커를 다시 읽는다.
- reconcile 메일은 **수량 불일치만** 보낸다(`quantityMismatchMessages`) — 평단 차이는 동기화로 고치되 경보하지 않는다.

### 증권사 앱에서 판 주식 (`_lib/outside-sales.ts` `settleOutsideSales`)

왜와 규칙은 루트 `CLAUDE.md` §수동 매매. reconcile이 분할을 반영한 뒤, 보유를 장부와 견주기 **전에** 부른다. 남는 차이만 불일치로 알린다.

- **빠져나간 수량을 잰다**: 런마다 종목별 보유와 장부 수량을 `cron_runs.summary.held`에 남기고, 다음 런이 (보유가 준 만큼) − (장부가 준 만큼)을 본다. 여기서 장부 수량은 앱이 사고판 것을 그냥 더한 것이다(봇 포지션 + `getManualShares`의
  `flow`; 앱 밖에서 산 주식을 앱에서 팔면 음수가 된다). 앱이 사고판 것은 양쪽에서 같이 움직이므로 남는 것이 앱 밖에서 빠져나간 수량이다. 없으면 증권사에 더 묻지 않는다.
- **매도 체결로 설명한다**: `listBrokerOrders`에서 앱이 낸 것(`order_tracking`, `manual_orders`의 주문 번호)과 이미 올린 수량을 빼고, 앞의 대조 뒤(30분 여유)에 체결된 매도가 빠져나간 만큼 있어야 한다. 모자라면 고치지 않고 **앞의
  기록을 그 시각(`at`)과 함께 넘겨** 다음 런이 같은 차이를 다시 본다. 장부가 모자라지 않고 주인 없는 손절도 없으면(앱 밖에서 산 주식이 줄었을 뿐이다) 설명되지 않아도 넘어간다.
- 보유 조회가 비어 오면 빠져나간 수량은 큰데 설명할 매도가 없다. 조금 전에 판 것이 있어도 앞의 런이 내역에 올려 이미 썼다. 팔고 도로 산 뒤처럼 남은 매도로 우연히 설명될 수 있어, **고치기 직전에 보유와 매도 가능 수량을 한 번 더 묻고** 더 많이
  있으면 고치지 않는다.
- 보유가 체결을 늦게, 또는 나눠서 따라오면 빠져나간 만큼만 올리고 나머지는 다음 런이 올린다. 30분이 지나도 빠져나가지 않은 나머지는 판 뒤에 도로 산 것이라 버린다. 그 주문이 올릴 때보다 더 체결됐으면(`fills[].seen`) 늘어난 만큼은 새 매도다.
- 앱에서 산 몫으로는 **그 매도보다 먼저 낸 매수**까지만 센다(`getManualShares`의 `placedBy`). 봇의 주식을 앱 밖에서 팔고 나중에 앱에서 사면, 판 것은 봇의 것이고 산 것은 내 것이다.
- 올린 매도는 `manual_orders`에 주문마다 한 줄이다(`status = 'outside'`; `quantity`는 판 수량, `filled_quantity`는 그 가운데 앱에서 산 몫). 나눠 체결되는 지정가는 늘어난 만큼을 그 줄에 더한다. 봇 포지션, 손절 · 익절의 취소와
  **한 트랜잭션**이다(`lib/db/outside-sales.ts`). 봇 포지션을 고칠 때는 `execute` 락을 잡는다. 평단과 손절가는 그대로고, 무엇을 바꿨는지는 그 런의 `summary.outsideSales`에 남는다.
- 손절과 익절은 내 주식이 1주도 남지 않았을 때, **그 매도보다 먼저 건 것만** 취소한다. 판 기록이 없으면 둔다 — 사기 전에 미리 건 손절일 수 있다. 메리츠의 당일 목록에는 체결 시각이 없다: 앞의 대조 때까지는 팔지 않은 것으로 본다.
- 그 런에서 손대지 않고 앞의 기록을 넘기는 종목: 증권사가 분할을 아직 반영하지 않았다, 결말이 나지 않은 봇 주문이나 수동 주문이 있다(목록을 읽은 **뒤에** 한 번 더 본다 — 읽는 사이에 앱이 낸 주문은 번호를 적기 전이라 앱 밖의 것처럼 보인다),
  앱이 판 것이 보유에 아직 나타나지 않았다(한 번만 기다린다), 락을 못 잡았다, 주문 목록을 못 읽었다. 보유와 장부가 어긋난 채로 적으면 다음 런이 재는 차이가 틀어져 며칠씩 맞추지 못한다.
- 견주지 않고 지금부터 다시 세는 종목: 앞의 대조가 없거나 이레를 넘었다, 그사이 분할을 반영했다(두 기록의 기준이 다르다). 그때 장부가 모자라면 불일치로 남는다.
- `dry_run`에서도 앱에서 산 주식과 예약은 진짜라, 그것이 있는 계좌는 이것만 한다(모의 포지션은 견주지 않는다).
- 못 보는 것: 토스는 지정가 · 시장가 · 장마감지정가로 낸 주문만 목록에 준다. 그 밖의 방법으로 팔았으면 불일치로 남는다.
- 테스트: `api/__tests__/outside-sales.integration.test.ts`(실제 Postgres, 실제 reconcile, 가짜 메리츠).

## Reconcile Cron Flow

1. Acquire lock (`cron:reconcile:lock`, 5min TTL)
2. Query all `submitted` orders from `order_tracking`
3. For orders older than 30 minutes: cancel at the broker **first**, then mark `timeout` + email
   (urgent for sells). This holds on the broker-poll-failure path too: a failed `getOrder` says
   nothing about whether the order is still live, and a terminal `timeout` takes it out of the
   in-flight set forever — a later fill would never reach the books and the next execute tick
   would place a second order. A failed cancel keeps the row in flight (`cancel_failed`) and is
   retried, but only for 6 hours: past that the row moves to `needs_review`, because a cancel
   that has failed for a whole session will not start working, and an eternal in-flight row
   blocks that symbol's entries forever while mailing every 10 minutes
3a. A timed-out row **without a broker id** (the order POST timed out / errored — the broker may still have taken
   it) is first looked up in the broker's order list (`listBrokerOrders`: same symbol, side, quantity, ordered
   2 min before … 10 min after our `submitted_at`, not already on another row). One match → adopt its id
   (`adopted_broker_order`, status `submitted`; the next run resolves it through `getOrder`). Several → `needs_review`.
   None → `timeout` as before. Lookup failure → stay in flight (`broker_lookup_failed`, mail), `needs_review` after 6h.
   Without this a filled sell was closed as `timeout` and never booked.
4. Run DB consistency check (`checkConsistency`) — find filled orders without matching trades
5. If inconsistencies found, send alert email

`autoRecoverFilledOrders` only scans `status = 'filled'`, so a recovery that cannot succeed
(no fill price, a position update that matches no rows, or a position **opened after the order
was submitted** — a re-entry, not the shares that order sold) is moved to `needs_review`. Left at
`filled` it would be retried every 10 minutes for 24 hours and mail the operator each time.

## Circuit Breakers

| Breaker | Config Key | Default | Behavior |
|---|---|---|---|
| Kill switch | `trading_enabled` | `true` | **Halts everything, exits included.** Re-read before each order |
| Daily trade limit | `max_trades_per_day` | 20 | Blocks entries only (`mr_skip_breaker`). Exits still run |
| Daily loss limit | — (derived) | slot × 16% | Realized today + **today's** unrealized change. Blocks entries and sets `forceFullExit`. $25k / 8 slots → $500. Does not block 1x index entries (see Index orders) — the days it trips are the days that rule's best entries come |
| Regime filter | `mr_regime_filter` | on | SPY < SMA200 → no entries that day (`mr_regime_off`). Not a risk breaker, no mail |
| Soft regime cap (option) | `mr_soft_regime_enabled` / `mr_soft_regime_max_positions` | off / 4 | SPY ≤ SMA50 → new entries only while `open positions < cap` (`mr_skip_soft_regime`). Open = held minus sells that actually went out today + in-flight buys (auto unfilled, semi_auto approvals) + needs_review symbols. A slot is used by an order that went out (filled, accepted, approval queued) or whose call threw after starting; rejected / unaffordable ones do not use one. SPY missing with only the cap on → cap assumed active, entries continue inside the room; the day's first real reading is reused on retried ticks. Existing positions and exits are never touched. Not a risk breaker, no mail |
| Weekend entry block | `mr_weekend_entry_block` | on | Tomorrow is not a US trading day → one `mr_skip_weekend` row, no RSI(2) entries. Exits and the index track are untouched. Not a risk breaker, no mail |
| Index orders | `idx_orders_1x` / `idx_orders_3x` (+ `idx_track_enabled`) | on | A live group's symbols belong to the index rule: excluded from RSI(2) candidates, the K price sample, the MA5 / time exits and the stop backfill. Decision tick only. Exit: `holdDays ≥ 5` → `idx_exit` (else `idx_keep`); with no bars **or no live price** (bars then end yesterday and count one day short) the hold is counted on the calendar (`tradingDaysSince`), and `auto` sells at market without a price, so a data gap cannot hold a stop-less position. Entry (before the stock loop): `decideIndexDip` = `idx_buy`, ranked by RSI(2), sized by `planEntry` with the group's slot (`indexSleeve`) and the group's own exposure, `stopPrice: null` → `idx_entry`. Same guards as the stock loop: run deadline, close cutoff, `entryBlock` → `idx_skip_breaker` (**except** the daily loss breaker alone does not block the 1x group — `INDEX_DIP_LOSS_BREAKER_EXEMPT`, the row carries `detail.breakerExempt`; a trade-limit hit or an unknown market status on the same tick still blocks it), in-flight / needs_review → `pending_order_in_progress`, unknown equity → `idx_data_error`, quantity 0 → `idx_skip_budget`, kill switch re-read. Missing quote / bars, or a today-bar with no range, for a flat live-group symbol → `idx_data_error` and **no `decisionPhase: 'done'`** (the window retries); too few bars → row only. `summary.allocation` records the shares used |
| Cash bracket | `alloc_cash_bracket` | on | Decision tick only. Run-start cash < $1,500 → the 3x group, < $3,000 → the 1x group (`cashBracket`; not applied when that group places no orders or cash is unknown). That cash is treated as a fresh small account: the group's sleeve = run-start cash × 100% (slots by `indexSleeve`), its cap counts only this run's buys (positions already held are outside it), the other group's sleeve is 0 (`idx_skip_budget`, `detail.budget.cashBracket`), and the RSI(2) candidates are dropped with one `mr_skip_cash_bracket` row. Exits, the daily loss limit, K and `summary.allocation` stay on the configured shares; `summary.cashBracket = { group, cash }` records the tick. Not a risk breaker, no mail |
| Second track ledger (record-only) | `idx_track_enabled` | on | `_index-dip.ts` runs at the end of the decision tick, after every order, and only returns rows: `idx_buy` / `idx_sell` / `idx_hold` / `idx_data_error` (`detail.idx`). They are stored with the run but kept out of `decisionsByAction` and the 'done' check, so a failure there neither blocks nor retries the real decision. No orders, positions, cash or mail. `/api/status` → `indexDip` summarises the virtual book |
| Budget | — (derived) / cash | slot / equity | `planEntry` quantity 0 → `mr_skip_budget`. Absolute caps $25k / $110k |
| Account bot budget | `bot_budget_<broker>` | no row = all USD | Caps the cash the run sees (step 4a), so equity, K, the caps, the daily loss limit and the cash bracket are those of an account holding only that much. Cost basis, not market value: a falling position must not free budget. Holdings above the budget are kept, never sold for it. **0** → one `skip_bot_budget` row, entries of both tracks are not evaluated, exits already ran, the decision is `done`, and the entry side of the daily loss check is skipped (nothing to block; the mail would say it blocks entries). Approving a queued buy does not re-check it. Not a risk breaker, no mail |

**A risk breaker stops new risk, never risk reduction.** The loss breaker used to sum the unrealized P&L **since
entry**. With multi-day holds one −10% position filled the $500 limit and blocked every entry for days — exactly the
days this strategy buys (backtest: 366 signals blocked in 2023-26, annual return 19.6% → 12.7%, MDD 30% → 28%). The
unrealized term is now `quantity × (price − reference)`, reference = entry price if opened today, else FMP
`previousClose` (entry price when missing — substitute, never exclude). A quote more than 25% away from its reference
is treated as a possibly corrupt tick (one mail per day): a **loss** still counts, a gain is dropped — a corrupt spike
must not mask losses, and a real crash must reach the breaker when the stop can't act (`mr_stop_atr = 0`, semi_auto).

`forceFullExit` (loss breaker tripped): every exit is already full-size under this strategy, so what it adds is
**leaving positions whose price stays unknown** — no live price in `auto` for 3 consecutive execute runs
(`mr_forced_exit`). It used to fire on the first miss and on missing daily bars: on 2026-10-16 one tick of FMP 429
sold ARM·LRCX·AMAT at market (−$227) with the breaker up from a sector-wide dip, the next tick's quotes were fine.
A transient data gap is not evidence the position is failing; a persistent one is.

The response and audit row when a breaker trips with nothing held and no decision to make:
`{ skipped: true, reason: 'daily_loss_limit_reached' | 'daily_trade_limit_reached' }`, `cron_runs.status='skipped'`.
Otherwise the run proceeds and `summary.entriesBlockedBy` / `exitsForcedFull` record it.

## 매매 실행 주기 (execute_interval_min)

`execute_interval_min`은 **5 또는 10분**이다. 이 간격이 정하는 것은 재난 손절의 반응 지연뿐이다 — 진입과
규칙 청산은 하루 1회 판단 틱에서만 한다. 게이트가 `(분 − 7) mod 간격`이라 마감 20분 창 안의 틱 수가
간격마다 다르다(5분 4틱, 10분 2틱, 15·20분 1틱, 30·60분 0틱). 한 틱뿐이면 그 틱이 락 경합이나 일시
장애로 판단을 못 한 날은 판단이 통째로 사라지므로, 재시도 틱이 있는 값만 허용한다. 설정 조회 실패는
기본값으로 **진행**한다.

## Quiet hours

No email is sent from **00:00 KST until the digest hour** (`config.digest_hour_kst`, integer
1–23, default 10 → 00:00–09:59); anything raised in that window is queued
(`notification_queue`) and delivered as one summary at that hour by the hourly `digest` cron.
Every dispatcher (execute, reconcile, approve) and the digest read the hour through
`readDigestHour` — if they disagreed, mail queued after the digest ran would wait a day. The
window is expressed in the operator's local time on purpose — the point is that they are
asleep, and the US session runs through the middle of it.

The per-event gate still wins over queueing: if the channel or the event is off, nothing is
sent *or* queued, so turning email off really turns it off. If email is off when the digest
runs, queued rows are marked consumed without sending, so a disabled channel cannot grow the
queue without bound. A failed send leaves rows unsent so the next run retries — duplicate
delivery is preferable to a silently lost fill notification.

## Order Lifecycle

```
createOrderTracking(submitted) → API call → updateOrderTracking(filled/rejected/error)
                                                      ↓ (if stays submitted)
                                          reconcile cron → timeout after 30min → email alert
```

## Rules

- Files prefixed with `_` are shared helpers, never mounted as routes.
- Dashboard routes enforce HTTP method (405 on mismatch).
- **There is no platform-imposed run limit** — the process is long-lived, so every bound is one
  the code sets: execute's 900s run deadline, the review cron's 1200s deadline, and the Redis lock
  TTLs. The old `maxDuration: 800` (Vercel Pro) is gone, which is why those numbers were re-derived
  rather than inherited.
- Errors are caught **per symbol** in both the execute cron and the review cron — one symbol's
  failure never drops the other symbols' results.
- Position close uses atomic DB update (`WHERE status = 'open'`) — returns 409 on race condition.
- Execute, reconcile and review crons use distributed locks (Redis SETNX) — concurrent invocations return `{ skipped: true }`.
- Cron runs write a `cron_runs` audit row (`running` → `completed`/`skipped`/`error`). A row stuck in `running` past `CRON_STALE_AFTER_MS` (45 min — must exceed both the longest run and the analysis lock TTL of 30 min, or the sweeper stomps a live run's row) belongs to an invocation that timed out before writing its finish row; the next cron invocation finalizes it to `error`/`timeout` via `finalizeStaleCronRuns` (never deletes).
- Trade + position mutations are wrapped in DB transactions for atomicity.
- `health.ts` requires no authentication — designed for uptime monitoring services.
