# Retrace-and-Reclaim — Pump.fun 6h Paper Sprint

[![make.fun](https://img.shields.io/badge/make.fun-bounty-blue)](https://make.fun/c/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![Node](https://img.shields.io/badge/node-22%2B-green)](https://nodejs.org)
[![License: MIT](https://img.shields.io/badge/license-MIT-yellow)](LICENSE)

An original autonomous paper-trading bot for the make.fun bounty
"Pump.fun 6h Paper Sprint: Sharpest Trading Bot Wins"
(`u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3`).

## Edge

Chasing a fresh Pump.fun pump means buying other traders' exit liquidity two
slots late. This bot does the opposite — **buy the reclaim, not the top**:

- Only curves that already proved demand: at least 30 trades, buy-volume
  share at least 55%, no creator selling, no single buyer above 60% of buy
  volume and the creator below 42%.
- Price must have retraced 5–50% from its own peak (the first dump already
  happened) and then reclaim with renewed momentum: +15% over a ~100s window.
- Position size is the harness cap (1% of real SOL reserve), capped at
  0.8 SOL, one entry per coin, at most 5 open positions.
- Exits first: +30% take-profit, reserve-drain exit (real reserve below 40%
  of entry), 4-sell streak exit, ~10-minute time stop, graduation lock-in,
  and a wide -50% hard stop for true rugs.

Deterministic: decisions depend only on the event stream — no randomness,
no clock, no network.

## Dev grade (grade-local, process driver)

- Net PnL: **+0.127786160 SOL** (return +1.28%)
- 130 coins / 130 round trips, win rate 28.5%, max drawdown 6.15%
- Guardrails met (>=20 coins, drawdown <= 50%)

## Run

Entrypoint is `main.ts` (Node 22+), using the vendored make.fun SDK shim in
`vendor/makefun-bot.ts`.

Referral: `nf1r5crj` — join make.fun with code nf1r5crj.
