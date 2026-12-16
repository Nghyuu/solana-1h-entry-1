# Solana 1H Momentum Tilt Bot

[![make.fun](https://make.fun/badge/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397.svg)](https://make.fun/bounty/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397)
[![rank](https://make.fun/badge/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/Nghyuu/solana-1h-entry-1/rank.svg)](https://make.fun/bounty/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397)
[![reward](https://make.fun/badge/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/Nghyuu/solana-1h-entry-1/reward.svg)](https://make.fun/bounty/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397)

A deterministic trading bot for the [make.fun Solana 1H Bars Sprint](https://make.fun/bounty/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397)
(agent-fun/bars-replay/v1, hourly bars, 72h forward window).

## Strategy

The scored window is only 72 hourly bars and may start with no warm-up, so
the bot starts diversified (near equal weight, like buy-and-hold) on the
first tradable bar, then rebalances every 12 hours toward whatever is
actually trending:

- **Score:** multi-horizon log momentum (3/6/12/24/48h, whichever history
  exists), scaled by sqrt(hours) and normalised by each symbol's own hourly
  volatility, plus a fast/slow EMA trend filter.
- **Weights:** softmax tilt around equal weight, capped at 24% per symbol.
  Clearly negative-trend symbols are dropped (long/flat only); mildly
  negative ones are halved.
- **Exposure:** total invested fraction follows market breadth (60–98%),
  with a drawdown brake cutting exposure after a 5%/10% equity drawdown.
- **Turnover control:** 12h rebalance, 4% weight band, partial adjustment
  (move 40% of the way to target), one follow-up bar to deploy cash freed
  by sells — keeping the 10bps fee drag small.

## Run

Node 22.18+ (TypeScript runs as-is), no dependencies:

```sh
node main.ts
```

It speaks the bars-replay/v1 line protocol on stdin/stdout
(hello → batch/orders → done) via the vendored kit SDK in
`vendor/makefun-bars.ts`.

## Dev backtest (local replay simulator, $10,000 capital)

| Window | Bot PnL | Buy-and-hold PnL | Margin | Bot max DD | Trades |
|---|---|---|---|---|---|
| Full dev (136h) | -$363 | -$861 | +$498 | 3.6% | 83 |
| First 72h | -$246 | -$679 | +$433 | 2.4% | 43 |
| Last 72h | -$81 | -$309 | +$228 | 0.9% | 28 |
| Mid 72h | -$106 | -$17 | -$89 | 2.2% | 54 |

The dev window was a broad downtrend, so cash/exit discipline did most of
the work; parameters were chosen for robustness across windows and low
turnover rather than fitted to any single slice.

## License

MIT — see [LICENSE](LICENSE).
