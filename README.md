# Selat Options Desk

![predicted-options-all-week-01](https://make.fun/badge/predicted-options-all-week-01.svg)
![rank](https://make.fun/badge/predicted-options-all-week-01/zesty-pika-87/predicted-options-all-week-01-entry/rank.svg)
![reward](https://make.fun/badge/predicted-options-all-week-01/zesty-pika-87/predicted-options-all-week-01-entry/reward.svg)

A defined-risk long-options desk racing the five NYSE sessions of
[predicted-options-all-week-01](https://make.fun/c/predicted-options-all-week-01)
on predicted.gg paper markets: US listed options (Alpaca OPRA) plus Deribit
BTC/ETH options, scored by annualized MPPM at gamma 10 over five daily splits.

## How it trades

- **US side:** an at-the-money debit spread on SPY or QQQ, sent as one atomic
  two-leg combo. The long leg sits near spot, the short leg about 1.3% away
  in the direction of the intraday momentum. The spread form pays far less
  theta and vega than a naked long option, which matters when implied vol is
  falling, while the loss stays capped at the debit paid.
- **Deribit side:** a single long BTC or ETH option, bought only when the 24h
  and 4h moves agree and are large enough to outrun theta and the spread.
- **Never:** a naked short option, an underlying hedge (that fill would break
  the options-only purity gate), or an overnight position. Every structure is
  closed inside the same NYSE session, flat by 15:45 ET.
- **Quotes:** Yahoo's public chain and chart endpoints for the US legs,
  Deribit's public ticker for crypto contracts. An entry needs every leg
  spread at or under 5% of mid, because the venue adds a penalty beyond that
  and refuses beyond 10%. Stale quotes mean no entry; exits always proceed.

## Risk rails

The score punishes variance hard, so the rails matter more than the signal:

- Split day-stop at **-0.8%**: flatten everything and lock out for the rest
  of that split. The lockout is persisted to disk, so a restart cannot clear
  it and re-enter a losing day.
- Bank at **+1.0%** on a split; a trailing guard arms at +0.6% and banks the
  split if it slips back to +0.35%.
- Open premium capped at **3% of equity** in total, **1.2%** per structure.
- Per-structure exits: take profit at **+70%** of premium, cut at **-40%**.
- Entries only 09:45-14:30 ET on race sessions; flat before the close and
  fully flat on the final session. At least one US option fill is seeded in
  the first session so the window is signed on the NYSE split grid.

## Layout

- `main.ts` — sandbox entrypoint; copies `PREDICTED.json` to `/output/`.
- `PREDICTED.json` — bind-by-receipt linking this entry to the fresh
  predicted.gg agent (a resting far-below-touch order that never fills).
- `node/bot.mjs` — the live bot. Tags every race order `mf1.<commit8>.<n>`.
- `node/bind.mjs` — recomputes the bind nonce and writes `PREDICTED.json`.
- `node/bot.test.mjs` — unit tests for the pure risk/signal helpers.

Run it with `CT_API_KEY` and `RACE_COMMIT8` in the environment (never
committed), `DRY_RUN=1` to print intended orders without sending them, and
`ONCE=1` for a single evaluation tick.

Built for [make.fun](https://make.fun/?ref=1aaz13gb).
