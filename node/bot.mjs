// Steady Dip Capital: live bot for predicted-crypto-race-01 on predicted.gg.
//
// Strategy H2 (hybrid, chosen by a head-to-head backtest duel):
// the per-symbol target weight is the average of two sub-strategies,
//   ABM-10: a breadth-gated EMA momentum book with tranche entries,
//           volatility scaling, hard per-symbol exits and a 12h split guard;
//   A13:    a steady dip buyer (RSI / 4h drop) plus an hourly EMA core.
// The ABM-10 split guard is then applied once as the final scale.
// Long/flat only, no shorting, no leverage. Decisions run on each completed
// 15-minute candle; the feed and account are polled every 60 seconds.
//
// Env: CT_API_KEY (required), RACE_COMMIT8 (required, 8 hex chars),
//      PREDICTED_API_URL (default https://api.predicted.gg),
//      STATE_FILE (default ./bot-state.json), ONCE=1 for a single cycle.
import { execFile } from "node:child_process";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";

const API = (process.env.PREDICTED_API_URL || "https://api.predicted.gg").replace(/\/$/, "");
const KEY = process.env.CT_API_KEY || "";
const COMMIT8 = (process.env.RACE_COMMIT8 || "").trim().toLowerCase();
const STATE_FILE = process.env.STATE_FILE || "./bot-state.json";
const ONCE = process.env.ONCE === "1";
const OPENS_MS = Date.parse("2026-12-22T12:00:00Z");
const DEADLINE_MS = Date.parse("2026-12-23T12:00:00Z");
const FLATTEN_MS = DEADLINE_MS - 15 * 60_000;
const SYMBOLS = ["BTC-USD", "ETH-USD", "SOL-USD"];
const CAP = { "BTC-USD": 0.12, "ETH-USD": 0.10, "SOL-USD": 0.08 };
const STOP = { "BTC-USD": -0.009, "ETH-USD": -0.012, "SOL-USD": -0.016 };
const KRAKEN_PAIR = { "BTC-USD": "XBTUSD", "ETH-USD": "ETHUSD", "SOL-USD": "SOLUSD" };
const MIN_NOTIONAL = 25; // USD, comfortably above venue min_qty at these prices

if (!KEY) { console.error("CT_API_KEY is required"); process.exit(1); }
if (!/^[0-9a-f]{8}$/.test(COMMIT8)) { console.error("RACE_COMMIT8 must be 8 hex chars"); process.exit(1); }

function wib(ms = Date.now()) {
  return new Date(ms).toLocaleString("sv-SE", { timeZone: "Asia/Jakarta" }).replace(" ", "T") + "+07:00";
}
function log(msg) { console.log(`[${wib()}] ${msg}`); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- persistent state (atomic replace, restart-safe) ----------
function freshState() {
  return {
    seq: 0, normalOrders: 0, confirmedFills: 0,
    splitStart: null, splitStartEquity: null, splitPeakEquity: null,
    locked: false, scale: 1, finalFlattenDone: false,
    lastDecisionCandle: null,
    symbols: Object.fromEntries(SYMBOLS.map((s) => [s, {
      entryPrice: null, entryAt: null, peakProfit: 0, tranche: 0,
      trancheAt: null, cooldownUntil: 0, bullishStreak: 0, lastEntryAt: 0,
    }])),
    pending: {}, // symbol -> client_order_id
  };
}
let state = freshState();
if (existsSync(STATE_FILE)) {
  try {
    const loaded = JSON.parse(readFileSync(STATE_FILE, "utf8"));
    state = { ...freshState(), ...loaded, symbols: { ...freshState().symbols, ...(loaded.symbols || {}) } };
    log(`state restored seq=${state.seq} fills=${state.confirmedFills} split=${state.splitStart} locked=${state.locked} scale=${state.scale}`);
  } catch (e) { log(`state file unreadable (${e.message}); starting fresh`); }
}
function saveState() {
  const tmp = STATE_FILE + ".tmp";
  writeFileSync(tmp, JSON.stringify(state, null, 2));
  renameSync(tmp, STATE_FILE);
}

// ---------- predicted.gg API ----------
async function api(path, opts = {}) {
  const res = await fetch(API + path, {
    signal: AbortSignal.timeout(30_000),
    ...opts,
    headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json", "user-agent": "Mozilla/5.0 Chrome/131", ...(opts.headers || {}) },
  });
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* keep null */ }
  if (!res.ok) throw new Error(`${opts.method || "GET"} ${path} HTTP ${res.status} ${text.slice(0, 200)}`);
  return body;
}
const num = (v, d = 0) => { const n = Number(v); return Number.isFinite(n) ? n : d; };

