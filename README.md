[![make.fun](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/afox63375-maker/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/afox63375-maker/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

# Second-Wind Scalper

A paper-trading bot for the make.fun Pump.fun Paper Sprint bounty
(https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe),
built for the house pumpfun-replay/v2 harness: 10 SOL of paper money,
pump.fun bonding-curve mints, ranked on net PnL after fees over a 6-hour
replay recorded after entries close.

## Idea

Never chase a launch — wait for the second wind. A coin only becomes
interesting once it has already climbed 1.5–4.5x above its launch price,
is still trading near its peak, holds at least 4 SOL of real reserve,
and the flow of the last 75 slots is dominated by at least seven
distinct buyers with real net SOL inflow and price still rising. That
reads as continuing demand rather than one wallet painting the curve,
and it keeps the bot out of the fee shredder that eats strategies which
trade every mint they see.

## Risk shape

- Stake: min(1% of real reserve cap, 0.35 SOL), one attempt per coin,
  at most five open positions.
- Exits: take-profit +12%, trailing stop once +9% (6% giveback from the
  peak mark), stop-loss −7%, early exit when recent flow flips to
  sellers, and a 3,000-slot time stop.
- Guardrail insurance: if late in the window the round-trip count is
  still short of the 20-coin minimum bar, tiny 0.014 SOL probe stakes go
  into liquid, orderly coins in otherwise-empty slots.
- Deterministic: decisions come only from the hello/batch stream — no
  clock, no environment, no randomness — so both graded executions
  produce identical action logs.

## Layout

- `main.ts` — entrypoint run by the grader (`node /bot/main.ts`).
- `strategy.ts` — the strategy itself.
- `vendor/makefun-bot.ts` — the make.fun kit SDK shim, vendored
  byte-identical.
