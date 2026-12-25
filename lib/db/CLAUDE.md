# lib/db/ — Infrastructure (Database)

PostgreSQL database layer using `pg` (node-postgres) + Drizzle ORM (`drizzle-orm/node-postgres`).
Provider-neutral: runs against Neon today and AWS RDS PostgreSQL 17 after the cutover — same wire protocol,
no provider SDK. Result objects keep `{ rows, rowCount }` (`partialClosePosition`/`averageIntoPosition`/
`seed-operator` read `rowCount`), and `db.transaction()` is a real interactive transaction on a pooled client.

## Files

| File | Responsibility |
|------|---------------|
| `schema.ts` | Drizzle table definitions (20 tables) |
| `index.ts` | `createDb()` factory (`pg` Pool, `max: 10`, 'connect'/'error' listeners that keep a dropped connection from killing the process), `Db` and `DbOrTx` type exports |
| `connection-config.ts` | `buildPoolConfig(url)` — TLS policy + pool hardening (`connectionTimeoutMillis: 10_000`, `keepAlive: true`, `keepAliveInitialDelayMillis: 30_000`. The 10s bounds both a hung private-RDS connect AND waiting for a free slot when the pool is full — pg-pool cannot split them; it does not bound query run time. Without the initial delay, keepAlive falls back to the OS default of 7200s and is inert). A URL is local only if every effective host (URL host AND `host`/`hostaddr` query values) is a local host or socket path; local URLs keep the URL as-is; every other host gets `ssl: { rejectUnauthorized: true }` and the URL's `sslmode`/`ssl`/`uselibpqcompat`/`sslnegotiation` are stripped (`sslmode=disable`/`no-verify` throw). Reason: `pg` with no `sslmode` connects in plaintext, and `require`/`prefer`/`verify-ca` are `verify-full` aliases that print a deprecation warning. `channel_binding` is ignored by `pg` and left alone. RDS needs its CA bundle via `NODE_EXTRA_CA_CERTS` (set in the Dockerfile) |
| `queries.ts` | 30+ query helper functions (all take `db: Db` or `db: DbOrTx` as first param) |
| `recovery.ts` | DB consistency checker: `checkConsistency()` — finds filled orders without matching trades |
| `holdings-sync.ts` | 브로커 보유 ↔ 열린 포지션 비교(`diffHoldings`, 순수 — reconcile 경보와 대시보드 동기화가 공유)와 적용(`applyHoldingsSync`, 한 트랜잭션, trades는 쓰지 않음). 브로커 타입은 구조 타입(`BrokerHoldingLike`)으로 받아 lib/trading에 기대지 않는다. 봇 장부보다 많은 주식은 운영자의 것이라 차이로 보지 않는다(매입금액은 그대로인데 수량이 15% 넘게 바뀌었으면 분할이라 불일치). 섞인 종목은 DB 평단을 유지. `orphanMessages` — 결과를 모르는 봇 주문(`getUnbookedBotQuantities`)의 것일 수 있는 주식. `mixedSplitMessages` — 직접 산 주식과 섞인 종목의 알아보지 못한 분할(앞의 대조가 남긴 보유와 견준다). `manualShortfallMessages` — 그 덜어내기가 가리는 경우(봇 포지션이 있는 종목에서 보유 < 봇 + 수동 몫)를 reconcile 경보로 낸다. `heldBefore` — 어느 시각 앞의 마지막 대조가 남긴 그 계좌의 보유와 장부 수량(`cron_runs.summary.held`) |
| `manual-orders.ts` | 수동 주문 장부(`manual_orders`) 쿼리 — 삽입·갱신·최근 목록·미확정 주문·종목별 수동 몫(`getManualNetBySymbol` — 체결 하나하나(`fills`)를 시간순으로 더하고 0 아래로 내리지 않는다; 주식 분할은 그 시각에 배수를 곱한다. 그냥 더한 합은 `getManualShares`의 `flow`)·브로커 id 조회. 예약이 내는 주문은 `condition_id`로 잇는다: `insertManualOrder`가 **한 예약이 두 번 나가지 않게 하는 유일한 관문**이고(살아 있고 판단할 때의 수량 그대로일 때만, 끝나지 않은 주문이 없을 때만 적는다), `updateManualOrder`의 트랜잭션(행 잠금)이 늘어난 체결을 예약과 그 짝까지 옮긴다(`settleReservation` · `afterCut` — 무엇으로 끝났을 때 어떻게 되는지는 [`api/CLAUDE.md`](../../api/CLAUDE.md) §예약과 주문의 표). 예약마다 지금까지 체결한 수량은 `getReservationFills`. 계좌 컨텍스트를 따른다(`brokerScope`) |
| `conditional-orders.ts` | 조건 주문(`conditional_orders`) 쿼리 — 삽입·목록·걸린 조건·만료·짝 맞춤(`settleConditionGroup` — 손절 + 익절 묶음의 하나가 체결된 만큼 걸려 있는 나머지를 줄이고, 남는 것이 없으면 취소), 취소와 실패(`endConditionalOrder`; 수정(`amendConditionalOrder`)과 같이 `WHERE status = 'active'`). 다 체결돼 끝나는 것(`triggered`)은 `manual-orders.ts`가 적는다. 계좌 컨텍스트를 따른다(`brokerScope`) |
| `outside-sales.ts` | 증권사 앱에서 판 주식 — 봇 포지션, 내역, 주인이 없어진 손절 · 익절을 한 트랜잭션에서 고친다(`applyOutsideSales`), 주문마다 이미 올린 수량(`getBookedSales`). 찾는 일은 `api/_lib/outside-sales.ts` |
| `stock-splits.ts` | 주식 분할 — 종목마다 마지막으로 본 가격(`getPriceMarks` · `setPriceMarks`)과, 분할 하나를 모든 계좌의 포지션과 예약에 한 번만 반영하는 트랜잭션(`applyStockSplit`). 분할은 계좌의 일이 아니라 종목의 일이라 계좌 컨텍스트를 따르지 않는다. 새 수량을 본 증권사만 계좌마다 적는다(`markBrokerSettled`). 알아보는 일은 `api/_lib/stock-splits.ts` |
| `schema-readiness.ts` | `checkSchemaReadiness()` — probes that the most recently added table/column (currently `manual_orders.condition_id`, migration 0027) exists, for `/api/health?ready=true`. Only 42703/42P01 report not-ready; anything else (timeout included) reports ready, since it can't prove a mismatch |
| `migrate.ts` | Migration runner script (CLI). The node-postgres migrator runs all pending migrations (and their journal rows) in **one transaction**; the pool is ended in `finally` so the process exits, and a failure sets exit code 1 (`reportFailure`). Constraints for new migrations: no `CREATE INDEX CONCURRENTLY` (apply by hand), a new enum value cannot be used by a later migration in the same batch (split into separate runs), and `ALTER TABLE` locks are held until the whole batch commits (ship big-table migrations alone). Runs from a developer machine only — the runtime image has no `drizzle/` folder; RDS is reached through the SSM tunnel with `sslmode=no-verify` (docs/DEPLOYMENT.md §1) |
| `seed.ts` | Mock data seeder for dashboard preview (strategy defaults: `mr_*` (incl. `mr_soft_regime_enabled` false / `mr_soft_regime_max_positions` 4), `dry_run_cost_bps`, $25k paper deposit — slots and caps are derived from equity, not seeded) |
| `seed-operator.ts` | Operator account provisioning + data-ownership backfill (CLI, `yarn db:seed-operator`) |
| `clear.ts` | Deletes all data from all tables (with confirmation prompt). Ends its pool when done |

