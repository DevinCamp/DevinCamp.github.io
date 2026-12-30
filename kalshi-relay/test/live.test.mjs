// Live trading: sizing, safety gates, order placement and settlement, all offline with a mocked Kalshi.
// No real orders: fetch is replaced and the keys are generated here.
import fs from "fs"; import os from "os"; import path from "path"; import assert from "assert"; import crypto from "crypto";
const src = fs.readFileSync(new URL("../src/index.js", import.meta.url), "utf8").replace(/^import .*$/m, "class DurableObject {}");
const f = path.join(os.tmpdir(), "relay_mod_live.mjs"); fs.writeFileSync(f, src);
const M = await import(f);
const { liveTargetSize, liveSize, liveLimit, liveGate, liveResult, liveAccount, parseBalance, parseShardBalances, shardBalance, parseFilled, parseFills, snapPrice, liveOrderBody, liveOrderResult, Relay } = M;

// ---- sizing: min(max stake, half Kelly) of the pot, whole contracts, never more than is free or on offer
const fee = p => 0.07 * p * (1 - p);
const d = { price: 0.58, kelly: 0.2, depth: 80 };
assert.equal(liveSize(25, 25, d, 0.10), Math.floor(2.5 / (0.58 + fee(0.58))));          // $2.50 stake -> 4 contracts
assert.equal(liveSize(25, 1, d, 0.10), 1, "only $1 free");
assert.equal(liveSize(25, 25, { ...d, depth: 2 }, 0.10), 2, "only 2 on offer");
assert.equal(liveSize(25, 25, { ...d, kelly: 0.02 }, 0.10), 0, "tiny edge: stake below one contract");
assert.equal(liveSize(25, 25, { ...d, price: 0.2, kelly: 0.5 }, 0.20), Math.floor(5 / (0.2 + fee(0.2))), "max stake caps a big Kelly");
// flat stake: a fixed $ amount per bet; the % cap and half Kelly can only make it smaller, never bigger than before
assert.equal(liveSize(25, 25, d, 0.10, 1), 1, "$1 flat at 58c = 1 contract (the 10% cap alone would allow 4)");
assert.equal(liveSize(25, 25, { ...d, price: 0.15 }, 0.10, 1), Math.floor(1 / (0.15 + fee(0.15))), "$1 flat at 15c = 6 contracts");
assert.equal(liveSize(25, 25, { ...d, kelly: 0.03 }, 0.10, 1), Math.floor(0.75 / (0.58 + fee(0.58))), "half Kelly below $1 still wins: $0.75 buys 1");
assert.equal(liveSize(25, 25, { ...d, kelly: 0.02 }, 0.10, 1), 0, "small edge: half Kelly keeps it under one contract");
assert.equal(liveSize(25, 25, d, 0.10, 100), liveSize(25, 25, d, 0.10), "a big flat stake can't exceed the 10% cap");
assert.equal(liveSize(25, 25, d, 0.10, 0), 0, "flat 0 = no bets");
for (const [eq, k, px] of [[25, 0.2, 0.58], [30, 0.05, 0.9], [12, 0.5, 0.1], [25, 0.01, 0.5]]) {
  const x = { price: px, kelly: k, depth: 999 }; assert(liveSize(eq, eq, x, 0.10, 1) <= liveSize(eq, eq, x, 0.10), "flat sizing never bets more than the old rule"); }

// ---- underdog bets: enough contracts to win $7, only when that costs at most 20% of the pot
{ const u = (price, extra = {}) => ({ price, kelly: 0.01, depth: 999, ...extra }), win = (n, p) => n * (1 - p - fee(p));
  const n15 = liveTargetSize(25, 25, u(0.15), 7, 0.2); assert.equal(n15, 9, "15c: 9 contracts"); assert(win(n15, 0.15) >= 7 && win(n15 - 1, 0.15) < 7, "the fewest that win $7");
  assert.equal(liveTargetSize(25, 25, u(0.58), 7, 0.2), 0, "58c favorite: a $7 win would cost ~$10.70, over 20% of $25");
  assert.equal(liveTargetSize(28.53, 99, u(0.44), 7, 0.2), 0, "44c: $5.94 > 20% of $28.53");
  assert.equal(liveTargetSize(28.53, 99, u(0.42), 7, 0.2), 13, "42c: 13 contracts for $5.68, just under 20% of $28.53");
  assert.equal(liveTargetSize(28.53, 99, u(0.42), 7, 0.1), 0, "42c at the 10% default: $5.68 > $2.85");
  assert(liveTargetSize(28.53, 99, u(0.25), 7, 0.1) > 0 && liveTargetSize(28.53, 99, u(0.30), 7, 0.1) === 0, "10% of $28.53 reaches about 28c");
  assert.equal(liveTargetSize(25, 25, u(0.58), 7, 0.5), 0, "LIVE_BIG_MAX can't go above 20%");
  assert.equal(liveTargetSize(25, 1, u(0.15), 7, 0.2), Math.floor(1 / (0.15 + fee(0.15))), "never more than the free money");
  assert.equal(liveTargetSize(25, 25, u(0.15, { depth: 4 }), 7, 0.2), 4, "never more than is on offer");
  assert.equal(liveTargetSize(25, 25, u(0.15), 0, 0.2), 0, "LIVE_TARGET_WIN=0 turns it off");
  for (const p of [0.05, 0.1, 0.2, 0.3, 0.4, 0.5, 0.7, 0.9]) for (const eq of [10, 25, 40]) {
    const n = liveTargetSize(eq, eq, u(p), 7, 0.2); assert(n * (p + fee(p)) <= eq * 0.2 + 1e-9, `never over 20% of the pot (${p}, ${eq})`); } }

