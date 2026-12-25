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
| `orders.ts` / `account.ts` | Dispatchers: the functions callers use, each forwarding to `getBroker()` |
| `oauth-token.ts` | `createTokenManager(cfg)` — OAuth2 `client_credentials` lifecycle shared by both brokers: Redis cache (`{prefix}:oauth:token`) + distributed refresh lock (`{prefix}:oauth:refresh`) |
| `_util.ts` | `delay`, `getTradingRedis`, and order helpers shared by both brokers (`validateOrderInputs`, `limitPriceText` — US tick: 2 decimals from $1, 4 below — `positiveOrNull`, `mapStatus`) |
| `toss/token.ts` | Token manager instance (`toss` prefix, `TOSS_APP_KEY` / `TOSS_SECRET_KEY`) |
| `toss/client.ts` | `tossFetch<T>` — bearer auth, `X-Tossinvest-Account` header, response envelope unwrap (`result`), `TossApiError`, retry policy. `resolveAccountSeq` caches accountSeq from `GET /api/v1/accounts` in Redis (`toss:account:seq`). |
| `toss/refusal.ts` | `unlessRefused` — turns a business 4xx into "refused", rethrows everything whose outcome is unknown |
| `toss/account.ts` | `getHoldings`, `getBuyingPower` (unreadable `cashBuyingPower` → throw, not 0), `getSellableQuantity`, `cancelOrder`, `isUsMarketOpen(etDate)` — always sends `date` (ET `YYYY-MM-DD`; the spec leaves the default undefined and the 15:40 ET decision tick is already the next day in KST) and throws if `today.date` differs. |
| `toss/orders.ts` | `issueOrder` / `getOrder` (primitives) + `executeBuyOrder` / `executeSellOrder` facades (issue + inline-poll → `OrderOutcome`). `listBrokerOrders(symbol, fromKst, toKst)` — OPEN + CLOSED (paged, max 5 × 100; more → throw) for reconcile to find an order whose POST never returned an id; the list carries no `clientOrderId`. `modifyOrder(orderId, limitPrice)` (price only — a US `quantity` is a 400), `getOrderbook(symbol)`, `getExtendedPrice(symbol, session)` (`/api/v1/prices`), `getRegularQuote(symbol)` (`/api/v1/candles` + `/api/v1/prices`), `getStockName(symbol)`. |
| `regular-quote.ts` | `regularQuoteOf(bars, trade, now)` — one regular-session quote out of daily bars and the last trade, shared by both brokers |
| `meritz/*` | Meritz implementation — see §Meritz |

Everything from §Authentication through §Error Handling below describes the **Toss** implementation.

## Limit orders, amend, order book

The bot sends market orders only. The 매매 screen (`api/orders.ts`) also uses:

- **Limit orders** — `executeBuyOrder` / `executeSellOrder` with a 4th argument `limitPrice`. Day orders. Both brokers keep one placed in any session, the day market included,
  to the end of that US trading day (seen on two years of orders placed in their own apps, 2026-12-25): Toss cancels it at 19:50 ET, taking about a minute, Meritz lets it lapse at 20:00 without saying so (17:00 at both on early-close days). Toss's spec says an API day order ends
  at the regular close, so the callers handle that too. `paper` behaves like Meritz. A resting
  order is the normal outcome, so the facade looks once and returns `pending` instead of polling for 4.5 s. No broker here takes a
  stop order — the server watches those (`api/cron/conditions.ts`).
- **What the operator did to our order in the broker's own app** — `OrderDetail.quantity` is what the order still stands for (Meritz reports a partial
  cancel as a separate row; it is subtracted), and `replacedBy` is the order that continues an amended one. Meritz names the original on the new
  row, so it is known; Toss does not say, so it is missing and the caller must not guess. A refused amend is never `replacedBy`. `wasCanceled` tells a
  cancel order from the broker dropping the remainder by itself; missing when the broker cannot tell (Toss). Meritz never writes a cancel row for an order it drops, so a cancel row is always somebody's cancel.
