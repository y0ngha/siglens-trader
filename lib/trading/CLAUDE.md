# lib/trading/ — Infrastructure (Broker Open APIs)

Order execution and account layer. One abstraction (`Broker` in `types.ts`), three implementations:
Toss Securities (`toss/`, `https://openapi.tossinvest.com`), Meritz Securities (`meritz/`) and a virtual
account (`paper.ts`).

## Broker selection

`BROKER` env — a comma-separated list of accounts out of `toss` (default) / `meritz` / `paper`, e.g.
`BROKER=toss,meritz`. An unknown name throws; it never falls back to Toss. Callers import only `orders.ts` /
`account.ts` (thin dispatchers) and never an implementation directory.

**Which account a call goes to is decided by the async context**, not by an argument: `getBroker()` returns the
implementation for `activeBroker()` (`lib/broker-context.ts`) — the account set by `runWithBroker(name, fn)`, or the
first configured account outside any context. The crons enter that context once per account (`perBroker`), and the
dashboard's close / approve / sync paths enter it with the account stored on the row (`positions.broker`,
`pending_orders.broker`). `lib/db/queries.ts` reads the same context, so an order and its ledger rows cannot end up
on different accounts.

Every ledger row carries its account (`broker` column), so `order_tracking.toss_order_id` is always resolved by the
broker that issued it. **Removing an account from `BROKER` while it still has open positions or in-flight orders
orphans them** — no cron runs for that account any more, so nothing exits or reconciles them.

## Files

| File | Responsibility |
|------|---------------|
| `types.ts` | `Broker` interface + the normalized vocabulary every implementation returns: `OrderOutcome`, `OrderDetail`, `BrokerOrderSummary`, `TossOrderStatus` (the status vocabulary — Meritz maps onto it), `TossHolding` |
| `broker.ts` | `getBroker()` — the implementation for the account in context (`activeBroker()`) |
| `paper.ts` | Virtual account — see §Paper |
| `orders.ts` / `account.ts` | Dispatchers: the eleven functions callers use, each forwarding to `getBroker()` |
| `oauth-token.ts` | `createTokenManager(cfg)` — OAuth2 `client_credentials` lifecycle shared by both brokers: Redis cache (`{prefix}:oauth:token`) + distributed refresh lock (`{prefix}:oauth:refresh`) |
| `_util.ts` | `delay`, `getTradingRedis`, and order helpers shared by both brokers (`validateOrderInputs`, `limitPriceText` — US tick: 2 decimals from $1, 4 below — `positiveOrNull`, `mapStatus`) |
| `toss/token.ts` | Token manager instance (`toss` prefix, `TOSS_APP_KEY` / `TOSS_SECRET_KEY`) |
| `toss/client.ts` | `tossFetch<T>` — bearer auth, `X-Tossinvest-Account` header, response envelope unwrap (`result`), `TossApiError`, retry policy. `resolveAccountSeq` caches accountSeq from `GET /api/v1/accounts` in Redis (`toss:account:seq`). |
| `toss/refusal.ts` | `unlessRefused` — turns a business 4xx into "refused", rethrows everything whose outcome is unknown |
| `toss/account.ts` | `getHoldings`, `getBuyingPower` (unreadable `cashBuyingPower` → throw, not 0), `getSellableQuantity`, `cancelOrder`, `isUsMarketOpen(etDate)` — always sends `date` (ET `YYYY-MM-DD`; the spec leaves the default undefined and the 15:40 ET decision tick is already the next day in KST) and throws if `today.date` differs. |
| `toss/orders.ts` | `issueOrder` / `getOrder` (primitives) + `executeBuyOrder` / `executeSellOrder` facades (issue + inline-poll → `OrderOutcome`). `listBrokerOrders(symbol, fromKst, toKst)` — OPEN + CLOSED (paged, max 5 × 100; more → throw) for reconcile to find an order whose POST never returned an id; the list carries no `clientOrderId`. `modifyOrder(orderId, limitPrice)` (price only — a US `quantity` is a 400), `getOrderbook(symbol)`, `getExtendedPrice(symbol, session)` (`/api/v1/prices`). |
| `meritz/*` | Meritz implementation — see §Meritz |