// ---- buy limit: ask + LIVE_LIMIT_CENTS, never past the model's break-even
const dl = { price: 0.58, q: 0.68 };                                  // ask 57c, judged at 58c
assert.equal(liveLimit(dl, 1), 0.58, "default 1c = today's limit");
assert.equal(liveLimit(dl, 0), 0.57, "0 = the ask itself");
assert.equal(liveLimit(dl, 3), 0.60, "3c above the ask");
assert.equal(liveLimit(dl, 5), 0.60, "hard max is 3c above the ask (was 10c)");
assert.equal(liveLimit(dl, 10), 0.60, "a 10c setting is cut to 3c");
const dn = { price: 0.58, q: 0.60 };                                  // break-even (q = p + fee) is about 58.3c, inside the 3c reach
const be = liveLimit(dn, 3); assert(be < 0.59 && 0.60 - be - fee(be) > 0 && 0.60 - (be + 0.001) - fee(be + 0.001) <= 0, "cut to the break-even price");
assert.equal(liveLimit(dl, 50), liveLimit(dl, 3), "never more than 3c above the ask");
assert.equal(liveLimit({ price: 0.98, q: 0.999 }, 5), 0.99, "never above 99c");
assert.equal(liveLimit({ price: 0.58, q: 0.57 }, 3), null, "no positive-edge price: no order");

// ---- results and the pot
const w = liveResult({ side: "yes", out: "up", filled: 4, limit: 0.58 });
assert.equal(w.won, true); assert.equal(w.pnl, +(4 * 0.42 - Math.ceil(fee(0.58) * 4 * 100) / 100).toFixed(2));
const l = liveResult({ side: "no", out: "up", filled: 4, limit: 0.4, avg: 0.39 });
assert.equal(l.won, false); assert(l.pnl < -1.56 && l.pnl > -1.7);
assert.equal(liveResult({ side: "yes", out: "up", filled: 0, limit: 0.5 }).pnl, 0, "unfilled order: no P&L");
const cfg = { on: true, hasKey: true, budget: 25, maxStake: 0.1, dailyLoss: 0.2, floor: 10, maxOrdersDay: 30, horizons: [300] };
const nowS = Math.floor(Date.now() / 1000);
const acct = liveAccount({ orders: [{ close: nowS, out: "up", pnl: 3, filled: 2, won: true }, { close: nowS, out: null, filled: 2, limit: 0.5, status: "executed" }] }, cfg);
assert.equal(acct.equity, 28); assert(acct.available < 28 && acct.available > 26.9, "open order ties up its cost");

// ---- gates
assert.match(liveGate({ orders: [] }, { ...cfg, on: false }, Date.now()), /not on/);
assert.match(liveGate({ orders: [] }, { ...cfg, hasKey: false }, Date.now()), /trading key/);
assert.match(liveGate({ halted: true, haltReason: "stopped from the app", orders: [] }, cfg, Date.now()), /stopped/);
assert.match(liveGate({ orders: [{ close: nowS, out: "down", pnl: -16, filled: 9 }] }, cfg, Date.now()), /floor/);
assert.match(liveGate({ orders: [{ close: nowS, out: "down", pnl: -5, filled: 9 }] }, cfg, Date.now()), /daily loss/);
assert.match(liveGate({ orders: Array.from({ length: 30 }, (_, i) => ({ close: nowS - i, at: nowS, status: "canceled", filled: 0 })) }, cfg, Date.now()), /order limit/);
assert.equal(liveGate({ orders: [] }, cfg, Date.now()), null);
// one-day loss limit (Devin, Dec 30): $10 on that UTC day only, the normal 20% on every other day
{ const { LIVE_DAILY_LOSS_ONCE: once, dailyLossLimit } = M, today = new Date().toISOString().slice(0, 10);
  assert.deepEqual(once, { day: "2026-12-30", dollars: 10 });
  assert.equal(new Relay({ storage: {} }, {}).liveConfig().dailyLossOnce, once, "the live config carries it");
  assert.equal(dailyLossLimit({ ...cfg, dailyLossOnce: once }, "2026-12-30"), 10);
  for (const day of ["2026-12-29", "2026-12-31", "2027-12-30"]) assert.equal(dailyLossLimit({ ...cfg, dailyLossOnce: once }, day), 5, day);
  const lost = pnl => ({ orders: [{ close: nowS, at: nowS, out: "down", pnl, filled: 9 }] }), on = { ...cfg, dailyLossOnce: { day: today, dollars: 10 } };
  assert.equal(liveGate(lost(-5.35), on, Date.now()), null, "$5.35 down: may bet on the exception day");
  assert.match(liveGate(lost(-10), on, Date.now()), /daily loss/, "stops at $10");
  assert.match(liveGate(lost(-5.35), { ...cfg, dailyLossOnce: { day: "2000-01-01", dollars: 10 } }, Date.now()), /daily loss/, "any other day: normal limit");
  assert.match(liveGate({ halted: true, orders: [] }, on, Date.now()), /stopped/, "Stop still wins"); }

// ---- parsers
assert.equal(parseBalance({ balance: 2512 }), 25.12); assert.equal(parseBalance({ balance_dollars: "25.12" }), 25.12);
assert.equal(parseFilled({ fill_count: 3 }, 4), 3); assert.equal(parseFilled({ remaining_count: 1, initial_count: 4 }, 4), 3);
assert.equal(parseFilled({ status: "executed" }, 4), 4); assert.equal(parseFilled({ status: "canceled" }, 4), 0);
assert.deepEqual(parseFills({ fills: [{ side: "yes", action: "buy", count: 2, yes_price: 57 }, { side: "yes", action: "buy", count: 2, yes_price: 59 }, { side: "no", action: "buy", count: 9, no_price: 40 }] }, "yes"), { count: 4, avg: 0.58, fee: null });
// current fill shape (docs: outcome_side/book_side, count_fp, *_price_dollars, fee_cost)
assert.deepEqual(parseFills({ fills: [
  { outcome_side: "no", book_side: "ask", count_fp: "3.00", yes_price_dollars: "0.5400", no_price_dollars: "0.4600", fee_cost: "0.0500" },
  { outcome_side: "no", book_side: "ask", count_fp: "1.00", yes_price_dollars: "0.5000", no_price_dollars: "0.5000", fee_cost: "0.0200" },
  { outcome_side: "yes", book_side: "bid", count_fp: "9.00", yes_price_dollars: "0.5000", no_price_dollars: "0.5000", fee_cost: "0.1000" }] }, "no"), { count: 4, avg: 0.47, fee: 0.07 });