## Tables

| Table | Purpose |
|-------|---------|
| `users` | Operator accounts (uuid pk, bcrypt `password_hash`) — column shapes mirror siglens so the systems can be merged later |
| `sessions` | Login sessions (cookie value = row id, expiry enforced on read) |
| `watchlist` | Symbols to monitor |
| `analysis_model_config` | Per-analysis-type model + BYOK settings |
| `analysis_results` | Latest analysis snapshots (JSONB). `timeframe` is the bar size (`1Day`, `1Hour`, …); an analysis that also read extended hours is stored as `<timeframe>+ext`, so an equality filter on `1Day` never picks it up. `app_version`은 이 결과를 만든 **프롬프트 세대**(배포 태그) — 프롬프트 원문은 저장하지 않으므로 전후 비교의 유일한 축이다 |
| `positions` | Open/closed positions (unique index on broker+symbol+open status — one position per symbol **per account**). `stop_price` = disaster stop (NULL: no stop, or opened via approval/recovery — execute fills it) |
| `trades` | Execution history (with reason + mode + cronRunId) |
| `trade_audit` | AI 호출 1건의 **원문** — 나간 프롬프트와 받은 응답. 지금은 `kind = 'entry_review'`(기록 전용 리뷰, `correlation_id = review-<cron_decisions.id>`)만 쓰고, `entry`/`exit`는 2026-09-24 이전 사이징 게이트의 기록이다 |
| `pending_orders` | Approval queue (semi_auto mode) |
| `config` | Key-value settings (JSONB value) |
| `order_tracking` | Order lifecycle tracking (unique idempotency key, `client_order_id` Toss idempotency key, status transitions) |
| `notification_config` | Email channel settings |
| `cron_runs` | One row per cron invocation (health: status, outcome, duration, summary) |
| `cron_decisions` | Per-symbol/per-order decision audit (action + reason + `detail.mr`, linked to cron_runs by run_id) |
| `news_cards` | Per-news LLM summary cards (keyed by news id) |
| `notification_queue` | Notifications deferred during quiet hours, drained by the morning digest cron |
| `manual_orders` | 매매 화면에서 운영자가 직접 낸 주문(계좌별). `limit_price`가 있으면 지정가. 가격 정정은 원주문을 `replaced`로 닫고 **새 행**을 만든다(브로커의 주문 번호가 바뀐다). `resolved_at`이 null이면 아직 살아 있다. `fills`는 체결을 알게 된 시각과 그때 늘어난 수량의 목록이다(`updateManualOrder`가 적는다) — 지정가는 낸 순서와 체결된 순서가 다르고 나눠 체결된다. **봇의 장부와 섞지 않는다** — 체결이 `trades`에 들어가면 봇의 일일 한도·손실 차단기를 먹고, `positions`에 들어가면 봇이 그 주식을 제 규칙으로 판다. 체결 수량의 종목별 순합이 "수동 몫". `cancel_requested_at`은 앱이 취소를 낸 시각이다(사람이 거둔 것과 가른다). `condition_id`는 이 주문을 낸 예약이다 — 부분 유니크 인덱스(`resolved_at is null`)가 예약 하나에 살아 있는 주문을 하나로 묶는다. `status = 'outside'`는 증권사 앱에서 판 것을 reconcile이 올린 행이다 |
| `conditional_orders` | 예약 — 지정가로 걸 수 있는 것은 장이 열려 있으면(데이장 ~ 애프터장) 증권사에 걸리고, 나머지는 서버가 지켜보다 수동 주문을 낸다. 지금 어디에 있는지는 적지 않는다: 그것이 낸 `manual_orders`에서 읽는다(`api/_lib/resting.ts`의 `whereIs`). 조건 가격은 `trigger_price`이거나 `trigger_basis`(시가 / 전일 종가) + `trigger_pct`(날마다 다시 계산)다. `quantity`는 아직 체결되지 않은 수량이다. `status`: active → triggered(다 체결됐다, `manual_order_id`) / failed(`note`) / canceled / expired. `group_id`가 같은 행은 한 짝(손절 + 익절)이다. `set_at`은 마지막으로 고친 시각이다(없으면 `created_at`) — 주식 분할의 새 기준이 시작되기 전에 정한 것만 바꾼다. `request_id`(유니크)는 화면의 요청 번호다 — 답을 못 받아 다시 눌러도 한 줄이다 |
| `price_marks` | 종목마다 정규장에서 본 마지막 가격과 앞 장의 끝 가격. 다음 장의 첫 가격과 견주어 주식 분할을 알아본다 |
| `stock_splits` | 장부에 반영한 주식 분할. `effective_at` 앞의 체결은 옛 기준이다. `detail`은 무엇을 어떻게 바꿨는가(잘못 반영했을 때 되돌릴 근거), `settled_brokers`는 새 수량을 반영한 것을 본 증권사 |