Everything from §Authentication through §Error Handling below describes the **Toss** implementation.

## Limit orders, amend, order book

The bot sends market orders only. The 매매 screen (`api/orders.ts`) also uses:

- **Limit orders** — `executeBuyOrder` / `executeSellOrder` with a 4th argument `limitPrice`. Day orders: Toss drops them at the
  regular close, Meritz keeps them through after-hours (20:00 ET of that US trading date, 17:00 on early-close days), `paper` behaves like Meritz. A resting
  order is the normal outcome, so the facade looks once and returns `pending` instead of polling for 4.5 s. No broker here takes a
  stop order — the server watches those (`api/cron/conditions.ts`).
- **What the operator did to our order in the broker's own app** — `OrderDetail.quantity` is what the order still stands for (Meritz reports a partial
  cancel as a separate row; it is subtracted), and `replacedBy` is the order that continues an amended one. Meritz names the original on the new
  row, so it is known; Toss does not say, so it is missing and the caller must not guess. A refused amend is never `replacedBy`. `wasCanceled` tells a
  cancel order from the broker dropping the remainder by itself (Meritz status `3`); missing when the broker cannot tell.
- **`getOrder` throws `OrderNotFoundError` when the broker answered that it has no such order**, and any other error when it could not answer. Only
  the first is evidence that a day order is gone.
- **`OrderDetail.canceledAt` / `BrokerOrderSummary.limitPrice`** — when it was canceled (a cancel during the session means the operator took it
  back in the broker's app; one after the close is the day order ending) and the limit it was sent with (used to find an order whose number was
  never received). Missing when the broker does not say.
- **`modifyOrder(orderId, limitPrice)`** — price only, on every broker. The broker closes the original (`REPLACED`) and
  opens a new order **with a new id** for the remaining quantity; the returned id is the new one (`''` when the amend
  was accepted but the id could not be read — never a guess). Known not to be applied → throw; sent but the outcome is
  unknown (timeout, 5xx, gateway code) → throw `UnknownOutcomeError`, which the caller must not report as a refusal. A
  quantity change is cancel + new order, done in `api/orders.ts`.
- **`getOrderbook(symbol)`** — nearest price first on both sides; `null` when this account has no book. For US stocks Toss
  returns a single level per side, Meritz ten (measured on the live accounts, 2026-12-22, regular session).

## Authentication

OAuth2 `client_credentials` flow via `POST /oauth2/token`:
- **`getExtendedPrice(symbol, session)`** — the price trading right now outside the regular session (`lib/market-session.ts` names the
  session and its window). `null` when nothing traded in it yet or the price belongs to an earlier session; `undefined` when this
  account does not quote that session at all (Meritz pre-market, `paper`), so its silence is never read as "no trades"; a failed call throws. Toss gives one last price with a time, so it counts only if that time is inside the window (no
  volume). Meritz gives no time: day market (`prices/daytime`) and after-hours (`prices/after`) have their own endpoints, a
  cumulative volume of 0 means no trade yet, and there is no pre-market endpoint in the spec.
- `TOSS_APP_KEY` = `client_id`, `TOSS_SECRET_KEY` = `client_secret`.
- Token cached in Redis at `toss:oauth:token` with TTL = `expires_in − 60s` (up to 24 h).
- Refresh protected by distributed lock `toss:oauth:refresh` (15 s TTL) — only one instance issues a new token; waiters reuse the result from cache.
- `forceRefreshToken(staleToken?)`: if `staleToken` is provided and a fresher token already exists in cache (issued by another instance), that token is reused instead of issuing a new one (stampede guard).
- Without Redis (local dev): process-local `devToken` cache prevents repeated issuance; token invalidated by `forceRefreshToken`.

## Account Resolution

`resolveAccountSeq()` in `client.ts`:
- Calls `GET /api/v1/accounts`, selects the first `BROKERAGE`-type account.
- Cached in Redis (`toss:account:seq`, 24 h TTL) and in-process (`memoSeq`).
- `account: true` option in `tossFetch` automatically appends `X-Tossinvest-Account: {accountSeq}`.
- No `TOSS_ACCOUNT_NO` env var — accountSeq is resolved dynamically.