// ---- price grid (this series: tapered_deci_cent) and the V2 order body
assert.equal(snapPrice(0.583, null, "down"), 0.58); assert.equal(snapPrice(0.581, null, "up"), 0.59);
assert.equal(snapPrice(0.0347, null, "down"), 0.034); assert.equal(snapPrice(0.9512, null, "up"), 0.952);
assert.equal(snapPrice(0.58, null, "down"), 0.58, "already on the grid");
assert.equal(snapPrice(1.2, null, "down"), 0.999); assert.equal(snapPrice(-0.1, null, "up"), 0.001);
const by = liveOrderBody("T", "id1", "yes", 0.583, 4, null);
assert.deepEqual(by, { ticker: "T", client_order_id: "id1", side: "bid", count: "4", price: "0.5800", time_in_force: "immediate_or_cancel", self_trade_prevention_type: "taker_at_cross", limitOurSide: 0.58 });
const bn = liveOrderBody("T", "id2", "no", 0.46, 3, null);    // buy NO at most 46c = sell YES at no less than 54c
assert.deepEqual([bn.side, bn.price, bn.count, bn.limitOurSide], ["ask", "0.5400", "3", 0.46]);
const bn2 = liveOrderBody("T", "id3", "no", 0.457, 3, null);  // 54.3c isn't on the 1c grid: round the YES price up so NO never costs more
assert.deepEqual([bn2.price, bn2.limitOurSide], ["0.5500", 0.45]);
assert.deepEqual(liveOrderResult({ order_id: "o9", fill_count: "3.00", remaining_count: "0.00", average_fill_price: "0.5400", average_fee_paid: "0.0174" }, "no"),
  { orderId: "o9", filled: 3, status: "filled", avg: 0.46, feeEach: 0.0174 });
assert.deepEqual(liveOrderResult({ order_id: "o8", fill_count: "0.00", remaining_count: "0.00" }, "yes"), { orderId: "o8", filled: 0, status: "not filled" });
assert.equal(liveResult({ side: "no", out: "down", filled: 3, limit: 0.46, avg: 0.46, feeEach: 0.0174 }).pnl, +(3 * 0.54 - 3 * 0.0174).toFixed(2), "uses Kalshi's actual fee");
assert.equal(parseFills({ fills: [] }, "yes"), null);
// only this order's fills: your own buys in the same market (other order ids) don't count
assert.deepEqual(parseFills({ fills: [
  { order_id: "bot", outcome_side: "yes", count_fp: "3.00", yes_price_dollars: "0.8000", fee_cost: "0.0500" },
  { order_id: "me", outcome_side: "yes", count_fp: "24.44", yes_price_dollars: "0.8000", fee_cost: "0.3000" }] }, "yes", "bot"), { count: 3, avg: 0.8, fee: 0.05 });

// ---- full flow with a mocked Kalshi
const pem = k => k.export({ type: "pkcs8", format: "pem" });
const feedKey = pem(crypto.generateKeyPairSync("ed25519").privateKey), tradeKey = pem(crypto.generateKeyPairSync("ed25519").privateKey);
const liveEnv = { LIVE_FLAT_STAKE: "10", LIVE_TRADING: "on", KALSHI_TRADE_KEY_ID: "trade-key-id", KALSHI_TRADE_PRIVATE_KEY: tradeKey, KALSHI_KEY_ID: "feed-key-id", KALSHI_PRIVATE_KEY: feedKey };
const cl = Math.ceil(Date.now() / 1000 / 900) * 900 + 900, pts = [];
for (let t = cl - 900 - 200; t <= cl - 60; t++) pts.push([t, (t < cl - 900 ? 100000 : 100060) + Math.sin(t)]);
const mk = env => { const mem = new Map(), r = Object.create(Relay.prototype); r.env = env; r.bootAt = Date.now() - 3600e3;
  r.hist = new Map([["BRTI", pts]]); r.ctx = { storage: { get: async k => mem.get(k), put: async (k, v) => { mem.set(k, JSON.parse(JSON.stringify(v))); } } }; return [r, mem]; };
let calls = [];
const kalshi = (over = {}) => async (url, opt = {}) => {
  const u = String(url), method = opt.method || "GET"; calls.push({ u, method, headers: opt.headers || {}, body: opt.body ? JSON.parse(opt.body) : null });
  const J = (o, s = 200) => new Response(JSON.stringify(o), { status: s });
  if (u.includes("/portfolio/events/orders") && method === "POST") return over.order || J({ order_id: "o1", client_order_id: "x", fill_count: "4.00", remaining_count: "0.00", average_fill_price: "0.5800", average_fee_paid: "0.0171", ts_ms: 1 }, 201);
  if (u.includes("/portfolio/orders") && method === "POST") return J({ error: { code: "deprecated_v1_order_endpoint" } }, 410);
  if (u.includes("/portfolio/balance")) return J(over.balanceJson || { balance: over.balance ?? 5000 });
  if (u.includes("/portfolio/fills")) return J({ fills: [{ order_id: "o1", outcome_side: "yes", book_side: "bid", count_fp: "4.00", yes_price_dollars: "0.5800", no_price_dollars: "0.4200", fee_cost: "0.0700" },
    ...(over.otherFills || [])], cursor: "" });
  if (u.includes("/orderbook")) return J(over.book || { orderbook: { yes: [[55, 60]], no: [[43, 80]] } });
  if (u.includes("status=settled")) return J({ markets: [{ close_time: new Date((over.settledClose || cl) * 1000).toISOString(), result: over.result || "yes" }] });
  return J({ markets: [{ ticker: "KXBTC15M-T", exchange_index: 2, close_time: new Date(cl * 1000).toISOString(), yes_bid_dollars: "0.5500", yes_ask_dollars: "0.5700" }] });
};
const posts = () => calls.filter(c => c.method === "POST");