- **`getOrder` throws `OrderNotFoundError` when the broker answered that it has no such order**, and any other error when it could not answer. Only
  the first is evidence that a day order is gone.
- **`OrderDetail.canceledAt` / `BrokerOrderSummary.limitPrice`** — when it was canceled (at Toss only the time tells the operator's cancel from
  the day order ending — `isCleanup` in `lib/db/manual-orders.ts`) and the limit it was sent with (used to find an order whose number was
  never received). Missing when the broker does not say.
- **`modifyOrder(orderId, limitPrice, side)`** — price only, on every broker. The broker closes the original (`REPLACED`) and
  opens a new order **with a new id** for the remaining quantity; the returned id is the new one (`''` when the amend
  was accepted but the id could not be read — never a guess). Known not to be applied → throw; sent but the outcome is
  unknown (timeout, 5xx, gateway code) → throw `UnknownOutcomeError`, which the caller must not report as a refusal. A
  quantity change is cancel + new order, done in `api/orders.ts`.
- **`getOrderbook(symbol)`** — nearest price first on both sides; `null` when this account has no book. For US stocks Toss
  returns a single level per side, Meritz ten (measured on the live accounts, 2026-12-22, regular session).
- **`getExtendedPrice(symbol, session)`** — the price trading in that session (`lib/market-session.ts` names the session and its window), with the time of the trade. `null` when nothing traded in it yet, or when this account has no quotes (`paper`); a failed call throws.
  Toss gives one last price with a time, extended hours included, so it counts only if that time is inside the window (no volume). Symbols asked for at the same moment go out as one request (`lastPrice`): the limit is 15 a second and the reservation cron asks for every symbol at once. Meritz's price endpoints carry no time and hand back the previous session's price when nothing traded, so the time comes from
  `trades/minutes` (the label is the **end** of the minute and only finished minutes are listed: during the first minute of a session the answer is `null`). Pre-market has no price endpoint of its own; the minute's price is used. The after-hours volume counts the whole day
  from the regular session, so it is not passed on.
- **`getRegularQuote(symbol)`** — the regular session's price, previous close, open, high, low, volume and time. During the session it is the last trade plus today's bar (`readRegularQuote`: bars that are late or fail leave a price-only quote, because a stop needs nothing else); otherwise the last session's bar, stamped with that session's close. `null` when the bar of that session is
  missing (a day-old close is never passed off as the last one) or the broker does not list the symbol. Both brokers' daily bars hold the regular session only and are adjusted for splits but not dividends, the same values as FMP (compared on 2026-12-25). Meritz refuses
  `candles/days` without `mod_stpr_cls_code`.
- **`getStockName(symbol)`** — Korean name. Toss answers an ETF with its ticker; then the English name.
- **`listOpenOrders()` / `listReservedOrders()`** — everything resting at the broker for US stocks, including orders placed in the broker's own app; the caller subtracts its own (`api/_lib/open-orders.ts`). Toss answers `status=OPEN` in one page (KRW orders
  are dropped); its app-side reservations are not in the API, so the second list is empty there.

## Authentication

OAuth2 `client_credentials` flow via `POST /oauth2/token`:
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

Toss refuses an order or an amend of ₩100M or more unless `confirmHighValueOrder` is set. Every **sell** sets it (`modifyOrder` takes the side for this): a stop must not end there, and the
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

In the orders facade, business 4xx errors (e.g. insufficient funds, market closed) are caught and returned as `OrderOutcome{status: 'rejected', rejectReason: err.code}`. A 429 that survives the retries is `rejected` with `rate-limited`: the request was never processed, and calling it unknown would
make a stop wait minutes for the order list — **unless an earlier try may have been processed** (a 5xx or `request-in-progress` before it, `TossApiError.mayHaveRun`): then the outcome is unknown and closing it as rejected would send the order twice. Ambiguous errors (408, `idempotency-key-conflict`, `request-in-progress`) are rethrown so `order_tracking` records an `error` status.

