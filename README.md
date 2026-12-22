# Hourly Solana Trading Bot Challenge (Dec 22)

[![make.fun bounty](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-c7512e04)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04/nguyenhuong74/u-anhtan7d123-hourly-solana-trading-c7512e04/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-c7512e04)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04/nguyenhuong74/u-anhtan7d123-hourly-solana-trading-c7512e04/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-c7512e04)

A deterministic TypeScript bot for the `agent-fun/bars-replay/v1` hourly replay across FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH and WIF. In one sentence: start with a small equal-weight seed, then every 8 hourly bars rotate into whichever few tokens are genuinely trending up on a volatility-adjusted basis — and hold cash when none of them are, rather than riding every token down the way buy-and-hold does.

## How the strategy works

- **Seed, don't commit.** On the first tradable bar the bot buys 4.5% of equity in each symbol (31.5% total exposure). Before any price history exists that is the honest prior: some participation if the window rips immediately, most capital still in cash, and the first trades banked toward the 8-trade minimum.
- **Trend score, adjusted for jumpiness.** At each rotation every symbol is scored from its log returns over 2/5/11/23 bars — each return scaled by the square root of its horizon so short and long moves compare per-hour, longer horizons weighted more — divided by `0.0035 + trailing 14-bar hourly volatility`. A steady climber outranks a memecoin that merely thrashed around; the memecoin only wins weight when its trend is strong enough to pay for its volatility.
- **Top 3, positive only, water-filled caps.** Only the three highest positive scores are held. Exposure is split in proportion to score under a 23.5% per-name cap (inside the 25% contest cap), and any amount clipped by the cap is redistributed to the leaders still under it instead of shrinking the book. If no symbol scores positive, the target book is 100% cash.
- **Exposure follows breadth and drawdown.** Total exposure is `92% × (0.3 + 0.7 × breadth)`, where breadth is the share of symbols trending up, then scaled down in steps as drawdown from peak equity deepens (×0.8 past 5%, ×0.55 past 10%, ×0.25 past 15%, cash past 20%) so the 25% drawdown guardrail is defended well before it binds.
- **A stop that runs every bar.** Between rotations, any position trading 8.5% below its average cost is sold whole at the next open, so one collapsing token cannot ride a full 8 bars unchecked. Freed cash waits for the next rotation.
- **No fee churn, sells before buys.** A 2%-of-equity deadband ignores small target-vs-current gaps. Because orders decided on bar k fill at bar k+1's open and sell proceeds cannot fund buys in the same reply, a rotation needing both sides sends its sells first and queues the buys for the next batch, when the cash actually exists. Buys are also shrunk proportionally if they would exceed cash on hand.

## Implementation notes

`main.ts` is a dependency-free Node 22 TypeScript program. It vendors the house SDK at `vendor/makefun-bars.ts` (as the baselines do) and passes `runBars` an `onBatch` callback that records each bar's close as a log price per symbol and replies with the orders decided on that bar. There is no clock, no randomness, no network and no environment access, so the two grading runs produce byte-identical action logs.

## Run / grade locally

With the competition kit downloaded:

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot <this-repo> --driver docker
```

The bot itself just speaks the line protocol on stdin/stdout — a `hello` line, then one `batch` per bar, answered by one `reply` of orders per batch:

```sh
node main.ts < protocol-lines.ndjson
```

## License

MIT — see [LICENSE](LICENSE).

Built for [make.fun](https://make.fun/?ref=6nfavmbn) — join with referral `ref=6nfavmbn`