// on: places one signed IOC buy at the 5-minute checkpoint
let [r, mem] = mk(liveEnv); calls = []; globalThis.fetch = kalshi();
await r.checkpoints("BTC-USD", cl - 300);
assert.equal(posts().length, 1, "one order");
const p0 = posts()[0];
assert(p0.u.endsWith("/trade-api/v2/portfolio/events/orders"), "V2 create-order endpoint");
assert.deepEqual([p0.body.ticker, p0.body.side, p0.body.price, p0.body.time_in_force, p0.body.self_trade_prevention_type, p0.body.client_order_id],
  ["KXBTC15M-T", "bid", "0.5800", "immediate_or_cancel", "taker_at_cross", `walls-${cl}-300`]);
assert.equal(p0.body.action, undefined); assert.equal(p0.body.yes_price, undefined);
assert.equal(p0.body.count, String(Math.floor(2.5 / (0.58 + fee(0.58)))), "10% of the $25 pot, as a count string");
assert.equal(p0.headers["KALSHI-ACCESS-KEY"], "trade-key-id", "signed with the trading key, not the feed key");
// the checkpoint records the order-book mid (ob) next to the list price, and the book is fetched once, not twice
const cp0 = mem.get("cp:BTC-USD").at(-1); assert.equal(cp0.ob, 0.56, "book mid: Yes bid 55c, ask 1 - 43c"); assert.equal(cp0.yes, 0.56);
assert.equal(calls.filter(c => c.u.includes("/orderbook")).length, 1, "one book read per checkpoint");
let st = mem.get("live"); assert.equal(st.orders.length, 1); assert.equal(st.orders[0].filled, 4); assert.equal(st.orders[0].status, "filled"); assert.equal(st.orders[0].avg, 0.58);

await r.checkpoints("BTC-USD", cl - 180);
assert.equal(posts().length, 1, "no second order in the same window");

// settles from Kalshi's result and our fills; the report shows the pot
const past = Math.floor(Date.now() / 1000 / 900) * 900 - 900;
st = mem.get("live"); st.orders[0].close = past; mem.set("live", st); globalThis.fetch = kalshi({ settledClose: past });
const rep = await r.liveReport();
assert.equal(rep.orders[0].out, "up"); assert.equal(rep.orders[0].won, true); assert.equal(rep.orders[0].avg, 0.58);
assert(rep.realized > 1.5 && rep.realized < 1.7); assert.equal(rep.balance, 50); assert.equal(rep.on, true);

// someone else's fills in the same market (your own Kalshi-app buy) don't inflate the bot's count or P&L
st = mem.get("live"); Object.assign(st.orders[0], { out: null }); mem.set("live", st);
const mine = [{ order_id: "other", outcome_side: "yes", count_fp: "23.44", yes_price_dollars: "0.8000", fee_cost: "0.3000" }];
globalThis.fetch = kalshi({ settledClose: past, otherFills: mine });
let rep2 = await r.liveReport();
assert.equal(rep2.orders[0].filled, 4); assert(rep2.orders[0].pnl > 1.5 && rep2.orders[0].pnl < 1.7);
assert(calls.some(c => c.u.includes("order_id=o1")), "asks Kalshi for this order's fills");
// repair: an order settled earlier with a bad count is recounted from its own fills
st = mem.get("live"); Object.assign(st.orders[0], { filled: 27.44, avg: 0.8, feeTotal: 0.3, pnl: 5.21 }); mem.set("live", st);
rep2 = await r.liveReport();
assert.equal(rep2.orders[0].filled, 4); assert.equal(rep2.orders[0].avg, 0.58); assert(rep2.orders[0].pnl > 1.5 && rep2.orders[0].pnl < 1.7); assert(rep2.realized < 1.7);

// off by default: no orders, no trading-key calls
[r, mem] = mk({ ...liveEnv, LIVE_TRADING: undefined }); calls = []; globalThis.fetch = kalshi();
await r.checkpoints("BTC-USD", cl - 300);
assert.equal(posts().length, 0); assert(!calls.some(c => c.u.includes("/portfolio/")), "never touches the account when off");

// no trading key: nothing, even with LIVE_TRADING on
[r, mem] = mk({ ...liveEnv, KALSHI_TRADE_KEY_ID: undefined }); calls = []; globalThis.fetch = kalshi();
await r.checkpoints("BTC-USD", cl - 300); assert.equal(posts().length, 0);

// only the configured horizons (default 5 min)
[r, mem] = mk(liveEnv); calls = []; globalThis.fetch = kalshi();
await r.checkpoints("BTC-USD", cl - 180); assert.equal(posts().length, 0, "3-min checkpoint doesn't trade by default");

// stopped from the app
[r, mem] = mk(liveEnv); mem.set("live", { halted: true, haltReason: "stopped from the app", orders: [] }); calls = []; globalThis.fetch = kalshi();
await r.checkpoints("BTC-USD", cl - 300); assert.equal(posts().length, 0); assert.match(mem.get("live").lastSkip, /stopped/);

// Kalshi balance below the stake: sizes down to what the account holds
[r, mem] = mk(liveEnv); calls = []; globalThis.fetch = kalshi({ balance: 70 });
await r.checkpoints("BTC-USD", cl - 300); assert.equal(posts()[0].body.count, "1", "$0.70 in the account buys one contract");

// rejected order: recorded as an error, no exposure, no retry in that window
[r, mem] = mk(liveEnv); calls = []; globalThis.fetch = kalshi({ order: new Response('{"error":"bad"}', { status: 400 }) });
await r.checkpoints("BTC-USD", cl - 300); st = mem.get("live");
assert.equal(st.orders[0].status, "error"); assert.match(st.lastErr, /400/); assert.equal(liveAccount(st, cfg).openCost, 0);
await r.checkpoints("BTC-USD", cl - 180); assert.equal(posts().length, 1);

