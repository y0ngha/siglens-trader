# lib/data/ — Infrastructure (Market Data Adapters)

Fetches market data from external providers. Adapted from siglens app's infrastructure layer.

## Files

| File | Responsibility |
|------|---------------|
| `fmp-http.ts` | Generic FMP HTTP client (`fmpGet()`). Uses `readFmpConfig()` from siglens-core for API key. |
| `fmp-types.ts` | Raw FMP response interfaces (all `Raw*` types) |
| `fmp-fundamental.ts` | `FmpFundamentalClient` — implements siglens-core's `FundamentalDataProvider` port |
| `fmp-news.ts` | `FmpNewsClient` — news articles (a symbol, or the whole market as `MARKET_SYMBOL`) + earnings reports. Handles ET timezone normalization, drops law-firm ads. An article's id is its URL hash; market articles get their own ids, because the AI card stored under the id says what the story means *for that symbol*. `fetchNewsBetween` pages (250 a page; a page can come back a row or two short with more behind it). |
| `fmp-splits.ts` | `fetchStockSplits(symbol)` — the listed splits of a symbol. Throws when it cannot be read ("no split" and "unknown" are different). The list is unreliable: dates can be a day off, one split can be listed on two days, some listed splits never happen. Never change the ledger on it alone. A list that was read is reused for 10 minutes; a failure is not remembered. On the split day the quote's `price` can already be on the new scale while its time is still yesterday's and `previousClose` is still on the old one (seen 2026-12-22) |
| `law-firm-ads.ts` | `isLawFirmSolicitation` — class-action solicitation press releases, dozens a day in the FMP feed. Ported from siglens. |
| `live-price.ts` | FMP quotes. The bot asks here first; the screen and the reservations ask the brokers and come here only when none answered (`api/_lib/regular-quote.ts`): past its per-minute limit FMP refuses everything until a few seconds into the next minute. `fetchLivePriceDetail` — the regular-session quote (price, previous close, open/high/low, volume, name, time). `fetchAftermarketTrade` — the last pre-market or after-hours trade, only if it happened inside the given session window |
| `fmp-market-data-provider.ts` | Bars for siglens-core. `new FmpMarketProvider(true)` asks for extended hours: intraday bars then run 04:00 to 20:00 ET and 1Hour/4Hour bars align to the clock, so never mix them with the regular response |
| `yahoo-normalize.ts` | Pure normalization functions for Yahoo Finance options data |
| `yahoo-options.ts` | `fetchOptionsSnapshot()` — fetches + normalizes options chain via yahoo-finance2 |

## Data Sources

| Provider | Data | Env Var |
|----------|------|---------|
| FMP | Prices, bars, news, fundamentals, earnings | `FMP_API_KEY` |
| Yahoo Finance | Options chains (OI, IV, strikes) | None (public API via yahoo-finance2) |

## Rules

- These adapters are copied from siglens app — do NOT refactor the shared logic back into siglens-core (it's infrastructure, not domain).
- `fmpGet()` always appends `apikey` automatically.
- FMP dates are Eastern time (no timezone in response) — `normalizeFmpPublishedDate()` handles conversion.
- Yahoo options API may be deprecated (`yahoo-finance2` types show deprecation warning) — works at runtime.

## Testing

Tested with mocked `fmpGet` and `yahoo-finance2`. Pure normalizers tested with real inputs.
