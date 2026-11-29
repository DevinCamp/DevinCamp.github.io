// Strategy gates (the 7 tests), paper risk rules (daily loss, 3-loss stop), drift alarm, the live loss-streak stop,
// and the relay wiring: held bets recorded but left out of P&L, nearby-setting shadows, drift pause/resume. Offline.
import fs from "fs"; import os from "os"; import path from "path"; import assert from "assert"; import crypto from "crypto";
const src = fs.readFileSync(new URL("../src/index.js", import.meta.url), "utf8").replace(/^import .*$/m, "class DurableObject {}");
const f = path.join(os.tmpdir(), "relay_mod_gates.mjs"); fs.writeFileSync(f, src);
const M = await import(f);
const { strategyGates, driftCheck, shieldCheck, betPnls, mcLow, baselines, gateLine, variantKey, MODEL_STRAT, CANDLE_STRATS, liveGate, taken, Relay } = M;

// a bet at 50c: win pays ~ +$23.6, loss ~ −$25 at $25 flat
const day0 = Date.UTC(2026, 10, 1) / 1000;
const bet = (i, won, o = {}) => ({ close: day0 + i * 900, t: 300, side: "yes", price: 0.5, fee: 0.0175, bid: 0.48, ask: 0.49, depth: 1000, out: won ? "up" : "down", ...o });
const mk = (n, winEvery) => Array.from({ length: n }, (_, i) => bet(i, i % winEvery !== 0));   // winEvery 3 → wins 2 of 3

// ---- building blocks
assert.equal(betPnls([bet(0, true), bet(1, false)]).length, 2);
assert(betPnls([bet(0, true)], 2)[0] < betPnls([bet(0, true)])[0], "doubled costs pay less");
assert.equal(mcLow([1, 1, 1], 10), 10, "no spread: worst 5% equals the total");
assert(mcLow([-25, 23], 100) < 0, "a coin flip can lose");
const bl = baselines([bet(0, true), bet(1, false)]);
assert.equal(bl.n, 2); assert(bl.coin < 0, "random side loses the fee and spread on average");

// ---- gates: a strong record passes all 7 once nearby settings agree
const S = { reason: "slow traders", vary: [{ n: 2 }, { n: 4 }] };
const good = mk(120, 3);
let G = strategyGates(S, good, [{ params: { n: 2 }, bets: mk(40, 3) }, { params: { n: 4 }, bets: mk(40, 4) }]);
assert.equal(G.status, "passes", JSON.stringify(G.gates.filter(g => g.pass !== true)));
assert.equal(G.passed, 7);
// a neighbour that loses = no cliff test fails
G = strategyGates(S, good, [{ params: { n: 2 }, bets: mk(40, 3) }, { params: { n: 4 }, bets: mk(40, 2).map(b => ({ ...b, out: "down" })) }]);
assert.equal(G.gates[3].pass, false); assert.equal(G.status, "fails");
// neighbours with too few bets: waiting, not failing
G = strategyGates(S, good, [{ params: { n: 2 }, bets: mk(10, 3) }, { params: { n: 4 }, bets: mk(40, 3) }]);
assert.equal(G.gates[3].pass, null); assert.equal(G.status, "testing");
// a losing record fails costs, out-of-sample, luck and baseline
const bad = Array.from({ length: 120 }, (_, i) => bet(i, i % 3 === 0));
G = strategyGates(S, bad, []);
for (const i of [1, 2, 4]) assert.equal(G.gates[i].pass, false, "gate " + (i + 1));
assert.equal(G.status, "fails");
// too few bets: nothing judged yet except the written reason; sample gate waits
G = strategyGates(S, mk(10, 3), []);
assert.equal(G.passed, 1); assert.equal(G.failed, 0); assert.equal(G.status, "testing"); assert.match(G.gates[6].detail, /10 of 100/);
assert.equal(strategyGates({}, mk(10, 3)).gates[0].pass, false, "no written reason fails gate 1");
// a thin edge that 2x costs wipes out: 1 loss in 2 at 50c... make it barely positive
const thin = Array.from({ length: 200 }, (_, i) => bet(i, i % 100 < 52));
G = strategyGates(S, thin, []);
assert(betPnls(thin).reduce((a, b) => a + b) > 0); assert.equal(G.gates[1].pass, false, "barely profitable: dies at double costs");
// every strategy has a written reason and two nearby settings
for (const [n, s] of Object.entries({ ...CANDLE_STRATS, model: MODEL_STRAT })) { assert(s.reason, n); assert.equal(s.vary.length, 2, n); }
assert.equal(variantKey("hammer", { wick: 1.5 }), "cpaper:hammer~wick=1.5");
// nearby settings really change the pattern
const C = (o, h, l, c) => ({ t: 0, o, h, l, c });
assert.equal(CANDLE_STRATS.momentum.fn([C(1, 3, 1, 2), C(2, 4, 2, 3)], { n: 2 }).dir, 1);
assert.equal(CANDLE_STRATS.momentum.fn([C(1, 3, 1, 2), C(2, 4, 2, 3)]), null);

// ---- drift alarm
assert.equal(driftCheck(mk(50, 3)).ready, false, "needs 60 settled bets");
const steady = mk(80, 3);
let D = driftCheck(steady); assert(D.ready && !D.paused, JSON.stringify(D));
const slump = [...mk(60, 3), ...Array.from({ length: 20 }, (_, i) => bet(60 + i, false))];
D = driftCheck(slump); assert(D.paused, "20 straight losses after a 2-in-3 record"); assert(D.recent < D.floor);

