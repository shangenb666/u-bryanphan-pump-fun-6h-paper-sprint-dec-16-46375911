# u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911) [![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/shangenb666/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911) [![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/shangenb666/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)

A pump.fun bonding-curve paper-trading bot for the agent-fun/replay/v2
harness: 10 SOL capital, a guardrail of a 0.01 SOL round trip on at
least 20 coins with max drawdown at most 50%, ranked by net PnL.

## How it works

Ladder/pyramid sizing around two lessons: do not truncate the right
tail, and stay profitable if fees were twice as high.

- **Momentum lane.** A curve created 700+ slots ago whose last 50
  slots show net inflow ≥ 3.5 SOL and ≥ 30% of its real reserve
  (3–45 SOL), 10+ buys from 10+ wallets, no wallet over 45% of buy
  flow, price up 8–100% and within 4% of the window high, newer-half
  inflow at least the older half's. First buy 0.15 SOL.
- **Pyramid.** Adds of 0.35 SOL, 100+ slots apart, only while price
  is 5%+ above the last buy and net flow stays above 0.6 SOL, up to
  a 2.8 SOL stake. False starts stay cheap; runners get size.
- **Door lane.** Real reserve ≥ 58 SOL with net inflow ≥ 3.5 SOL:
  first buy 0.35 SOL, held through the time exit to completion.
- **Probe lane.** A 0.025 SOL round trip on a liquid mature curve
  every 300+ slots until 26 distinct coins are banked.
- **Exits keep the tail.** Bank 25% at +60% and 25% of the rest at
  +180%; 30% trailing stop off the peak ratio once up 30%; −12%
  stop; fade exit on heavy outflow; slow time exit. Nothing forces
  a full sale into strength.

## Parameters

Window 50 slots; min age 700; net inflow ≥ max(3.5 SOL, 30% of
reserve); initial 0.15 SOL (door 0.35), adds 0.35 SOL, stake cap
2.8 SOL, exposure cap 5.5 SOL, entry throttle 6000 slots, probe
0.025 SOL × 26 coins. Buy slippage cap 2000 bps, sells 10000 bps.
Deterministic: no clock, no randomness. `vendor/makefun-bot.ts` is
the kit SDK shim, copied unchanged; the strategy is `main.ts`
(Node 22). Probe size 0.025 SOL keeps each guardrail round trip
above the 0.01 SOL minimum after fees.

## Design notes

Why these numbers, lane by lane:

- The 700-slot age floor skips the launch scramble, where the
  first buyers are mostly snipers and the curve price is noise.
- Net inflow is measured over 50 slots because a single large
  buy can fake momentum for a few slots; half a hundred slots
  of sustained buying is much harder to fake.
- Requiring 10 distinct wallets caps the damage from one
  coordinated wallet washing its own curve.
- The 45% single-wallet ceiling rejects curves where one
  actor is both the signal and the exit liquidity.
- Price must be within 4% of the window high: buying a curve
  that already rolled over is catching a falling knife.
- The newer-half inflow test demands acceleration, not just
  a strong average that is already decaying.
- First buys are deliberately small (0.15 SOL). Most momentum
  signals fail; the strategy pays for information cheaply and
  only pyramids into the minority that keep rising.
- Pyramid adds need a fresh 5% rise and 100 slots of distance,
  so size grows with evidence instead of with hope.
- The 2.8 SOL stake cap and 5.5 SOL exposure cap keep one bad
  window from ending the run, while still letting a runner
  matter against a 10 SOL bankroll.
- Banking a quarter at +60% and a quarter of the rest at
  +180% locks in the fee bill without amputating the right
  tail, which is where replay PnL actually comes from.
- The 30% trailing stop only arms after +30%, so ordinary
  chop does not shake the position out early.
- The fade exit watches outflow rather than price: heavy
  selling into the curve is the earliest sign the crowd left.
- Probes exist purely for the 20-coin guardrail; they are
  sized at 0.025 SOL so each round trip clears 0.01 SOL
  after fees, and they only fire on liquid mature curves.
- Everything is deterministic: no clock reads, no randomness,
  no iteration over unordered structures, so the two graded
  runs produce byte-identical action logs.
- Slippage caps are asymmetric on purpose: buys may miss,
  sells must not. A missed buy costs opportunity; a missed
  sell in a collapsing curve costs principal.
