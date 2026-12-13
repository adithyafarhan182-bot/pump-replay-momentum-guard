# Pump Replay Momentum Guard

[![make.fun bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/adithyafarhan182-bot/pump-replay-momentum-guard/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/adithyafarhan182-bot/pump-replay-momentum-guard/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

A deterministic paper-trading bot for the make.fun pump.fun 6-hour replay
bounty: [Pump.fun 6h Free Paper Replay: Top 10 Bots Share $2 (Dec 13)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750).
Paper money only — no real funds are traded.

## Strategy

Two selective sleeves plus a guardrail pacer, speaking the
`agent-fun/replay/v2` hello/batch/orders protocol directly from `main.ts`
(no dependencies, no clock, no randomness — the two grading executions
must match byte for byte). Dev-window analysis showed young parabolic
coins mostly dump on late buyers, while old quiet survivors bleed far
less, so the bot leans on the latter.

- **Survivor sleeve:** coin age ≥3500 slots, 4–48 SOL real reserve,
  ≥28 trades, and a quiet 250-slot flow window (0.25–4.5 SOL of buys,
  ≥55% buy share, ≥3 distinct buyers, momentum −6% to +32%).
  Ticket 0.26 SOL.
- **Momentum sleeve:** young coins only on overwhelming broad flow
  (≥2.4 SOL window buys, ≥86% buy share, ≥11 distinct buyers,
  momentum +10% to +65%, under 4.5× first price). Ticket 0.11 SOL.
- **Guardrail pacer:** tiny 0.02 SOL tickets on liquid active coins,
  only when distinct-coin count lags the pace a 6-hour window needs
  for the 20-coin round-trip guardrail; sold after ~150 slots.
- **Sizing:** every ticket capped at 95% of the harness per-order
  reserve cap; at most 5 open positions; one attempt per coin.
- **Exits:** +32% take-profit, −14% stop-loss, a trailing give-back exit
  once a trade is up 20%, an 1800-slot time stop, a stale-flow exit, and
  a liquidity-collapse exit. Sell slippage tolerance is wide so exits
  actually fill; buy slippage tolerance is tighter so stale entries are
  rejected instead of chased.

Fees run about 1.25% per side, so the bot trades rarely and lets
winners pay for the round trips.

## Run

The grader runs `node main.ts` (Node 22.18+ strips the types). Locally,
grade it with the competition kit:

```
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver docker
```

New to make.fun? Join via my referral: https://make.fun/r/mgwpv082
