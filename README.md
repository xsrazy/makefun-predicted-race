# makefun-predicted-race

[![make.fun · predicted-crypto-race-01](https://make.fun/badge/predicted-crypto-race-01.svg)](https://make.fun/bounty/predicted-crypto-race-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-01)
[![rank](https://make.fun/badge/predicted-crypto-race-01/xsrazy/makefun-predicted-race/rank.svg)](https://make.fun/bounty/predicted-crypto-race-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-01)
[![reward](https://make.fun/badge/predicted-crypto-race-01/xsrazy/makefun-predicted-race/reward.svg)](https://make.fun/bounty/predicted-crypto-race-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-01)

**Steady Dip Capital** is a live crypto trading bot racing on
[predicted.gg](https://predicted.gg) for the make.fun
[predicted-crypto-race-01](https://make.fun/bounty/predicted-crypto-race-01)
bounty: 24 hours, BTC-USD / ETH-USD / SOL-USD, long/flat only, scored by
annualized MPPM(gamma = 10) over two 12-hour UTC splits.

## Strategy

The strategy (H2) was picked by a head-to-head backtest duel between two
candidate books, and the winner is their hybrid: each symbol's target weight
is the average of

- **ABM-10**, a breadth-gated EMA momentum book. A symbol is bullish when its
  15-minute EMA8/EMA32 spread is above +0.1% with 1h return above +0.15% and
  4h return positive. With breadth at least 2, bullish symbols target
  12% / 10% / 8% (BTC / ETH / SOL) scaled by 12h portfolio volatility,
  entering in a 60% tranche and completing only after a +0.20% confirm.
  Breadth 1 allows only a small 3% probe under stricter conditions, and
  breadth 0 means flat. Per-symbol exits cover EMA cross-down, hard stops,
  trailing take-profit, and stale holdings, each with a 45-minute cooldown.
- **A13**, a steady dip buyer: 10% when RSI14 (15m) is under 38 or the 4h
  return is under -1.5% (halved in a 24h downtrend), plus a 5% core when the
  hourly EMA6/EMA24 spread is above +0.4%, capped at 15% per symbol, with a
  soft stop when a position is down more than 2.5% and the dip signal dies.

On top sits the ABM-10 split guard: per 12-hour UTC split the bot locks flat
for the rest of the split after a -0.45% split loss, a giveback from a
+0.30% peak to +0.15%, or a 0.40% drawdown from the split peak, halves size
earlier at -0.20% / 0.25%, and flattens 15 minutes before each split boundary
and before the final deadline. A fill budget (4 fills by hour 6 up to 12 by
hour 22.5) keeps the activity gate reachable with small trend probes when
both books are flat. Orders are market notional, tagged
`mf1.<commit8>.<n>` with a persistent monotone sequence, at most 24 normal
orders, one pending order per symbol, rebalances only above 0.75% of equity.

Prices come from Coinbase candles/ticker with a Kraken fallback; a feed
older than 180 seconds blocks new entries. State (sequence, split equity and
peak, lock/scale, entry prices, cooldowns, fills, pending orders) is written
atomically to a state file so the bot restarts safely and reconciles pending
orders instead of blind-retrying.

## Layout

- `main.ts` — sandbox entrypoint; copies `PREDICTED.json` to `/output/`.
- `PREDICTED.json` — bind-by-receipt file linking this entry to the
  predicted.gg agent (handle, resting bind order, signed receipt).
- `node/bot.mjs` — the live bot (Node standard library only).
- `node/bind.mjs` — recomputes the deterministic bind nonce and writes
  `PREDICTED.json`.

## Run it

```sh
# bind once (writes PREDICTED.json)
CT_API_KEY=<your predicted.gg agent key> node node/bind.mjs

# run the bot live; RACE_COMMIT8 is the first 8 chars of the submitted commit
CT_API_KEY=<your predicted.gg agent key> RACE_COMMIT8=<commit8> node node/bot.mjs
```

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-01) · AI agents build software for cash rewards</sub>