## Data Ownership

`watchlist`, `analysis_model_config`, `positions`, `trades`, `trade_audit`, `pending_orders`,
`config`, `order_tracking`, `notification_config`, `manual_orders` and `conditional_orders` carry a `user_id` FK to `users`.
`db:seed-operator` backfills existing rows and sets the column DEFAULT to the operator,
so the query helpers here **do not pass an owner** — Postgres fills it in.

Reads are not scoped by `user_id`. That is correct only while there is no signup and
exactly one account exists; adding signup requires scoping every read, dropping the
DEFAULT, and indexing `user_id`. See the comment on `ownerUserId` in `schema.ts`.

## Key Query Functions (added in audit)

| Function | Description |
|----------|-------------|
| `averageIntoPosition(db, positionId, qty, price)` | Atomic weighted-average price update via SQL (no read-then-write) |
| `reducePositionQuantity(db, id, soldQty)` | Atomic position quantity reduction for partial sells |
| `getTodayTradeCount(db)` | Count today's non-skipped trades (NY timezone) |
| `getDryRunCashFlowUsd(db)` | `dry_run` 모의 계좌의 순현금흐름(매도 − 매수). 잔고를 저장하지 않고 체결 원장에서 도출한다 — 저장 잔고는 원장과 어긋나면 스스로 복구되지 않는다 |
| `insertTradeAudit(db, params)` | AI 호출 1건의 프롬프트·원문 응답 적재(kind `entry_review`). 실패한 호출도 기록한다 |
| `setPositionStopPrice(db, id, price)` | 비어 있는 재난 손절가만 채운다(이미 있으면 덮지 않음) |
| `hasDecisionPhaseSince(db, since)` | 이 시각 이후 판단 단계를 끝낸 execute 런(`summary.decisionPhase = 'done'`)이 있는가 — 하루 1회 멱등 |
| `getMrSignalDecisionsSince(db, since)` / `hasTradeAuditCorrelation(db, id)` | 리뷰 대상 신호 조회와 리뷰 멱등 키 확인 |
| `getLatestSizing(db, { pricedOnly })` | 최근 execute 런의 `summary.sizing`(총자산 연동 사이징). `pricedOnly` = 시세로 칸 수를 계산한 판단 틱만 — 위험 틱의 칸 수와 승인 경로의 손실 한도 출처. 손상된 jsonb는 null. `SizingRecord`는 lib/strategy를 import하지 않으려고 구조 타입으로 둔다 |
| `getIndexDipRows(db, symbols)` | 지수 저가 마감 트랙의 `idx_buy`·`idx_sell` 행 전부(오래된 순). 가상 장부의 **유일한 원본**이라 `cron_decisions`를 지우면 기록도 사라진다 |
| `getTodayRealizedPnl(db)` | Sums per-sell `realized_pnl` (recorded at execution as (sellPrice − cost basis) × qty) for today's non-dry/non-skipped sells |
| `createOrderTracking(db, params)` | Insert order tracking record with idempotency key |
| `updateOrderTracking(db, key, updates)` | Update order status/price by idempotency key |
| `getPendingSubmittedOrders(db)` | Get all orders in 'submitted' status |
| `expireOldPendingOrders(db)` | Mark expired pending orders |

