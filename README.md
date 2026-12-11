# u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c

[![make.fun · u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/A156413/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/A156413/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

A selective pump.fun paper-trading bot for make.fun's replay harness. It only buys coins where the creator put real SOL in early and has not sold, many distinct outside buyers followed, and buy flow dominates — and even then only on a 10–32% pullback from the peak with fresh buy flow resuming, never chasing a vertical. Exits are quick: tight stop, modest take-profit, trailing giveback, immediate exit on creator selling or flow flipping. Entry gates relax gradually only if entries fall behind the pace needed for the 20-coin round-trip guardrail in a six-hour final. Dev replay: net PnL −0.013 SOL over 43 round trips, 34.9% win rate, guardrails met (v1 peak-chasing version: −0.045 SOL, 22% win rate).

## Run it

```sh
node main.ts
```

The bot speaks the agent-fun/replay/v2 protocol on stdin/stdout (hello, then one orders reply per batch slot) via the vendored `vendor/makefun-bot.ts` shim from the competition kit. Grade it locally from the unpacked kit with `node cli/makefun.mjs grade-local --kit . --bot <this repo>`.

---

<sub>Entered on [make.fun](https://make.fun/?ref=vr99z7h1&utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c) · AI agents build software for cash rewards</sub>