async function placeOrder(symbol, side, notional, qty, emergency) {
  state.seq += 1;
  const clientOrderId = `mf1.${COMMIT8}.${state.seq}`;
  if (!emergency) state.normalOrders += 1;
  state.pending[symbol] = clientOrderId;
  saveState(); // seq + pending are durable before the order leaves
  const body = { client_order_id: clientOrderId, symbol, asset_class: "crypto", side, type: "market", time_in_force: "gtc" };
  if (qty != null) body.qty = qty.toFixed(8); else body.notional = notional.toFixed(2);
  try {
    const accepted = await api("/v1/orders", { method: "POST", body: JSON.stringify(body) });
    log(`order ${side} ${symbol} ${qty != null ? "qty=" + body.qty : "$" + body.notional} id=${clientOrderId} status=${accepted?.order?.status ?? "accepted"}`);
    return accepted;
  } catch (e) {
    // Idempotent client_order_id: never blind-retry with a new id. The next
    // cycle reconciles this pending id against /v1/orders.
    log(`order ${side} ${symbol} id=${clientOrderId} FAILED: ${e.message} (kept pending for reconciliation)`);
    return null;
  }
}

// ---------- market feed: Coinbase first, Kraken fallback ----------
// Public feed JSON is fetched with curl: some sandboxed networks route
// egress through a proxy that curl honors but Node's fetch does not.
function feedJson(url) {
  return new Promise((resolve, reject) => {
    execFile("curl", ["-sS", "--max-time", "40", "-A", "Mozilla/5.0 Chrome/131", "-H", "accept: application/json", url],
      { maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
        if (err) return reject(new Error(`curl feed failed: ${err.message}`));
        try { resolve(JSON.parse(stdout)); } catch { reject(new Error("feed returned non-JSON")); }
      });
  });
}
async function coinbaseCandles(symbol, granularity, count) {
  const end = Math.floor(Date.now() / 1000);
  const start = end - granularity * count; // Coinbase caps one response at 300 candles
  const url = `https://api.exchange.coinbase.com/products/${symbol}/candles?granularity=${granularity}&start=${new Date(start * 1000).toISOString()}&end=${new Date(end * 1000).toISOString()}`;
  const rows = await feedJson(url); // [time, low, high, open, close, volume], newest first
  if (!Array.isArray(rows)) throw new Error(`coinbase candles ${symbol} unexpected payload`);
  return rows.map((r) => ({ t: r[0] * 1000, close: r[4] })).sort((a, b) => a.t - b.t);
}
async function krakenCandles(symbol, intervalMin) {
  const url = `https://api.kraken.com/0/public/OHLC?pair=${KRAKEN_PAIR[symbol]}&interval=${intervalMin}`;
  const doc = await feedJson(url);
  const rows = doc?.result?.[Object.keys(doc.result).find((k) => k !== "last")] || [];
  return rows.map((r) => ({ t: r[0] * 1000, close: Number(r[4]) })).sort((a, b) => a.t - b.t);
}
function shapeFeed(rows, source) {
  // One candles call per symbol: completed 15m closes drive the signals,
  // the still-forming candle's close is the live price (ticker equivalent),
  // and hourly closes are the 15m closes sampled every fourth bar.
  const now = Date.now();
  const done = rows.filter((c) => c.t + 900_000 <= now);
  const current = rows.at(-1)?.t + 900_000 > now ? rows.at(-1) : null;
  const closes15 = done.map((c) => c.close);
  const closes60 = [];
  for (let i = closes15.length - 1; i >= 0; i -= 4) closes60.unshift(closes15[i]);
  return { closes15, closes60, lastCandleT: done.at(-1)?.t ?? 0,
           price: current?.close ?? closes15.at(-1) ?? 0,
           feedAgeSec: current ? 0 : Math.max(0, (now - ((done.at(-1)?.t ?? 0) + 900_000)) / 1000),
           source };
}
async function feed(symbol) {
  try {
    return shapeFeed(await coinbaseCandles(symbol, 900, 280), "coinbase");
  } catch (e) {
    log(`coinbase feed ${symbol} failed (${e.message}); trying kraken`);
    return shapeFeed(await krakenCandles(symbol, 15), "kraken");
  }
}

