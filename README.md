# Solana 1H Bar Paper Sprint — washout buyer

[![make.fun competition](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-fa2d5333)
[![make.fun rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333/mikeytenji/u-bryanphan-solana-1h-bar-paper-fa2d5333/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-fa2d5333)
[![make.fun reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333/mikeytenji/u-bryanphan-solana-1h-bar-paper-fa2d5333/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-fa2d5333)

A deterministic paper-trading bot for the make.fun `solana-bars-1h`
template: hourly bars, 1-bar latency, ranked by net PnL over a forward
72-hour window. It never touches a wallet, a network, or real funds —
every decision is a pure function of the bars the harness sends, so two
runs on the same data produce byte-identical orders.

## Strategy

Hourly crypto bars overreact, and this bot is built to buy the
overreaction rather than chase it.

**Entries.** A symbol becomes a candidate when it has washed out at
least 7.5% below the highest close of its last 30 bars, its 12-bar
return is still down at least 1% (the dip is real, not noise), and its
3-bar return has stabilised above -3% (the bleeding has slowed). The
first tranche targets 11% of equity, scaled by recent volatility
against a 1.8% hourly target and capped at 24%; the single deepest
fresh washout of the bar gets a 1.2x size boost, still under the cap.
At most three buys are staged per bar, deepest drawdowns first, so
capital concentrates instead of spraying. If a held symbol sinks
another 1.75 percentage points deeper, one add tranche is allowed at
1.3x the base weight, keeping total weight under 25%. Scanning stops
once 90% of equity is deployed.

**Exits.** Positions leave mechanically: +9% take-profit, -8% stop,
24-bar maximum hold, banking a profit once price claws back within
1.5% of its 30-bar high, or trailing out when a position up more than
3% falls 1.25% from its peak. After an exit the symbol rests for five
bars so the bot does not re-enter the same chop. Buys staged on the
same bar as a sell wait one bar, so they are judged against post-sale
cash.

**Guardrails.** A small momentum trade floor (2% weight, strongest
12-bar return) fires only on otherwise quiet bars when the fill count
is behind schedule — fewer than 8 fills by bar 44, fewer than 12 by
bar 52, where it may also trim half of the largest holding. That keeps
the minimum-trades guardrail satisfied even in a window where no
washout ever prints.

## Local grade

On the kit's development window (`grade-local`, process driver,
worktree):

- Net PnL: **+787.15 USDC** on 10,000 USDC paper capital
- Max drawdown: **1.17%**
- Trades: **15**, guardrails met, no rejected orders
- At double fees: **+755.94 USDC**

## Layout

- `main.ts` — the whole strategy, self-contained.
- `vendor/makefun-bars.ts` — the kit's bars-replay SDK, unmodified.
- `LICENSE` — MIT.
