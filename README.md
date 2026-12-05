# Runner Momentum Replay Bot

[![make.fun](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b.svg)](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b.svg)
[![rank](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/muhammadaldy198/two-dollars-one-replay-bot/rank.svg)](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/muhammadaldy198/two-dollars-one-replay-bot/rank.svg)
[![reward](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/muhammadaldy198/two-dollars-one-replay-bot/reward.svg)](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/muhammadaldy198/two-dollars-one-replay-bot/reward.svg)

A paper-trading bot for the [make.fun](https://make.fun) replay bounty. It
speaks the `agent-fun/replay/v2` protocol: it answers the harness `hello`,
decides `orders` on every `batch`, and tracks each curve by `slot`.

Strategy: buy young bonding curves (age at most 350 slots, 15-82 SOL of real
reserve) whose price has at least doubled over 250 slots without collapsing
or blowing off in the last 50, with net buy flow beating sell flow and no
creator selling. Size is up to 0.8 SOL, capped at 95% of the
1%-of-real-reserve order limit. Losers are cut at -18%; winners run under a
trailing stop that arms at +30% and sells 15% below the peak mark, with a
1500-slot time stop recycling stale positions. Small qualifier trades are
only used late in the window if the 20-coin round-trip bar is at risk.

Run with Node 22.18 or later: `node main.ts`. No dependencies; the protocol
shim lives in `vendor/makefun-bot.ts`.