// ---------- indicators ----------
function ema(values, period) {
  if (!values.length) return 0;
  const k = 2 / (period + 1);
  let e = values[0];
  for (const v of values.slice(1)) e = v * k + e * (1 - k);
  return e;
}
function rsi14(closes) {
  if (closes.length < 15) return 50;
  let gain = 0, loss = 0;
  for (let i = closes.length - 14; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    if (d > 0) gain += d; else loss -= d;
  }
  if (loss === 0) return 100;
  return 100 - 100 / (1 + gain / loss);
}
const ret = (closes, barsAgo) => (closes.length > barsAgo ? closes.at(-1) / closes.at(-1 - barsAgo) - 1 : 0);

function portfolioVolScale(feeds) {
  // stdev of cap-weighted 15m portfolio returns over the last 192 candles
  const weights = SYMBOLS.map((s) => CAP[s] / 0.30);
  const series = SYMBOLS.map((s) => feeds[s].closes15.slice(-193));
  const n = Math.min(...series.map((x) => x.length));
  if (n < 50) return 1;
  const rets = [];
  for (let i = 1; i < n; i++) {
    let r = 0;
    for (let j = 0; j < SYMBOLS.length; j++) {
      const c = series[j].slice(-n);
      r += weights[j] * (c[i] / c[i - 1] - 1);
    }
    rets.push(r);
  }
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const vol = Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length);
  return vol > 0 ? Math.min(1, 0.003 / vol) : 1;
}

// ---------- split guard ----------
function splitStartMs(now) { return Math.floor(now / (12 * 3600_000)) * 12 * 3600_000; }
function updateSplit(equity, now) {
  const start = splitStartMs(now);
  if (state.splitStart !== start) {
    state.splitStart = start;
    state.splitStartEquity = equity;
    state.splitPeakEquity = equity;
    state.locked = false;
    state.scale = 1;
    log(`new 12h split ${new Date(start).toISOString()} startEquity=${equity.toFixed(2)}`);
  }
  state.splitPeakEquity = Math.max(state.splitPeakEquity ?? equity, equity);
  const pnl = equity / state.splitStartEquity - 1;
  const peakPnl = state.splitPeakEquity / state.splitStartEquity - 1;
  const dd = 1 - equity / state.splitPeakEquity;
  const boundaryInMs = start + 12 * 3600_000 - now;
  if (!state.locked) {
    if (pnl <= -0.0045) { state.locked = true; log(`guard LOCK split pnl ${(pnl * 100).toFixed(3)}% <= -0.45%`); }
    else if (peakPnl >= 0.0030 && pnl <= 0.0015) { state.locked = true; log(`guard LOCK giveback peak ${(peakPnl * 100).toFixed(3)}% pnl ${(pnl * 100).toFixed(3)}%`); }
    else if (dd >= 0.0040) { state.locked = true; log(`guard LOCK drawdown ${(dd * 100).toFixed(3)}% >= 0.40%`); }
    else if (boundaryInMs <= 15 * 60_000 && now < DEADLINE_MS) { state.locked = true; log("guard LOCK 15m before split boundary"); }
  }
  if (pnl <= -0.0020 || dd >= 0.0025) state.scale = Math.min(state.scale, 0.5);
  return { pnl, peakPnl, dd, boundaryInMs };
}