## Async Order Model

Orders are submitted asynchronously:

1. `POST /api/v1/orders` (body: `clientOrderId`, `symbol`, `side`, `orderType`, `quantity`) → `{orderId}`.
2. Facade polls `GET /api/v1/orders/{orderId}` up to 3 × 1.5 s.
3. Returns `OrderOutcome{status: filled | partial | pending | rejected | canceled}`. A `CANCELED` order with `filledQuantity > 0` (partial fill, remainder canceled) maps to `partial`, not `canceled` — callers close `canceled` like a rejection, which would leave the filled shares off the books.
4. `filled`: execute cron books the trade immediately.
5. `pending` / `partial`: orderId preserved; reconcile cron resolves later via `getOrder`, books full fills via `autoRecover`, routes partials to `needs_review`, and cancels timed-out orders.

## clientOrderId

Toss idempotency key: passed as a **body field** (not a header), max 36 chars, `[a-zA-Z0-9\-_]`.
- `executeBuyOrder` / `executeSellOrder`: per-order random `crypto.randomUUID()` by default.
- Approve flow (`approve/[id].ts`): stable key `approve-{pendingOrderId}`.

## Large orders

Toss refuses an order of ₩100M or more unless `confirmHighValueOrder` is set. Every **sell** sets it: a stop must not end there, and the
operator has already pressed twice. Buys do not: the broker's refusal (`confirm-high-value-required`) catches a mistyped quantity.

## Retry Policy

| Condition | Behaviour |
|-----------|-----------|
| GET 5xx | Retry up to 2×, exponential backoff (1 s, 2 s) |
| POST 5xx with `clientOrderId` | Retry up to 2× (idempotent) |
| POST 5xx without `clientOrderId` | No retry |
| 429 | Retry up to 2×, respects `Retry-After` header |
| 409 `request-in-progress` | Retry up to 2×, 1 s delay |
| 409 `idempotency-key-conflict` | Thrown immediately |
| 401 | Force-refresh token (passing stale token) + retry once; does not consume retry budget |
| All requests | 10 s `AbortSignal.timeout` |

## Error Handling

Toss error envelope: `{error: {code, message, data?}}` → `TossApiError(code, message, status, data)`.

In the orders facade, business 4xx errors (e.g. insufficient funds, market closed) are caught and returned as `OrderOutcome{status: 'rejected', rejectReason: err.code}`. Transient errors (408, 429, `idempotency-key-conflict`, `request-in-progress`) are rethrown so `order_tracking` records an `error` status.

## Meritz

Source: the portal's API spec export (2026-12-22). Overseas-stock endpoints only; market and limit orders, integer shares.

**Env**: `MERITZ_APP_KEY`, `MERITZ_SECRET_KEY`, `MERITZ_BASE_URL` (required — the spec lists no REST domain, so
there is no default), `MERITZ_MAC_ADDRESS` (12 hex digits; every request without the `mac_address` header is refused).
The access token is bound to one account — there is no account header.

| File | Responsibility |
|------|---------------|
| `meritz/token.ts` | Token manager instance (`meritz` prefix, `scope=login`), `meritzBaseUrl()` |
| `meritz/client.ts` | `meritzFetch<T>` (returns the envelope `{data, rsp_cd, rsp_msg, tr_cont, tr_cont_key}`), `meritzList<T>` (follows `tr_cont` paging, 30 rows × max 10 pages; truncated → throw), `MeritzApiError` |
| `meritz/account.ts` | `getHoldings` / `getSellableQuantity` (`/accounts/v1/me/overseas/holdings`, 일반 balance rows only), `getBuyingPower` (`/trading/v1/overseas/orders/estimate`, `intg_marg_iqry_yn=N`), `isUsMarketOpen` (`/reference/v1/overseas/market-hours`) |
| `meritz/orders.ts` | `executeBuyOrder` / `executeSellOrder`, `getOrder`, `cancelOrder`, `modifyOrder`, `getOrderbook`, `getExtendedPrice`, `listBrokerOrders`, exchange lookup |

