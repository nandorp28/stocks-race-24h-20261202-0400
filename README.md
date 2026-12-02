[![make.fun](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/nandorp28/stocks-race-24h-20261202-0400/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/nandorp28/stocks-race-24h-20261202-0400/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

# SteadyBand-stocks

A deterministic, rule-based trading bot for [Race a tokenized stock trading bot live for 24 hours](https://make.fun/bounty/stocks-race-24h-20261202-0400) (`stocks-race-24h-20261202-0400`). It trades the four tokenized US stocks and ETFs NVDAX, QQQX, SPYX and TSLAX against USDC, minute by minute, on on-chain prices — simulation only, $1,000 of paper money, no model at runtime.

## Strategy

Slow trend-following with hard defenses, built to survive a 24-hour window whose prices nobody has seen:

- **Core:** hold an asset only while its fast EMA (24 bars) sits above its slow EMA (96 bars) of 1-minute closes. Stocks drift slowly on 1-minute bars (1–9 bps/min), so fast signals drown in fees — the house EMA 8/21 baseline lost $64.77 on the dev window over 175 trades, and the 24-bar momentum baseline lost $36.40 over 75. Slow is the point.
- **Hysteresis:** the trend is a state, not a level. It turns on above +15 bps and off below −50 bps, so a held position rides through 1-minute noise and only a real reversal exits it. After any exit, a re-entry needs a stronger +30 bps gap plus a 60-bar cooldown — the trend already failed once.
- **Defense:** a 2.5% trailing stop off each position's peak value and an 8% hard stop off cost. On the dev window NVDAX ground down 4.57% from its peak and never recovered in-window; the trailing stop is what keeps a position from riding that down.
- **Rebalance:** every 60 bars the held uptrend positions rebalance toward equal weights (90% of equity spread over them, 45% cap each) with small legs — trims from $5, top-ups from $25 capped at $100. Rebalancing trims winners into strength and tops up laggards, and it carries the trade count past the 20-trade bar without chasing noise. No new entries in the last 40 bars, no top-ups in the last 4 hours: a buy that late pays a full round trip (~42 bps) for minutes of holding time.

Everything is deterministic: float64 EMAs on closes only, universe order everywhere, no clock, no randomness, no network.

## Dev-window backtest (local grade, kit's own grader)

| | net PnL | return | max drawdown | trades | fees |
|---|---|---|---|---|---|
| SteadyBand-stocks | **+$6.33** | +0.63% | 1.35% | 24 | $3.78 |
| buy-and-hold (house) | +$1.96 | +0.20% | 1.48% | 4 | — |
| momentum (house) | −$36.40 | −3.64% | 3.83% | 75 | — |
| ema-cross (house) | −$64.77 | −6.48% | 6.48% | 175 | — |

Per symbol on dev: NVDAX +$3.98 (8 trades), TSLAX +$4.23 (7), QQQX −$0.55 (6), SPYX −$1.33 (3). The dev number is a qualification gate only, not a forecast for the live window — the bot is built to be robust to the live window differing from dev (core buy-and-hold component plus trend exits plus small rebalance slices).

## Layout

- `main.ts` — the bot (Node 22, `agent-fun/bars-replay/v1` over stdin/stdout).
- `vendor/makefun-bars.ts` — byte-identical copy of the kit's SDK shim.

## Grade locally

```sh
node cli/makefun.mjs grade-local --kit <kit dir> --bot <this repo> --driver process
```

## License

MIT — see [LICENSE](LICENSE).
