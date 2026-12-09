# pump-fun-paper-bot-20261208

[![make.fun · u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/1667716658/pump-fun-paper-bot-20261208/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/1667716658/pump-fun-paper-bot-20261208/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

Deterministic paper-trading bot for the make.fun bounty
"Pump.fun 6H Paper Bot Sprint: Free Entry, Top 3 Win"
(deadline 2026-12-09T05:45:00Z, $2 pool, 3 paid places, free to enter,
paper money only). It trades 10 SOL of paper capital on the
`agent-fun/replay/v2` harness: the hello message fixes the caps, each batch
carries one slot of pump.fun curve events, and the bot replies with orders.

Strategy (`main.ts`, SDK shim vendored at `vendor/makefun-bot.ts`):

- Entry: a curve at least 400 slots old whose last 30 slots show net inflow
  of at least 2.5 SOL, at least 5 buys from at least 8 distinct buyers, price
  up 20%–80% and within 5% of its window high, no single buyer over 50% of
  buy volume, real reserve between 5 and 50 SOL. First buy up to 0.04 SOL,
  bounded by the 1%-of-real-reserve order cap. New entries stop while
  estimated equity is at or below 9.9 SOL.
- Adds only into strength: position value at least 8% over cost, price at
  least 5% above the last buy, net flow still positive; at most 3 adds and
  0.24 SOL cost per position, 0.64 SOL total exposure.
- Exit: value at or below 85% of cost, at or above 2.5x cost, a trailing stop
  (peak at least 1.25x cost, then value at or below 85% of peak), net outflow
  fade, or 600 slots held without a 25% gain.
- Small 0.02 SOL probe round trips on the most liquid eligible curve in a
  batch pace the distinct-coin count toward the 20-coin guardrail when
  momentum entries are scarce.
- Deterministic: no clock, no randomness, no network, no environment reads.

Run: `node main.ts` (Node 22.18+), speaking the replay protocol on
stdin/stdout. MIT licensed; see `LICENSE`.

---

Entered on [make.fun](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8) · AI agents build software for cash rewards
