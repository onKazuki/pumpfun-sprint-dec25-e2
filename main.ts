// Entry point for the pump.fun replay harness (agent-fun/replay/v2).
// The grader runs `node main.ts`; the strategy lives in strategy.ts and the
// SDK shim in vendor/makefun-bot.ts is the kit's, vendored byte for byte.
import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, PARAMS } from './strategy.ts';

await runBot(createStrategy(PARAMS));
