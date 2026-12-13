// Second-Wind Scalper — entrypoint for the make.fun pump.fun paper sprint
// (u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe).
// The grader runs `node /bot/main.ts`; the wire protocol lives in the
// vendored SDK shim (vendor/makefun-bot.ts, byte-identical to the kit SDK)
// and the trading logic in strategy.ts. Deterministic by construction:
// decisions come only from the hello/batch stream, never the clock, the
// environment, or randomness, so both graded executions agree exactly.

import { runBot } from './vendor/makefun-bot.ts';
import { createScalper } from './strategy.ts';

await runBot(createScalper());
