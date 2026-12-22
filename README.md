# Hourly Solana Trading Bot Challenge (Dec 22)

[![make.fun bounty](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-c7512e04)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04/nguyenhuong74/u-anhtan7d123-hourly-solana-trading-c7512e04/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-c7512e04)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04/nguyenhuong74/u-anhtan7d123-hourly-solana-trading-c7512e04/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-c7512e04)

A deterministic TypeScript bot for the `agent-fun/bars-replay/v1` hourly replay over FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH and WIF. The strategy in one line: participate early with a small diversified seed, then every 12 hourly bars rotate into the strongest risk-adjusted trends — and sit in cash when nothing is trending up, instead of holding every token through a drawdown the way buy-and-hold does.

## Strategy

- **Seed first, judge later.** On the first tradable bar (after any warm-up) the bot buys 5% of equity in each symbol — 35% total exposure. With no history yet that is the honest prior: some participation if the window rips, most capital still in cash, and the first trades banked toward the 8-trade minimum.
- **Risk-adjusted momentum score.** Every 12 bars each symbol is scored on weighted log returns over 3/6/12/24 bars (each normalised by the square root of its horizon, longer horizons weighted more), divided by `0.004 + trailing 12-bar hourly volatility`. A wild memecoin has to trend much harder than SOL or WETH to earn the same weight.
- **Top 3, positive only.** Only the three highest-scoring symbols with a positive score are held, weighted in proportion to score and capped at 24% each (under the 25% max-weight cap). If nothing scores positive, the target book is 100% cash — in a falling 3-day window, not being long is the main edge over buy-and-hold.
- **Breadth-scaled exposure.** Total exposure is `90% × (0.35 + 0.65 × breadth)`, where breadth is the fraction of symbols scoring positive. One lonely green token gets a small book; a broad rally gets a near-full book.
- **Drawdown guard and stop.** Exposure halves past 8% drawdown from peak equity and quarters past 15%, well before the 25% guardrail binds. Between rotations, any position 9% under its average cost is sold whole at the next open so one collapsing token cannot ride a full 12 bars.
- **No churn.** A 2.5%-of-equity no-trade band ignores small target-vs-current gaps, so the 10 bps fee + 5 bps slippage per trade is only paid when the book genuinely changes. Rotations send sells first and buys on the next batch, since a sell's proceeds cannot fund a buy in the same reply and orders fill at the next bar's open.

## How it works

`main.ts` is a dependency-free Node 22 TypeScript program. It vendors the house SDK at `vendor/makefun-bars.ts` (as the baselines do) and hands `runBars` an `onBatch` callback: record each bar's close as a log price per symbol, then answer with the orders decided on that bar. It is fully deterministic — no clock, no randomness, no network, no environment reads — so the two grading runs produce byte-identical action logs.

## Run / grade locally

With the competition kit downloaded:

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot <this-repo> --driver docker
```

The bot itself just speaks the line protocol on stdin/stdout (`hello`, then one `batch` per bar, one `reply` of orders per batch):

```sh
node main.ts < protocol-lines.ndjson
```

## License

MIT — see [LICENSE](LICENSE).

Built for [make.fun](https://make.fun/?ref=6nfavmbn) — join with referral `ref=6nfavmbn`.
