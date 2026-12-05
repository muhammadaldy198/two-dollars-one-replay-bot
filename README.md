# Two Dollars, One Replay — Paper Bot

[![make.fun](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b.svg)](https://make.fun)
[![rank](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/muhammadaldy198/two-dollars-one-replay-bot/rank.svg)](https://make.fun)
[![reward](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/muhammadaldy198/two-dollars-one-replay-bot/reward.svg)](https://make.fun)

A deterministic paper-trading bot for the make.fun pump.fun replay harness
(`agent-fun/replay/v2`). It trades 10 SOL of paper money against bonding-curve
events, at most 5 open positions, each order capped at 1% of a curve's real
SOL reserve.

## Strategy

Most pump.fun curves bleed out, so the bot does nothing most of the time. It
only buys a young curve that is already proving demand:

- price at least doubled versus 250 slots earlier, and not already collapsing
  over the last 50 slots;
- real SOL reserve between 15 and 82 SOL, so the 1%-of-reserve order cap is
  meaningful but the curve is clear of the completion edge;
- net buy flow over the same 250-slot window;
- no creator selling into the move (the classic rug tell).

Positions are exited mechanically: take profit at +20%, stop loss at -18%, a
trailing stop once a +10% gain is banked, a hard 250-slot time stop, and a
stall exit when trading dries up. Position size is the lesser of 95% of the
order cap and 0.3 SOL. Buy orders carry a 4% slippage limit so the bot rejects
rather than chases a stale price after the 2-slot latency.

If a few hours into the window the bot still owes the guardrail its 20
round-tripped coins (each at least 0.01 SOL), it adds small qualifying trades
in deeper, calmer curves instead of forcing the main signal to fire.

The bot is fully deterministic: no clock, no randomness, no environment or
network reads — only batch slots, event timestamps and curve reserves.

## Layout

- `main.ts` — the strategy, run as `node main.ts` (Node 22 strips the types).
- `vendor/makefun-bot.ts` — the official kit SDK shim that owns the wire
  protocol; copied from the competition kit.
- `LICENSE` — MIT.

## License

MIT — see `LICENSE`.