How it differs from Toss — each of these shaped the implementation:

- **Errors are HTTP 500 regardless of kind**; the reason is `rsp_cd` / `rsp_msg` in the body. A 500 **with** `rsp_cd`
  means the server read the request (not retried). A 5xx **without** `rsp_cd` is an infrastructure failure: GET retries
  2× with backoff, a POST is never retried. `5820` ("no data") is not an error, whatever the HTTP status.
- **No idempotency key.** `clientOrderId` is echoed back for `order_tracking` but never sent, so an order POST is
  **never retried** on an ambiguous failure — reconcile finds the order through `listBrokerOrders` instead. The one
  exception is `EGW00200` (per-second rate limit): the gateway did not process the request, so it is retried.
  `approve-{pendingOrderId}` therefore gives no broker-side protection against a double submit on Meritz.
- **`rejected` only when the order is known not to be placed**: a business `rsp_cd` (numeric family), `EGW00200`, a
  readable `warn_cls_code` other than `"0"`, or no exchange found (nothing was sent). Everything ambiguous is **not** a
  rejection — a 5xx without `rsp_cd` or a gateway code (`EGW…` / `IGW…`, possibly raised after the order was forwarded)
  is rethrown (`order_tracking` → `error`), and a 200 whose ack cannot be read becomes an id-less `pending`. Closing an
  accepted order as rejected leaves its fill off the books and lets the next tick send the same order again.
- **Order id = `YYYYMMDD-{oder_no}`.** Order numbers restart every day and the order response carries only the number.
  The facade reads the date (and the fill) from `/orders/today`; failing that it searches `/orders/history` one day
  either side and trusts the result only if exactly one order matches number · symbol · side · quantity. Otherwise it
  returns `pending` with an **empty id** rather than guessing a date — a guessed date can point at another day's order.
- **Status is derived, not reported.** `REJECTED` (`ovrs_stck_oder_stat_cls_code` 1·2) → `FILLED` (filled ≥ ordered) →
  `REPLACED` (an accepted amend row whose `orgl_oder_no` points at the order — same date, or the previous date when that
  date has no such order: an amend sent after KST midnight may carry the next day's `oder_date`) → `CANCELED` (today: `cncl_cnfr_qty > 0`; history: an accepted cancel row whose `orgl_oder_no` points at the order; or
  stat 3) → `PARTIAL_FILLED` → `PENDING`. A row whose quantities cannot be read is dropped, so the lookup fails
  ("not found") instead of reporting a fill of 0. `getOrder` looks in `/orders/today` first, then `/orders/history`.
- **Average fill price = `cntg_camt ÷ filled quantity`** (the spec does not say whether `cntg_crnc_prc` is an average
  across fills); unreadable → `null`, never 0.
- **Orders need the exchange vendor code** (`0537` NASDAQ / `0321` NYSE / `0066` AMEX) and no endpoint maps a symbol to
  it. A **sell** takes it from the holdings row — an exit must not depend on the quote API. Otherwise `resolveExchange`
  probes `/market/v1/overseas/prices` per exchange (a wrong exchange answers with an empty `iscd`). Cached in-process
  and in Redis (`meritz:exch:{SYMBOL}`, 30 d).
- **Holdings**: 일반 balance rows only (fractional and loan rows cannot be sold with integer market orders). A row
  whose balance class or symbol cannot be read makes the whole call throw — filtered silently, that symbol would read
  as "nothing to sell" and its exit would be skipped.
- **`isUsMarketOpen` answers "now", not a date** — the endpoint takes no date. Closed = code `012`, or both session
  times `0000` (the two signals the spec documents). Code `004` is open whatever the times, and an unknown code with
  session times is open: reading it as a holiday would skip that tick's stop-losses.
- **Dead token**: HTTP 401 → refresh + retry (any method). The spec documents no REST token error and returns 500 for
  everything, so a gateway code (`EGW…`) on a **GET** also triggers one refresh, at most every 10 minutes. A POST is
  never re-sent on a gateway code; the reads that precede orders on every tick repair the token.
