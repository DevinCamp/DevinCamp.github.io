# CLAUDE.md

This repo is Devin's GitHub Pages site. Most active work is the **High Table** trading app (formerly Live Walls Chart; still served at `/walls/`) and its
Cloudflare relay. The rest of the site (`index.html`, `portfolio.html`, `studies.html`, `projects/`) is an
older personal site; leave it alone unless asked.

## What's here

| Path | What it is | How it ships |
|---|---|---|
| `walls/` | The app: one self-contained `index.html` (HTML/CSS/JS, canvas chart), `sw.js` (service worker: app-shell cache + push handler), `manifest.webmanifest`, icons | GitHub Pages → https://devincamp.github.io/walls/ (installed on iPhone/Mac as a Home Screen / Dock web app) |
| `kalshi-relay/` | Cloudflare Worker + Durable Object (`src/index.js`, `wrangler.toml`) | Cloudflare Workers Builds auto-deploys on every push to `master` → https://kalshi-relay.refernocarnage13.workers.dev |
| `walls-desktop/` | Electron wrapper for the Windows app (`main.js`, `package.json`, `build.sh`) | `./build.sh` → `out/HighTable-Windows.zip`, sent to the user by hand |
| `tools/walls-test/` | Headless mock test of the app (fake Coinbase data, no network) | dev only |
| `kalshi-relay/test/` | Offline tests for Kalshi request signing and Web Push encryption | dev only |

## The app (`walls/index.html`)

- Live candles (10s, 1m, 5m, 15m, 1h) with order-book **buy/sell walls**: dashed wall lines, an order-book depth panel, and a heatmap of resting orders over time. Coins: BTC, ETH, SOL, XRP, DOGE.
- **Price source switch: Coinbase | Kalshi.**
  - Coinbase: Advanced Trade public WebSocket (`level2`, `market_trades`) plus Exchange REST candles. 10s candles are built from recent `/trades` pages, then kept live.
  - Kalshi: Kalshi's crypto markets settle on CF Benchmarks RTIs (BRTI for BTC). Without the relay, the app *estimates* the index from 7 constituent exchanges' public books (Coinbase, Kraken, Bitstamp, Gemini, Crypto.com, Bullish, LMAX), following the published RTI methodology (`computeRTI`). This was checked against the official BRTI at about ±$1–2. With the relay, it shows the **official** values (green OFFICIAL badge).
  - Kalshi mode shows the 15-min target (average of the 60 s before the window opened), the last-60 s average, countdowns, a gold target line, and the **past 15-min results** panel.
- **Up/down alerts**: buyers vs sellers within ±0.25% of mid on the Coinbase book, EMA-smoothed, with thresholds by sensitivity (low 70/30, med 64/36, high 58/42). Fires once, re-arms when the reading crosses back toward 50%, 5-min cooldown. Draws ▲/▼ markers, notifies in-app, and sends closed-app push via the relay. The relay uses the **same rules**; keep the two in sync.
- Settings persist in `localStorage` (`walls.prefs`, `walls.relay`, `walls.sigprefs`, `walls.push`, `walls.sig.<product>`).
- Debug handle: `window.__walls` = `{ S, IX, EX, SIG, RES }`.
- **When you change `walls/index.html`, bump `CACHE` in `walls/sw.js`** (`walls-vN`) so installed apps pick up the update. The in-app ⟳ button also forces it.

## The relay (`kalshi-relay/src/index.js`)