`already-canceled` / `already-modified` on the **first** try of a cancel or amend is a refusal — somebody else did it (the Toss app). When an earlier try may have been processed (`mayHaveRun`) it may be our own request, so the outcome is unknown; a 429 after such a try is unknown too.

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
| `meritz/orders.ts` | `executeBuyOrder` / `executeSellOrder`, `getOrder`, `cancelOrder`, `modifyOrder`, `getOrderbook`, `getExtendedPrice`, `getRegularQuote`, `getStockName`, `listBrokerOrders`, exchange lookup |

How it differs from Toss — each of these shaped the implementation:

- **Errors are HTTP 500 regardless of kind**; the reason is `rsp_cd` / `rsp_msg` in the body. A 500 **with** `rsp_cd`
  means the server read the request (not retried). A 5xx **without** `rsp_cd` is an infrastructure failure: GET retries
  2× with backoff, a POST is never retried. `5820` ("no data") is not an error, whatever the HTTP status.
- **No idempotency key.** `clientOrderId` is echoed back for `order_tracking` but never sent, so an order POST is
  **never retried** on an ambiguous failure — reconcile finds the order through `listBrokerOrders` instead. The one
  exception is `EGW00200` (per-second rate limit): the gateway did not process the request, so it is retried.
  `approve-{pendingOrderId}` therefore gives no broker-side protection against a double submit on Meritz.
- **`rejected` only when the order is known not to be placed**: a business `rsp_cd` (numeric family), `EGW00200`, a
  readable `warn_cls_code` other than `"0"`, or no exchange found (nothing was sent; when the lookup itself failed the reason starts with `not-sent`, which a reservation retries). Everything ambiguous is **not** a
  rejection — a 5xx without `rsp_cd` or a gateway code (`EGW…` / `IGW…`, possibly raised after the order was forwarded)
  is rethrown (`order_tracking` → `error`), and a 200 whose ack cannot be read becomes an id-less `pending`. Closing an
  accepted order as rejected leaves its fill off the books and lets the next tick send the same order again.
- **Order id = `YYYYMMDD-{oder_no}`.** Order numbers restart every day and the order response carries only the number.
  The facade reads the date (and the fill) from `/orders/today`; failing that it searches `/orders/history` one day
  either side and trusts the result only if exactly one order matches number · symbol · side · quantity. Otherwise it
  returns `pending` with an **empty id** rather than guessing a date — a guessed date can point at another day's order.
- **Status is derived, not reported.** `REJECTED` (`ovrs_stck_oder_stat_cls_code` 1·2) → `FILLED` (filled ≥ what the order still stands for: ordered minus a partial cancel) →
  `REPLACED` (an accepted amend row whose `orgl_oder_no` points at the order — same date, or the previous date when that
  date has no such order: an amend sent after KST midnight may carry the next day's `oder_date`) → `CANCELED` (an accepted cancel row whose `orgl_oder_no` points at the order,
  stat 3, or `DFD` — see the next two points) → `PARTIAL_FILLED` → `PENDING`. A row whose quantities cannot be read is dropped, so the lookup fails
  ("not found") instead of reporting a fill of 0. `getOrder` looks in `/orders/today` first, then `/orders/history`.
- **A cancel is confirmed on the cancel row, not on the order it cancels** (measured on the live account, 2026-12-24). In `/orders/today` the cancel is a row of its own (`oder_rctf_cncl_cls_code` = `2`) and `cncl_cnfr_qty` is filled **there**; the
  original row keeps `cncl_cnfr_qty` = 0 forever and only its `ncnt_qty` (unfilled) drops to 0. Reading the original row alone made every canceled order look open: the app would re-cancel it, refuse to edit the reservation and hold back direct sells. A cancel row
  with `cncl_cnfr_qty` 0 is only accepted, not confirmed — it does not count until the exchange confirms it, unless the order has nothing left resting (`ncnt_qty` 0). `/orders/history` has no confirmed quantity, so the cancel row's own quantity counts.
