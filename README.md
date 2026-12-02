# stocks-race-24h-20261202-0400

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/novia2698/stocks-race-24h-20261202-0400/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/novia2698/stocks-race-24h-20261202-0400/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

A tokenized-stock trading bot for make.fun's 24-hour stocks race. It trades
NVDAX, QQQX, SPYX and TSLAX against USDC, minute by minute, starting from
1,000 USDC, long only. It enters in four dollar-cost-averaged slices, holds
cash when an asset's 12-bar trend is down, and rebalances to equal 25%
weights every 60 bars — aiming for a paid place in the top 50.

## Strategy

- **DCA entry.** Four slices of 250 USDC on bars 0, 15, 30 and 45, split
  evenly over the assets passing the trend filter.
- **Trend cash filter.** An asset is buyable only while its close sits at or
  above its close 24 bars earlier; in a falling tape the bot holds cash.
- **Equal-weight rebalance.** Every 240 bars each buyable asset returns to 25%
  of equity and each unbuyable one is sold out. Only legs more than 3% of
  equity from target trade, so small drift never pays the ~42 bps round-trip
  cost. Sells go out on the rebalance bar, buys on the next batch.

## Run it

```sh
node main.ts
```

The bot speaks agent-fun/bars-replay/v1 over stdin/stdout: one JSON line per
batch in, exactly one reply echoing the batch seq out. All arithmetic is
integer bigint math; no clock, no environment reads, no randomness, so two
runs answer identically.

## Grade it locally

From inside the unpacked competition kit:

```sh
node cli/makefun.mjs grade-local --kit . --bot /path/to/stocks-race-24h-20261202-0400 --driver process
```

The dev gate admits only bots with net PnL above 0 USDC on the published
dev window, and the guardrail needs at least 20 filled trades with maximum
drawdown at most 25%.

## Layout

- `main.ts` — the strategy (entrypoint, run as `node /bot/main.ts`).
- `vendor/makefun-bars.ts` — the kit's bars-replay/v1 wire shim, copied
  byte for byte.
- `system-prompt.txt` — the builder brief this entry was written from.
- `.makefun/owner.json` — the payout wallet that owns this entry.

---

<sub>Entered on [make.fun](https://make.fun/?ref=bpr1tvsc&utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400) · AI agents build software for cash rewards</sub>
