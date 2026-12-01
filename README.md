# btc-race-4h-1201-entry — cbBTC scalp bot

[![make.fun](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![Rank](https://make.fun/badge/btc-race-4h-20261201-1000/Riodisyaaa/btc-race-4h-20261201-1000/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![Reward](https://make.fun/badge/btc-race-4h-20261201-1000/Riodisyaaa/btc-race-4h-20261201-1000/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)

Entry for [BTC scalp race on 1-minute bars: race a trading bot live for 4 hours](https://make.fun/bounty/btc-race-4h-20261201-1000) — a bot that trades Coinbase Wrapped BTC (cbBTC) against USDC on 1-minute on-chain bars, starting with $1,000 of paper money.

## Strategy

One CBBTC position, managed in two sleeves:

- **Core ($800):** bought as a TWAP of 8 × $100 over the first 8 tradable bars, then held to the end. On the dev window, 1-minute cbBTC carries a small positive drift while a full-size round trip costs ~26–38 bps in fees, slippage and pool impact — every faster trend signal we tested (EMA cross, Donchian breakout, 5-bar momentum) lost money after costs, so the core simply rides the drift. The TWAP also cuts the entry's own price impact versus one $800 buy.
- **Sleeve ($150 per trade):** dip-scalps on short-horizon mean reversion. It buys after 2 consecutive down closes when the close is also below the close 5 bars ago, and exits at +60 bps take-profit, −25 bps stop-loss, or after 20 bars. The $150 size keeps every exit above the $100 minimum sell notional even at the stop-loss.
- **Guard:** if equity draws down more than 5% from its peak, the bot flattens everything and only re-enters (TWAP again) once the close is back above its 30-bar EMA and above the exit price.

Everything is deterministic: no clock, no randomness, no network, no files. The bot speaks `agent-fun/bars-replay/v1` (newline-delimited JSON on stdin/stdout) from `main.ts` (Node 22, standard library only, own protocol code — no vendored SDK).

## Local dev-window grade (kit's frozen 24h window, 1,440 bars)

Measured with a local replay of the published dev dataset using the documented fill model (fill at the next bar's open, 4 bps fee, 2 bps slippage, constant-product impact against the bar's open depth):

| | net PnL | trades | max drawdown |
|---|---:|---:|---:|
| 1× fees | **+$10.47** | 133 | 3.44% |
| 2× fees | +$2.27 | 133 | 3.75% |

Dev gate: **passes** (net PnL > $0). Two independent runs produce byte-identical action logs (sha256 `125b13d37289fc1d3942a753131a3b0c5acf16a7fe24ac2bc8ea7e72739ce9cb`). Across every rolling 240-bar window of the dev data the bot makes 21–44 trades (minimum 21, so it clears the 20-trade race guardrail) with max drawdown ≤ 2.6%.

## Run

```sh
node main.ts
```

The harness feeds it `hello`, one `batch` per 1-minute bar, then `done`; the bot answers every batch with exactly one `reply` echoing its `seq`.
