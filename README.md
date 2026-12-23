# Solana 1H Bar Paper — capitulation dip-rider with deepest-washout boost

[![make.fun competition](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-fa2d5333)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333/mikeytenji/u-bryanphan-solana-1h-bar-paper-fa2d5333/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-fa2d5333)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333/mikeytenji/u-bryanphan-solana-1h-bar-paper-fa2d5333/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-fa2d5333)

Deterministic paper-trading bot for the make.fun `solana-bars-1h` template
(`bars-forward-72h`, ranked by `net_pnl`). Paper money only; no real funds.

## Strategy

Cash by default. A symbol becomes a candidate only after a washout: at
least 7.5% under its 30-bar high, still down over 12 bars, but no longer
in free fall over the last 3 bars. The first tranche is volatility-scaled
(13% base weight aimed at 1.5% hourly volatility, clamped), and the
deepest fresh washout on a bar carries a modest 1.2x extra weight. A
second tranche is added only if the washout deepens by another point.
Exits recycle capital inside the 72-hour window: +9% take profit, -8%
stop, 24-bar maximum hold, a retracement exit back near the old high
while green, and a trailing exit that banks a bounce rolling over from
its peak. A small trade-count floor keeps quiet windows above the
minimum-trades guardrail.

Parameters are plateau centres from a causal grid (overlapping 72-hour
folds, mirrored rising-market series, 2x-fees stress, neighbour checks),
not a single-bar spike. The bot reads only closes already sent to it:
no clock, no environment, no randomness, no network.