// LIVE_LIMIT_CENTS raises the order's limit; the stake cap is applied at that worse price
[r, mem] = mk({ ...liveEnv, LIVE_LIMIT_CENTS: "2" }); calls = []; globalThis.fetch = kalshi();
await r.checkpoints("BTC-USD", cl - 300); st = mem.get("live");
const lim2 = +posts()[0].body.price; assert(lim2 > 0.58 && lim2 <= 0.59, "limit 2c above the 57c ask, or less if the model's odds cut it");
assert.equal(st.orders[0].limit, lim2); assert.equal(posts()[0].body.count, String(Math.floor(2.5 / (lim2 + fee(lim2)))), "10% cap holds at the higher price");
assert.equal((await r.liveReport()).limitCents, 2);
// a setting above the 3c hard max (e.g. the old 10) is cut to 3c
[r, mem] = mk({ ...liveEnv, LIVE_LIMIT_CENTS: "10" }); calls = []; globalThis.fetch = kalshi();
await r.checkpoints("BTC-USD", cl - 300);
assert(+posts()[0].body.price <= 0.60, "never more than 3c over the 57c ask"); assert.equal((await r.liveReport()).limitCents, 3);

// default stake: $1 flat, so the same signal buys 1 contract at 58c instead of 4
{ const { LIVE_FLAT_STAKE, ...defEnv } = liveEnv;
  [r, mem] = mk(defEnv); calls = []; globalThis.fetch = kalshi();
  await r.checkpoints("BTC-USD", cl - 300);
  assert.equal(posts()[0].body.count, "1", "$1 flat stake by default"); assert.equal((await r.liveReport()).flatStake, 1);
  assert.equal(mem.get("live").orders[0].big, undefined, "a 58c favorite isn't an underdog bet");
  // underdog: Yes offered at 12c (No bid 88c) while the model says Up is likely -> buy enough to win $7
  const dog = { orderbook: { yes: [[10, 60]], no: [[88, 80]] } };
  [r, mem] = mk(defEnv); calls = []; globalThis.fetch = kalshi({ book: dog });
  await r.checkpoints("BTC-USD", cl - 300);
  const pd = posts()[0].body, pl = +pd.price, nd = +pd.count;
  assert.equal(pd.side, "bid"); assert(pl >= 0.12 && pl <= 0.13);
  assert.equal(nd, Math.ceil(7 / (1 - pl - fee(pl))), "fewest contracts that win $7 at the limit");
  assert(nd * (pl + fee(pl)) <= 0.2 * 25, "within 20% of the pot"); assert.equal(mem.get("live").orders[0].big, true);
  assert.equal((await r.liveReport()).targetWin, 7);
  assert.equal((await r.liveReport()).bigMax, 0.1, "underdog cap defaults to 10% of the pot");
  // 35c Yes: a $7 win needs 11 contracts (~$3.98): fits in 20% of $25 but not in the 10% default -> flat $1
  const dog35 = { orderbook: { yes: [[33, 60]], no: [[66, 80]] } };
  [r, mem] = mk(defEnv); calls = []; globalThis.fetch = kalshi({ book: dog35 });
  await r.checkpoints("BTC-USD", cl - 300); { const b = posts()[0].body, p = +b.price;
    assert.equal(+b.count, Math.floor(1 / (p + fee(p))), "over 10% of the pot: stays on the $1 stake"); assert.equal(mem.get("live").orders[0].big, undefined); }
  [r, mem] = mk({ ...defEnv, LIVE_BIG_MAX: "0.2" }); calls = []; globalThis.fetch = kalshi({ book: dog35 });
  await r.checkpoints("BTC-USD", cl - 300); assert.equal(mem.get("live").orders[0].big, true, "LIVE_BIG_MAX=0.2 allows it");
  [r, mem] = mk({ ...defEnv, LIVE_BIG_MAX: "0.5" }); assert.equal((await r.liveReport()).bigMax, 0.2, "never above 20%");
  // LIVE_TARGET_WIN=0: back to the $1 flat stake
  [r, mem] = mk({ ...defEnv, LIVE_TARGET_WIN: "0" }); calls = []; globalThis.fetch = kalshi({ book: dog });
  await r.checkpoints("BTC-USD", cl - 300); assert.equal(+posts()[0].body.count, Math.floor(1 / (pl + fee(pl))), "flat $1 when the target is off"); }

console.log("live tests passed");

// ---- Stop / Resume through the real request handler (access code required, POST only)
{
  const [rr, mm] = mk({ ...liveEnv, RELAY_CODE: "code123", KALSHI_KEY_ID: undefined });   // no feed key: skips the upstream socket
  rr.ctx.storage.getAlarm = async () => 1; rr.ctx.storage.setAlarm = async () => {}; rr.ctx.getWebSockets = () => [];
  globalThis.fetch = kalshi();
  const call = (p, method = "POST", code = "code123") => rr.fetch(new Request("https://relay.test" + p, { method, headers: { authorization: "Bearer " + code } }));
  assert.equal((await call("/live/stop", "POST", "wrong")).status, 403, "needs the access code");
  assert.equal((await call("/live/stop", "GET")).status, 405, "GET can't stop or resume");
  let j = await (await call("/live/stop")).json(); assert.equal(j.halted, true); assert.match(j.gate, /stopped/);
  assert.equal(mm.get("live").halted, true);
  calls = []; await rr.checkpoints("BTC-USD", cl - 300); assert.equal(posts().length, 0, "no orders while stopped");
  j = await (await call("/live/resume")).json(); assert.equal(j.halted, false); assert.equal(j.gate, null);
  j = await (await call("/live", "GET")).json(); assert.equal(j.on, true); assert.equal(j.budget, 25);
}
console.log("live stop/resume tests passed");

