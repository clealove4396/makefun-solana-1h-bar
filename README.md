# Solana 1H Bar — Breadth-Gated Relative Strength

[![make.fun competition](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c)
[![make.fun rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c/rank.svg?repo=clealove4396/makefun-solana-1h-bar)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c)
[![make.fun reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c/reward.svg?repo=clealove4396/makefun-solana-1h-bar)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c)

Entry for the make.fun bounty
[u-bryanphan-solana-1h-bar-paper-00ada55c](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c)
(Solana 1H Bar Paper Sprint): paper capital only, long only, hourly bars,
scored on net PnL over a forward 72-hour window. Repository:
`clealove4396/makefun-solana-1h-bar`.

## What the bot does

The universe is small and jumpy, so the strategy asks two separate
questions: *which* names deserve money, and *how much* money deserves to be
at risk at all.

**Ranking.** Each symbol is scored by its 3-hour and 6-hour momentum
divided by the move its own hourly volatility would produce by chance, plus
a trend term from its distance above an 18-hour EMA. Normalising by
volatility stops the wildest token from winning every ranking just by being
wild. Stretching too far above the EMA is penalised, because buying after a
vertical move usually means providing someone else's exit.

**Exposure from breadth.** The invested fraction is set by the share of the
universe that is genuinely trending (above its EMA with positive 6-hour
momentum): roughly 12% invested when nothing trends, scaling to about 96%
when everything does. In a falling tape the bot mostly sits in cash instead
of heroically averaging down, which is where it earns its keep against
buy-and-hold.

**Sizing.** At most six names are held. The exposure budget is split in
proportion to conviction (exponential of score) with water-filling under a
23.5%-of-equity ceiling per symbol; whatever cannot be placed under the cap
stays in cash.

**Exits and discipline.**

- Trailing stop per position: the wider of 4.5% and 4.5 hourly sigmas from
  the peak close since entry, checked every bar.
- Hard stop 4.5% below average cost.
- A held name whose score collapses below −1.2 is sold immediately.
- Rotation: a held name that drops out of the top six is sold when a
  challenger beats it by a clear margin, or when it turns weak outright.
- Cooldowns bench a stopped-out name for 12 bars (8 after score/rotation
  exits) so a failed name is not bought straight back.
- Scheduled rebalances run every 6 bars, with a 6%-of-equity hysteresis
  band so small weight drift is not churned into fees.
- Two exposure brakes: drawdown past 4% from the equity peak cuts exposure
  progressively, and market-wide hourly volatility above ~2.5% scales
  sizing down.
- A minimum-trades guard forces small deterministic rotations late in the
  window if the book somehow has not reached eight trades.

## Properties

- Deterministic: a pure function of the bars received. No clock, no
  environment variables, no randomness, no network, no wallet.
- Long only, no leverage, no shorts; orders respect the harness caps
  (position count, orders per bar, per-symbol weight) with headroom.
- Buys are sized from cash actually on hand, never from assumed sell
  proceeds, and dust orders under $20 are skipped.

## Layout

- `main.ts` — the strategy, speaking the bars-replay protocol through the
  vendored SDK.
- `vendor/makefun-bars.ts` — the competition SDK, vendored unchanged.
- `LICENSE` — MIT.

Run it the way the grader does: `node main.ts` (Node 22.18+), feeding
`agent-fun/bars-replay/v1` lines on stdin and reading replies on stdout.
Local scoring: `node cli/makefun.mjs grade-local --kit . --bot <this repo>`
from the competition kit.