- **`DFD` in the refusal column (`ovrs_stck_rfus_reas`) means the order is over**, although its status is `0` and nothing points at it: Done For Day. Seen on two unfilled day-market orders of 2026-01-20; no order with it was ever filled later. Read as `CANCELED` with `wasCanceled: false`, so the reservation
  is placed again in the next session. Read as open, it would rest nowhere until the end of the day. Day-market orders of December 2026 had no `DFD` and lived into the regular session.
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
- **Limit orders placed in the day market (20:00–04:00 ET) carry condition code `8`.** The code is not in the spec: every day-market order placed in the Meritz app over three months had it (amendments too), and every order of the other sessions had `0`. Not
  yet confirmed for orders placed through the API. Such an order stays alive through pre-market into the regular session (two live orders, 2026-12-16 and 12-17: accepted at noon KST, one filled at 23:33, the other canceled by hand at 23:58).
- **`cancelOrder`** needs the order date, number, order class (read from the row's `aspr_type_code`, so an LOO / LOC / MOO / MOC / VWAP / TWAP order placed in the Meritz app is canceled with its own class)
  and the remaining quantity, so it looks the order up first. An ack that cannot be read is not a refusal: treating it as one makes the cancel look like the operator's own.
- **Amended orders are rows of their own** (`oder_rctf_cncl_cls_code` = `1`) with their own number and fills. Whether an
  order was replaced is read only from an amend row pointing at it: the spec does not say which row carries
  `rctf_cnfr_qty`, and reading it off the live amended row would close an order that is still working.
  `modifyOrder` always sends the **whole remaining quantity** — the spec does not say whether `odqt` is the quantity to
  move or the new order's quantity, and the full remainder means the same thing either way. `listBrokerOrders` marks
  them `amended`: the bot never amends, so they cannot be the bot's orders, but shares sold in the broker's own app can be.
- `listBrokerOrders` reads `/orders/history` **and** `/orders/today` and merges them by number. The history does hold today's orders, resting ones included, and only it carries the fill time (seen on the live account, 2026-12-24); the merge covers a row that reaches one
  list before the other. Orders placed in the broker's own app are in both (seen on real accounts at both brokers, 2026-12-23).
- **`listOpenOrders`** — every resting US order, whoever placed it: `/orders/today` rows that are `PENDING` / `PARTIAL_FILLED` with something still resting and whose trading day has not ended. **`listReservedOrders`** — the "해외 예약" orders the operator
  left in the Meritz app (`GET /trading/v1/overseas/reserved-orders`, only those still waiting); they become ordinary rows in `/orders/today` when Meritz sends them. The app never places or cancels one: the spec does not say that the number in the list is the
  number the cancel takes. The Meritz app's automatic orders ("해외 자동") are not in the API.

Unverified against a live account (the spec is silent) — check on the first real order:
whether an API order placed in the day market or in pre-market is accepted, what `/orders/today` reports for an order whose cancel is accepted but not confirmed, how an expired token is actually reported, and whether order status
`4` (미접수) is terminal (read as `PENDING`). Settled on 2026-12-24 against three months of real orders: times are KST, `oder_date` is the US trading date, and a cancel or amend row carries the date of the order it points at.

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
- Looking at one order (or one symbol) asks for that symbol's quote only; with many reservations a quote for every resting symbol on every call would grow with the square of their number.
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

Toss: mocked `fetch` / mocked client in `toss/__tests__/`. Each broker also has an in-memory fake of its API on MSW
(`meritz/__tests__/mock-server.ts`, `toss/__tests__/mock-server.ts` — the latter follows `docs/toss-openapi-spec.json`): the tests run the
real client, token manager and order flow against it. `api/__tests__/amend.integration.test.ts` runs one table of amendments against both and
compares the requests in order (price → one amend; quantity → cancel, confirmed, new order at the same price).
Dispatch: `__tests__/broker.test.ts`. Paper: `__tests__/paper.test.ts`. Both accounts end to end against a real
Postgres: `api/cron/__tests__/dual-broker.integration.test.ts`.