// ---- rate limits (HTTP 429): one retry, cached balance, backoff
M._setLiveRetryMs(0);
{
  // order: first attempt 429, retry succeeds -> exactly one placed order recorded, same client_order_id both times
  let [rq, mq] = mk(liveEnv); calls = []; let n = 0;
  const base = kalshi();
  globalThis.fetch = async (url, opt = {}) => (String(url).includes("/portfolio/events/orders") && (opt.method === "POST") && n++ === 0)
    ? (calls.push({ u: String(url), method: "POST", headers: opt.headers, body: JSON.parse(opt.body) }), new Response('{"error":{"code":"too_many_requests"}}', { status: 429 }))
    : base(url, opt);
  await rq.checkpoints("BTC-USD", cl - 300);
  const ps = posts(); assert.equal(ps.length, 2, "retried once"); assert.equal(ps[0].body.client_order_id, ps[1].body.client_order_id, "same order id on retry");
  assert.equal(mq.get("live").orders.length, 1); assert.equal(mq.get("live").orders[0].filled, 4);

  // balance is cached for a minute: a report right after the trade doesn't call it again
  const before = calls.filter(c => c.u.includes("/balance")).length; await rq.liveReport();
  assert.equal(calls.filter(c => c.u.includes("/balance")).length, before, "balance served from cache");

  // after the cache expires, a 429 (twice: original + retry) falls back to the recent value and backs off
  rq.balCache.at -= 61000; calls = [];
  globalThis.fetch = async (url, opt = {}) => String(url).includes("/balance") ? (calls.push({ u: String(url), method: "GET" }), new Response("{}", { status: 429 })) : base(url, opt);
  let rep2 = await rq.liveReport(); assert.equal(rep2.balance, 50, "recent balance kept"); assert.equal(rep2.balErr, "");
  assert.equal(calls.filter(c => c.u.includes("/balance")).length, 2);
  calls = []; rep2 = await rq.liveReport(); assert.equal(calls.filter(c => c.u.includes("/balance")).length, 0, "backing off: no call");

  // no cached value at all: the error shows, and no order is placed without a balance
  let [rz, mz] = mk(liveEnv); calls = [];
  globalThis.fetch = async (url, opt = {}) => String(url).includes("/balance") ? new Response("{}", { status: 429 }) : base(url, opt);
  await rz.checkpoints("BTC-USD", cl - 300);
  assert.equal(posts().length, 0); assert.match(mz.get("live").lastErr, /429/); assert.match(mz.get("live").lastSkip, /balance/);
}
// list-vs-book comparison sample is kept for the panel
{
  const [rc, mc] = mk({}); globalThis.fetch = kalshi(); await rc.checkpoints("BTC-USD", cl - 300);
  const lc = mc.get("paperstat3").lastCmp; assert.deepEqual([lc.t, lc.list, lc.book, lc.bookSize], [300, [0.55, 0.57], [0.55, 0.57], [60, 80]]);
  assert.equal(mc.get("paperstat3").cmps.length, 1);
  const [rk, mk2] = mk({}); const seed = Array.from({ length: 8 }, (_, i) => ({ at: i, t: 300, list: [0, 0], book: [0, 0] }));
  mk2.set("paperstat3", { cps: 8, book: 8, bookFail: 0, stale: 0, warmup: 0, sized: 8, diffN: 8, diffSum: 0, diff5: 0, cmps: seed });
  globalThis.fetch = kalshi(); await rk.checkpoints("BTC-USD", cl - 300);
  const kept = mk2.get("paperstat3").cmps; assert.equal(kept.length, 5, "keeps only the last 5"); assert.deepEqual(kept[4].book, [0.55, 0.57], "newest last");

}
console.log("live rate-limit tests passed");

// ---- the "last error" line: timestamped, and cleared by the next accepted order
{
  const [re, me] = mk(liveEnv); globalThis.fetch = kalshi();
  me.set("live", { halted: false, orders: [], lastErr: "Kalshi POST /trade-api/v2/portfolio/orders HTTP 410", lastErrAt: 1 });
  await re.checkpoints("BTC-USD", cl - 300);
  const s = me.get("live"); assert.equal(s.orders[0].status, "filled"); assert.equal(s.lastErr, ""); assert.equal(s.lastErrAt, 0);
  const [rf, mf] = mk(liveEnv); globalThis.fetch = kalshi({ order: new Response('{"error":{"code":"invalid_price"}}', { status: 400 }) });
  await rf.checkpoints("BTC-USD", cl - 300);
  const sf = mf.get("live"); assert.match(sf.lastErr, /invalid_price/); assert(Math.abs(sf.lastErrAt - Date.now() / 1000) < 5);
  assert.equal((await rf.liveReport()).lastErrAt, sf.lastErrAt);
}
console.log("live error-line tests passed");