// ---- paper shield
const now = day0 + 50 * 900, dayOf = s => new Date(s * 1000).toISOString().slice(0, 10);
const today = [bet(40, true), bet(41, false), bet(42, false), bet(43, false)].map(b => ({ ...b, close: now - 3600 + (b.close - day0 - 40 * 900) }));
assert.equal(dayOf(today[0].close), dayOf(now));
assert.match(shieldCheck(today, now), /3 losses in a row/);
assert.equal(shieldCheck(today.slice(0, 3), now), null, "only 2 in a row");
assert.equal(shieldCheck(today.map(b => ({ ...b, held: "x" })), now), null, "held bets don't count as traded");
assert.equal(shieldCheck(today, now + 86400), null, "new UTC day: back on");
const big = [bet(1, false), bet(2, true), bet(3, false), bet(4, false), bet(5, true, { held: "x" }), bet(6, false), bet(7, false)].map((b, i) => ({ ...b, close: now - 7000 + i * 900 }));
assert.match(shieldCheck(big, now, null, { streak: 0 }), /daily loss limit/, "5 losses and a win at 50c: about −$101 as traded");
assert.match(shieldCheck([], now, { paused: true, recent: -400, floor: -150 }), /drift alarm/);

// ---- live loss streak + drift
const cfg = { on: true, hasKey: true, budget: 25, maxStake: 0.1, dailyLoss: 0.2, floor: 10, maxOrdersDay: 30, lossStreak: 3 };
const nowMs = Date.now(), nS = Math.floor(nowMs / 1000) - 60;
const lo = i => ({ close: nS - i * 900, out: "down", won: false, pnl: -0.9, filled: 1, at: nS - i * 900 - 300 });
const sameDay = [0, 1, 2].every(i => new Date((nS - i * 900) * 1000).toISOString().slice(0, 10) === new Date(nowMs).toISOString().slice(0, 10));
if (sameDay) {
  assert.match(liveGate({ orders: [lo(0), lo(1), lo(2)] }, cfg, nowMs), /3 real-money losses in a row/);
  assert.equal(liveGate({ orders: [lo(0), lo(1), lo(2)] }, { ...cfg, lossStreak: 0 }, nowMs), null, "LIVE_LOSS_STREAK=0 turns it off");
  assert.equal(liveGate({ orders: [lo(0), { ...lo(1), out: "up", won: true, pnl: 0.5 }, lo(2)] }, cfg, nowMs), null);
}
assert.match(liveGate({ orders: [] }, cfg, nowMs, { paused: true, recent: -300, floor: -120 }), /drift alarm/);
assert.equal(liveGate({ orders: [] }, cfg, nowMs, { paused: false }), null);

// ---- relay wiring: a held candle bet is stored, logged as SHIELD, left out of P&L, and drift pauses live
const store = new Map(), ctx = { storage: { get: async k => store.get(k), put: async (k, v) => { store.set(k, typeof v === "object" ? JSON.parse(JSON.stringify(v)) : v); }, delete: async k => store.delete(k), list: async () => new Map() },
  getWebSockets: () => [], acceptWebSocket() {} };
const R = Object.create(Relay.prototype); R.ctx = ctx; R.env = { RELAY_CODE: "c" }; R.hist = new Map(); R.getSubs = async () => new Map(); R.push = async () => ({ ok: true, status: 201 });
const tNow = Math.floor(Date.now() / 1000), cl = Math.ceil(tNow / 900) * 900;
const lost = [1, 2, 3].map(i => ({ ...bet(0, false), close: cl - i * 900 }));
if (lost.every(b => dayOf(b.close) === dayOf(tNow))) {
  store.set("cpaper:momentum", lost);
  const r = { sig: { dir: 1, why: "3 green" }, p: 0.6, d: { side: "yes", price: 0.5, fee: 0.0175, q: 0.6, edge: 0.08, kelly: 0.05, depth: 100 } };
  const cb = await R.candleBet("momentum", cl, 300, r, { bid: 0.48, ask: 0.49 });
  assert.match(cb.held, /3 losses in a row/);
  assert.match(store.get("cpaper:momentum").at(-1).held, /3 losses/);
  store.get("cpaper:momentum").at(-1).out = "up";
  const rep = await R.candleReport(), mo = rep.find(x => x.name === "momentum");
  assert.equal(mo.bets, 3, "the held winner isn't counted as traded"); assert.equal(mo.signals, 4); assert.equal(mo.heldBets, 1); assert(mo.heldPnl > 0);
  assert(mo.gates && mo.gates.gates.length === 7);
  assert.equal(rep[0].name, "model"); assert(rep[0].baseline);
}
// drift: a slump in the model record pauses it, logs DRIFT, and the live bot holds
store.set("paper3:BTC-USD", slump);
await R.driftTick(["model"]);
assert.equal(store.get("drift").model.paused, true);
assert(store.get("desklog").some(e => e.kind === "DRIFT" && /paused/.test(e.what)));
assert.match(liveGate({ orders: [] }, cfg, Date.now(), await R.driftOf("model")), /drift alarm/);
store.set("paper3:BTC-USD", [...slump, ...mk(30, 1000).map((b, i) => ({ ...b, close: slump.at(-1).close + (i + 1) * 900 }))]);
await R.driftTick(["model"]);
assert.equal(store.get("drift").model.paused, false);
assert(store.get("desklog").some(e => e.kind === "DRIFT" && /resumed/.test(e.what)));
// nearby settings are settled with the rest
assert(R.paperKeys().includes("cpaper:model~minEdge=0.02") && R.paperKeys().includes("cpaper:fade~mult=3"));
// the daily line
assert.match(gateLine([{ label: "a", gates: { status: "testing", passed: 3 } }, { label: "b", gates: { status: "fails", passed: 1 }, drift: { paused: true } }]), /none pass all 7 yet \(best a 3\/7\) · Drift-paused: b/);
assert.equal(taken([{ held: "x" }, {}]).length, 1);
console.log("gates ok");
