# lib/strategy/ — Domain Layer

Pure business logic for trading decisions. **No I/O**, no external packages (only `lib/validation.ts`).

The trading rule is the daily RSI(2) mean-reversion in `mean-reversion.ts` —
[`docs/specs/2026-09-24-daily-mean-reversion-design.md`](../../docs/specs/2026-09-24-daily-mean-reversion-design.md).

## Files

| File | Responsibility |
|------|---------------|
| `mean-reversion.ts` | **The rule.** Indicators (SMA, Wilder RSI, Wilder ATR — same formulas as the backtest), `readSymbol` / `readRegime` (≥ 200 bars, last bar = today at the live price; `RegimeReading` also carries `sma50` of the same SPY series), `softRegimeCap` / `needsRegime` (optional soft regime cap: SPY close ≤ SMA50 → room = max(0, cap − open positions); disabled → `room: null`; SPY unknown (`regime === null`, no reusable reading) → cap **assumed active** (`assumed: true`) with room = cap − open, not a blanket block — the caller keeps fail-closed only when the hard SMA200 filter is on; optional `lockedActive` (the ET day's first real reading from an earlier run) overrides the live reading (`locked: true`); invalid cap → default 4; `SOFT_REGIME_MA_PERIOD` 50 is a constant, not config), `isEntrySignal`, `rankSignals` (RSI(2) ascending), `stopPriceFor` / `isStopHit` (disaster stop), `holdDays` (distinct dates after entry), `evaluateRuleExit` (MA5 reclaim / time stop, never on the entry day). A parity test replays real FMP bars and must signal on exactly the backtest's dates — change a formula and the backtest has to be re-run and the fixture regenerated. |
| `allocation.ts` | Capital split between the three sleeves. `allocationShares` (config % + which index groups place orders → shares of equity that sum to 1; a group that is not live gives its share back to stocks; broken values or a sum over 100 → defaults 50 / 15), `indexSleeve` (group budget = equity × share, slots = largest k ≤ 4 whose slot buys ≥ 1 share of 75% of the group — integer shares, so a small account drops slots), `largestIndexSlotShare` (nominal index slot, share ÷ 4, for the daily loss limit), `cashBracket(cash, live)` (run-start cash < `CASH_BRACKET_LEV_USD` $1,500 → `'3x'`, < `CASH_BRACKET_ETF_USD` $3,000 → `'1x'`, else null; null when that group is not live or cash is unknown — execute then sizes that one group from the cash alone), `budgetCash(cash, budget, committed)` (the cash the bot sees under an account budget: min(cash, usd + realized − committed), never below 0; no budget → cash as is; usd 0 or a broken number → 0; unknown cash or unknown committed → null). |
| `index-dip.ts` | **Second track.** Orders are placed by `execute.ts` from the same decision (`idx_buy` on a flat symbol = entry signal; the exit is `holdDays ≥ INDEX_DIP_HOLD_DAYS`); the virtual ledger below runs alongside. `indexGroupOf(symbol)` tells which group owns a symbol. `INDEX_DIP_LOSS_BREAKER_EXEMPT` (`['1x']`) lists the groups whose entries the daily loss breaker does not block. `decideIndexDip`: 8 index ETFs (SPY QQQ IWM SMH + UPRO TQQQ TNA SOXL), each on its own bars: price > SMA200, close in the bottom 20% of the day's range, RSI(2) < 30 → virtual buy; virtual sell on the 5th trading day. A today-bar with no range (`fetchDailyBars` fallback: high = low = price) is `idx_data_error`, not a signal. `foldIndexDip` rebuilds the virtual book from `cron_decisions` rows; `indexDipStats` gives count / win rate / average net return. Strong over 2016-12–2026-12, flat over 2004–2016 — read [the spec](../../docs/specs/2026-12-18-swing-backtest.md) before wiring it to orders. Parity-tested against the backtest on real QQQ/TQQQ bars. |
| `daily-loss.ts` | Today's unrealized change for the daily loss breaker: reference = entry price if opened today, else previous close (entry price when missing — substitute, never exclude). A quote > 25% from its reference is flagged `divergent`; a loss still counts, a gain is dropped. |
| `trade-plan.ts` | Budget → share count. `planEntry` = min(slot budget, per-symbol cap, total-exposure cap, cash), sanitizing every input with `safeNumber` so a NaN budget cannot disable a cap; `planExit` turns a fraction into shares (`hard: true` = full). |
| `sizing.ts` | Equity-scaled sizing ([spec](../../docs/specs/2026-10-05-equity-scaled-sizing-design.md)) — no DB config. `accountEquity` (cash + holdings at live price, avg-price fallback; unknown cash → null — execute passes nothing and treats equity as unknown when a held quote is missing), `slotsFromPrices` (largest K ≤ `MAX_SLOTS` 8 whose slot buys ≥ 1 share of `TARGET_COVERAGE` 75% of the watchlist; a sample under half the watchlist → `carriedSlots`), `deriveSizing(equity, reading, share = 1, otherSlotShare = 0)` (slot = equity × share ÷ K, per-symbol cap = slot ∧ $25k, total = equity × share ∧ $110k, daily loss = the account's largest slot — stock slot ∨ equity × `otherSlotShare` — ∧ $25k, × 16%; `equity` in the result stays the whole account). No `lib/validation` import. |
| `stock-split.ts` | 주식 분할 — 하룻밤에 벌어진 가격이 분할 때문인지(`splitBehind`), 가격과 주식 수에 곱하는 값(`priceFactor` · `shareFactor` — 분사는 가격만 내린다). |
| `execute-interval.ts` | execute cron interval gate. `EXECUTE_INTERVALS` = **5 / 10** — the decision window (last 20 minutes before the close) must contain at least two ticks so one missed tick doesn't lose the day. |
| `pnl.ts` | `realizedPnlForSell`. |
| `safe-extract.ts` | Defensive extraction helpers for untyped AI analysis JSON — used by the AI review prompt (`lib/analysis/entry-review.ts`). Returns safe defaults instead of throwing. |

### `safe-extract.ts` — fixtures must come from core's real shapes

Two extraction bugs (`keyLevels` as `{ price, reason }[]`, `priceTargets` as `{ bullish: { targets: [...] } }`)
stayed green for a release because test fixtures used shapes core never emits, and each silently disabled an exit
rule in the old strategy. The rule engine no longer reads AI levels, but the review prompt does — so fixtures in
tests are still typed against the core interfaces (`satisfies AnalysisResponse` etc.).

## Rules

- **100% test coverage required** for `mean-reversion.ts`, `daily-loss.ts`, `index-dip.ts`, `allocation.ts`, `sizing.ts` and `stock-split.ts` (they are in the coverage include list).
- **No imports from `lib/data/`, `lib/trading/`, `lib/db/`, or any external package.** Exception: `lib/validation.ts` (pure utility, no I/O).
- Pure functions only — given inputs, return deterministic outputs.
- Tunable thresholds are parameters (`MeanReversionParams`, read from config by `api/_lib/mr-config.ts`); the SMA periods (200/5, and 50 for the soft regime cap) are constants on purpose — they are the rule's identity.