- **`cancelOrder`** needs the order date, number, order class (`05` market / `01` limit, read from the row's
  `aspr_type_code`) and the remaining quantity, so it looks the order up first.
- **Amended orders are rows of their own** (`oder_rctf_cncl_cls_code` = `1`) with their own number and fills. Whether an
  order was replaced is read only from an amend row pointing at it: the spec does not say which row carries
  `rctf_cnfr_qty`, and reading it off the live amended row would close an order that is still working.
  `modifyOrder` always sends the **whole remaining quantity** — the spec does not say whether `odqt` is the quantity to
  move or the new order's quantity, and the full remainder means the same thing either way. `listBrokerOrders` marks
  them `amended`: the bot never amends, so they cannot be the bot's orders, but shares sold in the broker's own app can be.
- `listBrokerOrders` reads `/orders/history` **and** `/orders/today` and merges them by number: the spec does not say whether the history
  holds today's orders. Orders placed in the broker's own app are in the list (seen on real accounts at both brokers, 2026-12-23).

Unverified against a live account (the spec is silent) — check on the first real order:
the timezone of `oder_exec_ymdh` (read as KST; reconcile's adoption window depends on it), whether `oder_date` is the
KST date (`listBrokerOrders` starts one day early, `findOrder` reads one day past the order's date), how an expired token is actually reported, whether order status
`4` (미접수) is terminal (read as `PENDING`), and whether a cancel row's `oder_date` is the original order's date.

## Paper (virtual account)

`BROKER=paper` (or next to a real account: `BROKER=toss,paper`). It implements the whole `Broker` contract with
fake money, so `auto` / `semi_auto` run their **real order path** against it — `order_tracking`, reconcile, the
holdings comparison and manual close all work, which `dry_run` (that never calls this layer) cannot exercise.

- Market orders fill **at once, in full, at the FMP live price** (`lib/data/live-price.ts`). No price → `rejected`
  (`no-price`); a fill price is never invented. Not enough cash / shares → `rejected`.
- Limit orders rest until the regular session trades through the price, then fill in full at the limit (at the live
  price when marketable on arrival). A resting order holds its cash or shares. There is no matching engine: every read
  of the book settles open orders against the live price first (`settle`). A resting order is `CANCELED` at the end of its trading day (20:00 ET).
- The book (cash, holdings, the last 500 orders) is one Redis key, `paper:account`; without Redis it lives in
  process memory and resets on restart. Starting cash: `PAPER_CASH_USD` (default 10,000).
- `splitPaperHolding` applies a stock split the way a broker does: shares and average price are rescaled, the fraction is paid in cash, resting
  orders at the old price are canceled. Called once per split by `api/_lib/stock-splits.ts`.
- A repeated `clientOrderId` returns the first fill (the approve path's `approve-{id}`).
- `cancelOrder` / `modifyOrder` throw unless the order is still resting; `getOrderbook` is `null`; `isUsMarketOpen` is always true — unscheduled closures are unknown to it.
- Orders and reads are serialized **in-process** (`serialized`) — the cron, an approval and a manual order can hit the one
  book at the same moment, and an unserialized read-modify-write loses a fill. Several server processes would need
  a Redis lock instead.

## Rules

- The bot calls it only when `trading_mode === 'auto'`; `semi_auto` only after user approval; `dry_run` never.
- Manual orders (`api/orders.ts`, the 매매 screen) call it in **every** mode — they are the operator's own orders,
  not the bot's, and are booked in `manual_orders` only.
- The selected broker's credentials must be set (`TOSS_*` or `MERITZ_*`); token issuance throws if missing.
- Order input: symbol must be a non-empty string; quantity must be a positive integer.

## Testing

Toss: mocked `fetch` / mocked client in `toss/__tests__/`. Meritz: an in-memory fake of the Meritz API on MSW
(`meritz/__tests__/mock-server.ts`) — the tests run the real client, token manager and order flow against it.
Dispatch: `__tests__/broker.test.ts`. Paper: `__tests__/paper.test.ts`. Both accounts end to end against a real
Postgres: `api/cron/__tests__/dual-broker.integration.test.ts`.