// ---- exchange shards: crypto markets trade on shard 2, and API orders only draw on that shard's money
{
  const bj = sh2 => ({ balance: 4926, balance_dollars: "49.26", portfolio_value: 0, updated_ts: 1,
    balance_breakdown: [{ exchange_index: 0, balance: (49.26 - sh2).toFixed(4) }, { exchange_index: 2, balance: sh2.toFixed(4) }] });
  assert.deepEqual(parseShardBalances(bj(0.5)), { 0: 48.76, 2: 0.5 }); assert.equal(parseShardBalances({ balance: 1 }), null);
  assert.equal(shardBalance({ total: 49.26, shards: { 2: 0.5 } }, 2), 0.5); assert.equal(shardBalance({ total: 49.26, shards: null }, 2), 49.26);

  let [rs, ms] = mk(liveEnv); calls = []; globalThis.fetch = kalshi({ balanceJson: bj(0.5) });       // $49 total, 50c on the crypto shard
  await rs.checkpoints("BTC-USD", cl - 300);
  assert.equal(posts().length, 0, "no order the crypto shard can't pay for"); assert.match(ms.get("live").lastSkip, /only \$0\.50 on Kalshi's crypto shard/);
  const rep3 = await rs.liveReport(); assert.equal(rep3.balance, 49.26); assert.equal(rep3.shardBalance, 0.5);

  [rs, ms] = mk(liveEnv); calls = []; globalThis.fetch = kalshi({ balanceJson: bj(1.3) });          // $1.30 on the shard: one contract at ~60c... two
  await rs.checkpoints("BTC-USD", cl - 300);
  assert.equal(posts()[0].body.count, String(Math.floor(1.3 / (0.58 + fee(0.58)))), "sized to the crypto shard's money, not the $49 total");
}
console.log("live shard tests passed");

// ---- "couldn't bet" alerts: pushed once per reason per 6 h; never for your own Stop or an ordinary skip
{
  const withPush = env => { const [r, m] = mk(env); const sent = []; r.subs = new Map([["sub:a", { sub: {} }]]);
    r.push = async (rec, msg) => { sent.push(msg); return { status: 201 }; }; return [r, m, sent]; };
  const lowShard = { balanceJson: { balance: 4926, balance_breakdown: [{ exchange_index: 0, balance: "49.20" }, { exchange_index: 2, balance: "0.06" }] } };
  let [ra, ma, sent] = withPush(liveEnv); globalThis.fetch = kalshi(lowShard);
  await ra.checkpoints("BTC-USD", cl - 300);
  assert.equal(sent.length, 1, "pushed"); assert.match(sent[0].body, /only \$0\.06 on Kalshi's crypto shard/); assert.equal(ma.get("live").alert.key, "shard");
  assert(ma.get("live").lastSkipAt > 0); assert.equal(ma.get("desklog").filter(e => e.kind === "ALERT").length, 1);
  const st2 = ma.get("live"); st2.orders = []; ma.set("live", st2);            // next window, same problem: no second push within 6 h
  ra.cpDone = null; await ra.checkpoints("BTC-USD", cl - 300); assert.equal(ma.get("desklog").filter(e => e.kind === "HOLD").length, 2, "checked again");
  assert.equal(sent.length, 1, "same reason within 6 h: no repeat");
  const st3 = ma.get("live"); st3.orders = []; st3.alert.at -= 7 * 3600; ma.set("live", st3);
  ra.cpDone = null; await ra.checkpoints("BTC-USD", cl - 300); assert.equal(sent.length, 2, "repeats after 6 h");
  // an order that goes through clears the stale skip reason
  [ra, ma, sent] = withPush(liveEnv); ma.set("live", { orders: [], lastSkip: "only $0.06 on Kalshi's crypto shard", lastSkipAt: 1 }); globalThis.fetch = kalshi();
  await ra.checkpoints("BTC-USD", cl - 300); assert.equal(posts().length > 0, true); assert.equal(ma.get("live").lastSkip, ""); assert.deepEqual(sent.map(m => m.title), ["💰 Bot bet BTC UP · $2.39"], "only the bet push, no \"couldn't bet\"");
  // your own Stop: no alert
  [ra, ma, sent] = withPush(liveEnv); ma.set("live", { halted: true, haltReason: "stopped from the app", orders: [] }); globalThis.fetch = kalshi();
  await ra.checkpoints("BTC-USD", cl - 300); assert.equal(sent.length, 0); assert.match(ma.get("live").lastSkip, /stopped/);
  // a rejected order alerts
  [ra, ma, sent] = withPush(liveEnv); globalThis.fetch = kalshi({ order: new Response('{"error":"bad"}', { status: 400 }) });
  await ra.checkpoints("BTC-USD", cl - 300); assert.equal(sent.length, 1); assert.match(sent[0].body, /order rejected/);
  // LIVE_ALERTS=off: none; and a push failure never breaks trading
  [ra, ma, sent] = withPush({ ...liveEnv, LIVE_ALERTS: "off" }); globalThis.fetch = kalshi(lowShard);
  await ra.checkpoints("BTC-USD", cl - 300); assert.equal(sent.length, 0);
  [ra, ma] = mk(liveEnv); ra.getSubs = async () => { throw new Error("no storage.list"); }; globalThis.fetch = kalshi(lowShard);
  await ra.checkpoints("BTC-USD", cl - 300); assert.match(ma.get("live").alert.err, /no storage/); assert.equal(ma.get("live").lastErr || "", "", "trading state untouched");
  // a retired strategy can't be the live strategy
  assert.equal(mk({ ...liveEnv, LIVE_STRATEGY: "hammer" })[0].liveConfig().strategy, "model");
  assert.equal(mk({ ...liveEnv, LIVE_STRATEGY: "kbook" })[0].liveConfig().strategy, "model");
  assert.equal(mk({ ...liveEnv, LIVE_STRATEGY: "underdog" })[0].liveConfig().strategy, "underdog", "an active paper strategy can still be chosen by the Secret");
}
// ---- earn-your-size ladder (Devin, Dec 10): 3x stake and pot at 100+ live bets with z >= 2, 5x at 200+, else 1x
{ const { liveRecord, liveLadder, withLadder } = M;
  const day0 = Math.floor(Date.now() / 1000 / 86400) * 86400 - 3 * 86400;   // settled days ago: no effect on today's loss stop
  const book = (n, wins, extra = {}) => Array.from({ length: n }, (_, i) => ({ close: day0 - i * 900, side: "yes", out: i < wins ? "up" : "down",
    at: day0 - i * 900 - 300, filled: 1, avg: 0.58, feeEach: 0.0171, status: "filled", strategy: "model", won: i < wins, pnl: i < wins ? 0.40 : -0.60, ...extra }));
  const r0 = liveRecord(book(100, 60), "model"); assert.equal(r0.bets, 100); assert.equal(r0.wins, 60); assert.equal(r0.breakEven, 0.597);
  assert(r0.z < 2, "60% vs a 59.7% break-even is luck"); assert.equal(liveLadder(book(100, 60), "model").mult, 1);
  assert.equal(liveLadder(book(99, 90), "model").mult, 1, "99 bets: too few, however good");
  assert.equal(liveLadder(book(100, 75), "model").mult, 3, "100 bets, 75% vs 59.7%: z > 2 -> 3x");
  assert.equal(liveLadder(book(199, 150), "model").mult, 3); assert.equal(liveLadder(book(200, 150), "model").mult, 5, "200 bets -> 5x");
  assert.equal(liveLadder(book(250, 150), "model").mult, 1, "slips under z 2 -> straight back to 1x, nothing remembered");
  assert.equal(liveLadder(book(200, 150), "model", false).mult, 1, "LIVE_LADDER=off pins 1x");
  assert.equal(liveLadder(book(200, 150, { strategy: "calib" }), "model").mult, 1, "another strategy's record doesn't count");
  assert.equal(liveLadder(book(200, 150), "calib").mult, 1, "a newly chosen strategy starts at 1x");
  assert.equal(liveLadder([...book(100, 75), ...book(50, 50, { filled: 0 }), ...book(50, 50, { out: null })], "model").bets, 100, "only settled, filled bets count");
  assert.deepEqual(liveLadder(book(100, 60), "model").next, { bets: 100, mult: 3 }); assert.deepEqual(liveLadder(book(100, 75), "model").next, { bets: 200, mult: 5 });
  assert.equal(liveLadder(book(200, 150), "model").next, null);
  const c = withLadder({ budget: 25, flatStake: 1, strategy: "model", ladder: true, floor: 10, maxStake: 0.1, dailyLoss: 0.2 }, { orders: book(100, 75) });
  assert.deepEqual([c.budget, c.flatStake, c.floor, c.maxStake, c.dailyLoss], [75, 3, 10, 0.1, 0.2], "pot and flat stake x3; floor and % caps unchanged");
  // full flow: the same 58c bet is 1 contract at $1, 5 at $3, back to 1 when the ladder is off
  const env1 = { ...liveEnv }; delete env1.LIVE_FLAT_STAKE;
  for (const [env, seed, want] of [[env1, book(100, 60), 1], [env1, book(100, 75), Math.floor(3 / (0.58 + fee(0.58)))], [{ ...env1, LIVE_LADDER: "off" }, book(100, 75), 1]]) {
    const [rl, ml] = mk(env); ml.set("live", { halted: false, orders: seed }); calls = []; globalThis.fetch = kalshi();
    await rl.checkpoints("BTC-USD", cl - 300);
    assert.equal(posts().length, 1); assert.equal(posts()[0].body.count, String(want), `ladder ${env.LIVE_LADDER || "on"}: ${want} contracts`); }
  const [rr2, mm2] = mk(env1); mm2.set("live", { halted: false, orders: book(100, 75) }); globalThis.fetch = kalshi();
  const rep = await rr2.liveReport(); assert.equal(rep.budget, 75); assert.equal(rep.flatStake, 3); assert.equal(rep.ladder.mult, 3); assert.equal(rep.ladder.bets, 100); }
console.log("live alert tests passed");

// ---- "bot placed a bet" push: every device, once per filled order; never for a miss, a rejection or a paper bet
{
  const setup = env => { const [r, m] = mk(env), sent = []; r.subs = new Map([["sub:a", { sub: {} }], ["sub:b", { sub: {} }]]);
    r.push = async (rec, msg) => { sent.push(msg); return { status: 201 }; }; return [r, m, sent]; };
  let [rb, mb, sent] = setup(liveEnv); globalThis.fetch = kalshi();
  await rb.checkpoints("BTC-USD", cl - 300);
  assert.equal(sent.length, 2, "one push per device");
  assert.equal(sent[0].title, "💰 Bot bet BTC UP · $2.39", "4 x (58c + 1.71c fee)");
  assert.match(sent[0].body, /^4 contracts at 58¢\. Wins \$1\.61 if right\. Closes in \d+ min\.$/); assert.equal(sent[0].tag, "walls-live-bet-" + cl);
  rb.cpDone = null; await rb.checkpoints("BTC-USD", cl - 300); assert.equal(sent.length, 2, "same round: no repeat");
  const down = M.betMessage({ side: "no", filled: 1, limit: 0.3, close: 1300 }, 1000);
  assert.match(down.title, /BTC DOWN/); assert.match(down.body, /^1 contract at 30¢\..*Closes in 5 min/);
  // not filled: nothing was spent, no push
  [rb, mb, sent] = setup(liveEnv); globalThis.fetch = kalshi({ order: new Response(JSON.stringify({ order_id: "o1", fill_count: "0.00", remaining_count: "4.00" }), { status: 201 }) });
  await rb.checkpoints("BTC-USD", cl - 300); assert.equal(mb.get("live").orders[0].status, "not filled"); assert.equal(sent.length, 0);
  // rejected: only the "couldn't bet" alert
  [rb, mb, sent] = setup(liveEnv); globalThis.fetch = kalshi({ order: new Response('{"error":"bad"}', { status: 400 }) });
  await rb.checkpoints("BTC-USD", cl - 300); assert.equal(sent.length, 2); assert(sent.every(m => /couldn't bet/.test(m.title)));
  // live trading off (paper only), or LIVE_BET_PUSH=off: no push
  for (const env of [{ ...liveEnv, LIVE_TRADING: undefined }, { ...liveEnv, LIVE_BET_PUSH: "off" }]) {
    [rb, mb, sent] = setup(env); globalThis.fetch = kalshi(); await rb.checkpoints("BTC-USD", cl - 300); assert.equal(sent.length, 0); }
  // a push failure leaves the saved order and trading state alone
  [rb, mb] = setup(liveEnv); rb.getSubs = async () => { throw new Error("no storage.list"); }; globalThis.fetch = kalshi();
  await rb.checkpoints("BTC-USD", cl - 300); assert.equal(mb.get("live").orders[0].filled, 4); assert.equal(mb.get("live").lastErr || "", "");
}
console.log("live bet push tests passed");