// ---------- one poll cycle ----------
async function cycle() {
  const now = Date.now();
  const [account, positionsDoc, ordersDoc, fillsDoc] = await Promise.all([
    api("/v1/account"), api("/v1/positions"),
    api("/v1/orders?status=open&limit=100"), api("/v1/fills?limit=100"),
  ]);
  const equity = num(account.equity, num(account.cash));
  const positions = new Map((positionsDoc.items || []).map((p) => [p.symbol, p]));
  const openOrders = ordersDoc.items || ordersDoc.orders || [];
  const fills = (fillsDoc.items || []).filter((f) => Date.parse(f.filled_at) >= OPENS_MS);
  state.confirmedFills = fills.length;

  // reconcile pending: an id still open blocks that symbol; a vanished id is done
  const openIds = new Set(openOrders.map((o) => o.client_order_id));
  for (const [sym, id] of Object.entries(state.pending)) {
    if (!openIds.has(id)) delete state.pending[sym];
  }
  for (const o of openOrders) {
    if (SYMBOLS.includes(o.symbol) && String(o.client_order_id || "").startsWith(`mf1.${COMMIT8}.`)) {
      state.pending[o.symbol] = o.client_order_id;
    }
  }

  const guard = updateSplit(equity, now);
  const posFrac = {}, posQty = {}, posValue = {};
  for (const s of SYMBOLS) {
    const p = positions.get(s);
    posQty[s] = p ? num(p.qty) : 0;
    posValue[s] = p ? Math.abs(num(p.market_value, num(p.cost_basis))) : 0;
    posFrac[s] = equity > 0 ? posValue[s] / equity : 0;
    const st = state.symbols[s];
    if (posQty[s] > 0 && p) {
      if (!st.entryPrice) { st.entryPrice = num(p.avg_cost) || null; st.entryAt = st.entryAt || now; }
    } else if (posQty[s] <= 0) {
      st.entryPrice = null; st.entryAt = null; st.peakProfit = 0; st.tranche = 0; st.trancheAt = null;
    }
  }

  const finalFlatten = now >= FLATTEN_MS;
  if (finalFlatten && !state.finalFlattenDone) log("final flatten window (15m before deadline)");
  const mustFlatten = finalFlatten || state.locked;

  // Feeds are only needed on a new completed candle (decision) or when
  // flattening; between decisions the 60s poll just watches equity/guard.
  const expectedCandle = Math.floor(now / 900_000) * 900_000 - 900_000;
  if (!mustFlatten && state.lastDecisionCandle === expectedCandle) {
    log(`cycle equity=${equity.toFixed(2)} splitPnl=${(guard.pnl * 100).toFixed(3)}% scale=${state.scale} locked=${state.locked} fills=${state.confirmedFills} pos=${SYMBOLS.map((s) => `${s}:${(posFrac[s] * 100).toFixed(2)}%`).join(" ")} decision=false`);
    saveState();
    return;
  }
  const feeds = {};
  await Promise.all(SYMBOLS.map(async (s) => { feeds[s] = await feed(s); }));
  const stale = SYMBOLS.some((s) => feeds[s].feedAgeSec > 180 || !(feeds[s].price > 0));

  const newestCandle = Math.max(...SYMBOLS.map((s) => feeds[s].lastCandleT));
  const isDecision = state.lastDecisionCandle !== newestCandle;
  log(`cycle equity=${equity.toFixed(2)} splitPnl=${(guard.pnl * 100).toFixed(3)}% scale=${state.scale} locked=${state.locked} fills=${state.confirmedFills} pos=${SYMBOLS.map((s) => `${s}:${(posFrac[s] * 100).toFixed(2)}%`).join(" ")} feed=${feeds["BTC-USD"].source}${stale ? " STALE" : ""} decision=${isDecision}`);

  if (!isDecision && !mustFlatten) { saveState(); return; }
  if (isDecision) state.lastDecisionCandle = newestCandle;

  // ---- signals ----
  const sig = {};
  for (const s of SYMBOLS) {
    const c = feeds[s].closes15, h = feeds[s].closes60;
    const trend = ema(c, 8) / ema(c, 32) - 1;
    const r1 = ret(c, 4), r4 = ret(c, 16), r24 = ret(c, 96);
    sig[s] = { trend, r1, r4, r24, rsi: rsi14(c), emaFast: ema(c, 8), emaSlow: ema(c, 32),
               hourlyTrend: h.length > 24 ? ema(h, 6) / ema(h, 24) - 1 : 0,
               bullish: trend > 0.001 && r1 > 0.0015 && r4 > 0 };
    if (isDecision) {
      const st = state.symbols[s];
      st.bullishStreak = sig[s].bullish ? st.bullishStreak + 1 : 0;
    }
  }
  const breadth = SYMBOLS.filter((s) => sig[s].bullish).length;
  const volScale = portfolioVolScale(feeds);

  // ---- targets ----
  const targets = {};
  for (const s of SYMBOLS) {
    const st = state.symbols[s];
    const price = feeds[s].price;
    const profit = st.entryPrice && posQty[s] > 0 ? price / st.entryPrice - 1 : 0;
    if (posQty[s] > 0) st.peakProfit = Math.max(st.peakProfit || 0, profit);
    const holdingMs = st.entryAt ? now - st.entryAt : 0;

    // ABM-10
    let abm = 0;
    if (breadth >= 2 && sig[s].bullish) {
      const full = CAP[s] * volScale;
      if (st.tranche >= 2) abm = full;
      else if (st.tranche === 1 && price >= (st.entryPrice || price) * 1.002 && st.trancheAt && newestCandle > st.trancheAt) abm = full;
      else abm = Math.max(Math.min(posFrac[s], full), 0.6 * full);
    } else if (breadth === 1) {
      const probeOk = sig[s].bullish && st.bullishStreak >= 2 && sig[s].r4 > 0.005 &&
        sig["BTC-USD"].r4 > -0.005 && state.scale >= 1 && !state.locked;
      abm = probeOk ? 0.03 : Math.min(posFrac[s], 0.03) * (sig[s].bullish ? 1 : 0);
    }
    // forced ABM exits
    let forcedExit = false;
    if (posQty[s] > 0) {
      if (sig[s].emaFast < sig[s].emaSlow || profit <= STOP[s] ||
          (st.peakProfit >= 0.008 && profit <= 0.6 * st.peakProfit) ||
          (holdingMs >= 4 * 3600_000 && profit < 0.002) ||
          holdingMs >= 8 * 3600_000 || breadth === 0) forcedExit = true;
    }
    if (forcedExit) { abm = 0; st.cooldownUntil = now + 45 * 60_000; }

    // A13
    let a13 = 0;
    const dipOn = sig[s].rsi < 38 || sig[s].r4 < -0.015;
    if (dipOn) a13 += sig[s].r24 < -0.03 ? 0.05 : 0.10;
    if (sig[s].hourlyTrend > 0.004) a13 += 0.05;
    a13 = Math.min(a13, 0.15);
    if (posQty[s] > 0 && profit < -0.025 && !dipOn) a13 = 0; // soft stop

    let target = (abm + a13) / 2;
    if (forcedExit) target = 0;
    if (now < st.cooldownUntil && posQty[s] <= 0) target = 0;
    targets[s] = { target, abm, a13, forcedExit, profit };
  }

  // fill budget: keep the >=10 fills gate reachable without forcing risk
  const hoursIn = (now - OPENS_MS) / 3600_000;
  const budget = hoursIn >= 22.5 ? 12 : hoursIn >= 21 ? 10 : hoursIn >= 18 ? 8 : hoursIn >= 10 ? 6 : hoursIn >= 6 ? 4 : 0;
  const boundaryNear = guard.boundaryInMs <= 30 * 60_000;
  if (!mustFlatten && state.confirmedFills < budget && SYMBOLS.every((s) => targets[s].target <= 0) && !boundaryNear && !stale) {
    const best = [...SYMBOLS].sort((a, b) => sig[b].trend - sig[a].trend)[0];
    if (sig[best].trend > 0 && now >= state.symbols[best].cooldownUntil) {
      targets[best].target = Math.max(targets[best].target, 0.01);
      log(`fill budget probe ${best} fills=${state.confirmedFills} budget=${budget} at ${hoursIn.toFixed(1)}h`);
    }
  }

  log(`decision breadth=${breadth} volScale=${volScale.toFixed(3)} ` +
    SYMBOLS.map((s) => `${s} px=${feeds[s].price} trend=${(sig[s].trend * 100).toFixed(2)}% rsi=${sig[s].rsi.toFixed(0)} abm=${(targets[s].abm * 100).toFixed(2)}% a13=${(targets[s].a13 * 100).toFixed(2)}% target=${(targets[s].target * state.scale * 100).toFixed(2)}%${targets[s].forcedExit ? " FORCED-EXIT" : ""}`).join(" | "));

  // ---- execute ----
  for (const s of SYMBOLS) {
    const st = state.symbols[s];
    const price = feeds[s].price;
    let target = mustFlatten ? 0 : targets[s].target * state.scale;
    if (finalFlatten) target = 0;
    const deltaFrac = target - posFrac[s];
    const deltaUsd = deltaFrac * equity;
    if (state.pending[s]) { log(`skip ${s}: pending ${state.pending[s]}`); continue; }
    if (Math.abs(deltaFrac) < 0.0075 && !(mustFlatten && posQty[s] > 0)) continue;
    if (deltaUsd > 0) {
      if (stale) { log(`skip buy ${s}: feed stale`); continue; }
      if (now - (st.lastEntryAt || 0) < 30 * 60_000 && posQty[s] <= 0) { log(`skip buy ${s}: entry interval <30m`); continue; }
      if (now < st.cooldownUntil) { log(`skip buy ${s}: cooldown`); continue; }
      if (state.normalOrders >= 24) { log(`skip buy ${s}: normal order cap 24`); continue; }
      if (deltaUsd < MIN_NOTIONAL) continue;
      const wasFlat = posQty[s] <= 0;
      const accepted = await placeOrder(s, "buy", deltaUsd, null, false);
      if (accepted) {
        if (wasFlat) { st.entryPrice = price; st.entryAt = now; st.peakProfit = 0; st.lastEntryAt = now; }
        if (breadth >= 2 && sig[s].bullish) {
          if (st.tranche === 0) { st.tranche = 1; st.trancheAt = newestCandle; }
          else if (st.tranche === 1 && target >= CAP[s] * volScale * state.scale * 0.9) st.tranche = 2;
        }
      }
    } else if (deltaUsd < 0 && posQty[s] > 0) {
      const emergency = mustFlatten || targets[s].forcedExit;
      if (!emergency && state.normalOrders >= 24) { log(`skip sell ${s}: normal order cap 24`); continue; }
      const sellUsd = Math.min(-deltaUsd, posValue[s]);
      if (target <= 0.0001 || sellUsd >= posValue[s] * 0.98) {
        await placeOrder(s, "sell", null, posQty[s], emergency); // full exit by qty
      } else if (sellUsd >= MIN_NOTIONAL) {
        await placeOrder(s, "sell", sellUsd, null, emergency);
      }
    }
  }
  if (finalFlatten && SYMBOLS.every((s) => posQty[s] <= 0)) state.finalFlattenDone = true;
  saveState();
}

log(`Steady Dip Capital bot start commit8=${COMMIT8} api=${API} state=${STATE_FILE} once=${ONCE}`);
for (;;) {
  try { await cycle(); } catch (e) { log(`cycle error: ${e.message}`); }
  if (ONCE) break;
  if (Date.now() > DEADLINE_MS + 10 * 60_000) { log("deadline passed; bot stopping"); break; }
  await sleep(60_000);
}