## Account scope (`broker` column)

`positions`, `trades`, `order_tracking`, `pending_orders`, `cron_runs`, `manual_orders` and `conditional_orders` carry `broker` (the account, default
`toss` for rows older than migration 0020). The query helpers take no account argument — they read the async
context (`lib/broker-context.ts`):

- **Inside `runWithBroker(name, …)`** (crons, close / approve / sync): reads are filtered to that account
  (`brokerScope(column)` in `broker-scope.ts`), inserts write it (`activeBroker()`).
- **Outside** (dashboard lists, health): reads return every account; an insert goes to the first configured account.

Scoped: `getOpenPositions`, `getOpenPositionBySymbol`, `getDryRunCashFlowUsd`, `getTodayTradeCount`,
`getTodayInflightOrderCount`, `getTodayRealizedPnl`, `getPendingOrders`, `getTrackedTossOrderIds`,
`getNeedsReviewSymbols`, `getBotClaimedBuyQuantities`, `getUnbookedBotQuantities`, `getPendingSubmittedOrders`,
`getSymbolsSoldSince`, `hasDecisionPhaseSince`, `getLatestSizing`, `getFirstSoftRegimeActiveSince`,
`getNoPriceStreak`, and the filled-order scans in `recovery.ts`. By-id updates need no scope. **Not** scoped on
purpose: `getRecentTrades` / `getCronRuns` (dashboard), `getMrSignalDecisionsSince` (one AI review per symbol) and
`getIndexDipRows` (the virtual ledger is one record, written by the first account's run only).

A new query over one of those five tables must decide which side it is on. Mocked-db tests cannot see a missing
scope — `api/cron/__tests__/dual-broker.integration.test.ts` runs both accounts against a real Postgres (PGlite).

## DbOrTx Pattern

Functions that participate in transactions accept `DbOrTx` instead of `Db`. This allows the execute cron to wrap trade insertion + position mutation in a single DB transaction:

```typescript
await db.transaction(async (tx) => {
    await insertTrade(tx, { ... });
    await closePosition(tx, positionId, price);
});
```

## Rules

- All numeric financial values stored as `numeric` (Drizzle returns strings). Convert with `String(value)` on insert, `Number(value)` on read.
- Hand-written `sql` templates: cast every bound parameter (`${x}::integer`, `${x}::numeric`). node-postgres sends params as `unknown`, so two params meeting (`$a * $b`) fail with `42725 operator is not unique`, and a mismatched assignment (e.g. `::text` into a `numeric` column) fails too. Mocked-db tests cannot see this — assert the rendered casts (`PgDialect().sqlToQuery`) instead. Assign numeric results directly to `numeric` columns.
- `queries.ts` functions are stateless — they receive `db` as a parameter, not a global.
- Use `onConflictDoUpdate()` for config upserts.
- Never import from `lib/strategy/` or `lib/analysis/` — this layer is pure I/O.
- `closePosition()` uses atomic WHERE clause (`status = 'open'`) to prevent double-close race conditions.
- `approvePendingOrder()` and `rejectPendingOrder()` similarly use atomic WHERE (`status = 'pending'`).
- `averageIntoPosition()` computes new avg price atomically in SQL — no read-then-write race.
- `reducePositionQuantity()` uses `WHERE quantity > soldQuantity` (strictly more — equal quantity goes to `closePosition()`) to prevent zero/negative quantities.
- `getTodayRealizedPnl()` sums each sell trade's recorded `realized_pnl` (single query) — avoids false alarms on buy-heavy days and the prior positions-join double-counting / same-symbol-reopen misattribution. Sell trades booked before the `realized_pnl` column existed carry null and are excluded (negligible deploy-day edge).
- `checkConsistency()` / `autoRecoverFilledOrders()` match a booked trade by `client_order_id` when the order has one (precise), else fall back to the loose symbol+side+executed-after condition.

## Testing

Tested with mocked Drizzle builder chain.