One Durable Object ("main"):
- Holds a signed WebSocket to Kalshi (`cfbenchmarks_value`, index ids in `INDICES`) and re-broadcasts official values to apps on `/ws`. Apps send `{auth: RELAY_CODE, ids:[...]}` first. The relay keeps 2 h of per-second history and sends 20 min on connect.
- Alarm every 15 s: keeps the Kalshi feed alive, reads the Coinbase public product book for `PRED_COINS` plus subscribed coins, runs the alert rules, and sends Web Push (VAPID key generated and stored in DO storage; aes128gcm encryption implemented with WebCrypto). It also records the app's "read" one minute before each 15-min close.
- Routes: `/status` (public, no secrets), `/vapid`, and with `Authorization: Bearer <RELAY_CODE>`: `/subscribe`, `/unsubscribe`, `/test-push`, `/signals`, `/results` (Kalshi settled KXBTC15M-style markets merged with recorded reads), `/paper` (paper-trading report), `/live` (live-trading report), and POST `/live/stop`, `/live/resume`.
- Secrets live only in Cloudflare (Settings → Variables and Secrets): `KALSHI_KEY_ID`, `KALSHI_PRIVATE_KEY`, `RELAY_CODE`. **Never commit keys or put them in the app.** The repo is public.
- **Settle model + checkpoints**: `settleModel` (identical copies in the relay and the app; `test/settle.test.mjs` checks) gives the odds the final-60 s average ends above the target. The relay records it at 5/3/2/1 min before each close with Kalshi's price (`cp:<coin>`).
- **Paper trading** (BTC, no money): `paper3:BTC-USD` uses Kalshi's live order book (`/markets/<ticker>/orderbook`), fills at ask + 1¢ limited to displayed size, skips stale quotes and checks whose round has a hole (>10 s) in the index history (`histGap`). The last hour of each index is saved to DO storage once a minute (`ixh:<id>`, `saveHist`/`loadHist`), so a restart only loses the seconds in between. A one-sided book (decided round) is a SKIP counted as `oneSided`, not a failure. `paper2` (market-list prices) is retired but kept for comparison.
- **Kalshi API**: orders use the V2 endpoint `POST /portfolio/events/orders` (single YES book: `side` bid = buy YES, ask = buy NO at 1 − price; `price`/`count` are strings; prices must sit on the market's `price_ranges` grid). The old `/portfolio/orders` returns 410. Fills use `outcome_side`, `count_fp`, `*_price_dollars`, `fee_cost`. Docs: https://docs.kalshi.com/llms.txt. The market list's bid/ask lags the order book; use the book. `/status` shows `version` (bump `RELAY_VERSION` on relay changes).
- **Exchange shards**: Kalshi splits each account's money across exchange shards; crypto markets (KXBTC15M) are on shard 2 (`exchange_index` on the market). API orders only draw on their market's shard and never move money; the Kalshi app moves it automatically for its own orders. The bot sizes from the shard-2 balance (`balance_breakdown`); funding it is the user's job (kalshi.com/account/exchange-indexes). The trading key deliberately has no transfer permission.
- **App buys (real money)**: Kalshi mode has a round panel (distance to target, countdown, live Up/Down from `GET /quote`) and a trade bar (Spend chips, BUY UP / BUY DOWN, second tap confirms) that calls `POST /trade` with the trading key. Guards: `MANUAL_MAX_SPEND` per tap ($10), `MANUAL_DAILY_MAX` ($50), IOC at most the shown price + 2¢, round must have >10 s left, crypto-shard balance check; `MANUAL_TRADING=off` disables. Orders in DO storage `manual`, report `GET /manual`. Anyone with `RELAY_CODE` can buy within those caps.
- **Desk** (app, Kalshi mode → "Desk" button): full-screen trading desk: bot pot, current round + model edge, signal-engine stages, decision log, scoreboard, Stop button. The decision log comes from `GET /desklog` (DO storage `desklog`, last 300): the relay logs every BTC checkpoint outcome with its reason (SKIP / PAPER / HOLD / BET / MISS / ERROR), settlements (SETTLE with P&L) and app buys (APP).
- **Candle strategies** (`CANDLE_STRATS`: momentum, engulfing, hammer, breakout, fade): 1-minute candles built from the relay's per-second BRTI (`candles1m`, closed minutes only). A signal tilts the model's odds 8 pts its way (`CANDLE_TILT`) and bets only if that side then has the usual 3-pt edge (`candleDecide`). Each paper-trades in `cpaper:<name>` (one bet per round), shown in `/paper` `strategies`, the results panel and the Desk; logged as CANDLE. Secret `LIVE_STRATEGY=<name>` makes the live bot trade that strategy instead of the model (unknown/unset = model).
- **Model fixes on paper (Dec 10)**: `calib` (model odds moved halfway to the book mid, `CALIB_W`) and `nocoin` (model's bet, skipped at 30–70¢) at the 5-min check only. Why: live, the model claimed +7 pts of edge on average and got ~+1.7 (57/94 vs 58.9% break-even); 30–70¢ bets lost on paper (34/81) and live (8/18).
- **Retired strategies**: a `CANDLE_STRATS` entry with `retired: "<why>"` stops betting and can't be `LIVE_STRATEGY` (`activeStrats()`), but stays in `/paper` `strategies` with its record. Retired Dec 6: `kbook` (10 of 111, −$1,130) and `hammer` (z −2.3).
- **5-min underdogs** (paper, Dec 6): `underdog` uses `decide` instead of `fn`: the model's own bet, only at the 5-min check and only at ≤ 30¢ (`UNDERDOG_MAX`). Testing whether limiting live bets to that group is worth it. `paperBreakdown` also has time × price rows (`t300 p<30`).
- **Order-book strategies** (paper, Dec 4): `kbook` (Kalshi book lean: resting Yes vs No bid size within 5¢ of the best, `quoteFromBook` → `imb`, signal at ±0.3) and `cbbook` (Coinbase buyers vs sellers, the push alerts' reading, signal at 60/40) live in `CANDLE_STRATS` and are scored the same way (`candleDecide(name, cs, p, quote, ctx)`). Checkpoint rows record `imb` and `cb` for later analysis.
- **Early selling** (paper only, **stopped Dec 6**: 2 sells, both went on to win, −$85; the replay lost too; `paperExits` is no longer called, `/paper` `exits` keeps the frozen record): `paperExits` marks an open model bet `exit` at a later checkpoint when the book's price for our side, minus 1¢ and the fee, beats the model's odds by `PAPER_MIN_EDGE` (`paperExit`). Hold-to-expiry P&L is unchanged; `/paper` `exits` (`paperExitSim`) compares the two. The live bot never sells: selling would be a new way to place orders.
- **Luck check + daily standings**: `luckCheck` adds `breakEven` (average price + fee of settled bets), `z` and a `verdict` (edge / losing only at |z| ≥ 2 with 30+ bets, else luck / too few) to each `/paper` `strategies` row; the Desk table shows them, with the model row as the baseline. `dailySummary` pushes yesterday's flat-stake standings to every push device once per UTC day (10 min past `DAILY_SUMMARY_UTC_HOUR`, default 0; `DAILY_SUMMARY=off` stops it), logs DAILY on the Desk, and keeps the last one in `/paper` `dailySummary`.
- **Live trading (real money, BTC)**: OFF unless the Secrets `LIVE_TRADING=on` and a separate trading key `KALSHI_TRADE_KEY_ID` / `KALSHI_TRADE_PRIVATE_KEY` are set; the feed key stays read-only. Same signal and guards as paper, 5-min checkpoint only by default, IOC limit orders (limit = ask + `LIVE_LIMIT_CENTS`, default 1¢, max 3¢, cut to the model's break-even; sized at that limit), one per window, `$LIVE_BUDGET` pot (default $25), $1 flat bets (≤10% of the pot, half Kelly), except underdog bets sized to win $7 when that costs ≤10% of the pot (`liveTargetSize`), daily loss stop, floor, order cap, Stop button in the app. When it has a bet but can't place it for a reason that needs you (gate other than your own Stop, unreadable balance, crypto shard too low, order rejected), `liveHold`/`liveAlert` push "⚠ Live bot couldn't bet" at most once per reason every 6 h (`LIVE_ALERT_GAP_S`; Secret `LIVE_ALERTS=off` stops it), log ALERT on the Desk, and the app shows a banner while `lastSkip` is recent. A placed order clears `lastSkip`. A filled order pushes "💰 Bot bet BTC UP/DOWN" to every push device (`betPush`/`betMessage`; Secret `LIVE_BET_PUSH=off` stops it); misses, paper bets and app buys don't. Set these as Secrets, not plain vars: a deploy from `wrangler.toml` can wipe dashboard vars. Never enable or change live-trading limits without the user asking.
- Kalshi signing: `timestamp_ms + METHOD + path`, RSA-PSS SHA-256 (salt 32) or Ed25519. PKCS#1 keys are wrapped to PKCS#8.
- Local dev: `npx wrangler dev` with a `.dev.vars` file (never commit it). Kalshi's API and Coinbase can't be reached from some sandboxes; tests in `kalshi-relay/test/` run offline.
- After a deploy, the old Durable Object instance can keep serving for a minute or two.

## Real-money guardrails (do not loosen)

These rules protect real money. An agent must **never loosen, remove or bypass** any of them unless Devin asks for that specific change in so many words. "Fix the bot", "make it trade more" or "it keeps skipping" is not such a request. If a task seems to need a looser guard, stop and ask. Tightening a guard is fine.

Before you change `kalshi-relay/src/index.js`, check the diff against this list. If the change touches any line below, say so in the PR description.

| Guard | Where | Value |
|---|---|---|
| Live trading off by default | `liveConfig` | needs Secret `LIVE_TRADING=on` **and** `KALSHI_TRADE_KEY_ID`/`KALSHI_TRADE_PRIVATE_KEY` |
| Feed key is read-only | `kalshiTrade` | orders are signed only with the trading key, never `KALSHI_KEY_ID` |
| Pot | `LIVE_BUDGET` | default $25 |
| Per-bet cap | `LIVE_MAX_STAKE`, `LIVE_FLAT_STAKE` | $1 flat (`LIVE_FLAT_STAKE`), never more than 10% of the pot (hard max 20%, `Math.min(0.2, …)`) or half Kelly (`liveSize`) |
| Underdog bets (loosened on Devin's ask, Dec 3) | `LIVE_TARGET_WIN`, `LIVE_BIG_MAX`, `liveTargetSize` | buys enough to win $7 only when that costs ≤ 10% of the pot (`LIVE_BIG_MAX` default 10%, hard max 20%); skips half Kelly; all other guards apply |
| Earn-your-size ladder (Devin chose it, Dec 10) | `LIVE_LADDER`, `liveLadder`, `withLadder` | flat stake and pot ×3 after 100+ settled **live** bets of the current strategy with luck-check z ≥ 2, ×5 at 200+; back to ×1 the moment z < 2 (stateless). Steps are hard-coded; Secret `LIVE_LADDER=off` pins ×1. Floor, order cap, price limit and `$7` underdog target don't scale; % caps and the daily loss stop scale with the pot |
| Daily loss stop | `LIVE_DAILY_LOSS`, `liveGate` | 20% of the budget. One-day exception on Devin's ask: $10 on 2026-12-30 UTC only (`LIVE_DAILY_LOSS_ONCE`); it expires by itself |
| Floor | `LIVE_FLOOR`, `liveGate` | stop when the pot is under $10 |
| Daily order cap | `LIVE_MAX_ORDERS_DAY` | 30 |
| One order per window | `liveMaybeTrade` | `st.orders.some(o => o.close === close)` |
| Price limit | `liveLimit`, `LIVE_LIMIT_MAX_CENTS` | ask + `LIVE_LIMIT_CENTS` (default 1¢, hard max 3¢), never above the model's break-even |
| Order type | `liveOrderBody` | IOC limit orders only, no resting or market orders |
| Edge needed | `PAPER_MIN_EDGE` | 3 pts after fees |
| Data quality | `histGap`, `PAPER_MAX_QUOTE_MS`, `PAPER_MAX_INDEX_AGE` | skip on a >10 s hole in the index, a stale quote or a stale index |
| Checkpoints | `LIVE_HORIZONS` | 5-min checkpoint only (`300`) by default |
| Stop button | `/live/stop`, `st.halted` | a halt holds until `/live/resume`; nothing may clear it automatically |
| App buys per tap | `MANUAL_MAX_SPEND` | $10 default, hard max $50 |
| App buys per day | `MANUAL_DAILY_MAX` | $50 |
| App buy price guard | `MANUAL_SLIP` | at most the shown price + 2¢ |
| App buy cutoff | `MANUAL_MIN_LEFT_S` | no buys with 10 s or less left |
| Shard balance check | `shardBalance` | size from the crypto shard; never move money between shards (the key has no transfer permission) |
| Record before sending | `manualTrade`, `liveMaybeTrade` | each order is saved to DO storage before it is sent to Kalshi |

Also:
- Don't change the defaults, hard maxes or Secrets above, and don't turn live trading on or off, unless asked. Don't add a new way to place orders (a new route, strategy or coin) without asking.
- A new live strategy goes through paper trading (`cpaper:<name>`) and the luck check first.
- Keep the guard tests passing: `node kalshi-relay/test/live.test.mjs`, `manual.test.mjs`, `paper.test.mjs`, `settle.test.mjs`. Never weaken or delete a test to make a change pass. When you change trading math, add a test that fails without the change.
- If you find a guard that doesn't work as described here, report it instead of quietly changing behavior around it.

## Gotchas learned the hard way

- Browsers can't send Kalshi's auth headers on a WebSocket, and Kalshi's REST API is CORS-blocked for browsers. Anything Kalshi-related goes through the relay.
- iPhone: push only works for the Home Screen web app (iOS 16.4+), and permission has to be requested from a tap.
- Electron (`file://`) has no service worker or push; in-app notifications there use `new Notification()`.
- Coinbase Exchange `/trades` paging: the `CB-AFTER` header isn't exposed to browsers, so page with `after=<oldest trade_id>`.
- Coinbase rate-limits the relay's book reads (HTTP 429; Cloudflare IPs are shared). `fetchBook` backs off 2 min and falls back to Kraken's public depth. BTC is read every tick; other coins only near 15-min closes or when someone is subscribed to them. Keep the per-tick request count low.
- Windows `.exe` icon: set with `resedit` (pure JS), since `--icon` would need wine.

## Testing before you push

    python tools/walls-test/run_mock.py 1400 800 0 /tmp/desk.png      # expect ~60 fps and no console errors
    python tools/walls-test/run_mock.py 393 852 1 /tmp/phone.png k
    node kalshi-relay/test/sign.test.mjs && node kalshi-relay/test/push.test.mjs

Pushing to `master` publishes the app (GitHub Pages, about 1 min) **and** redeploys the relay (Cloudflare). Test first.

## Commits

Commit as `DevinCamp <DevinCamp@users.noreply.github.com>`.
