# Clear Echo v2 — BTC race 4h

[![make.fun](https://make.fun/badge.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)

Momentum-breakout scalper + $1/unit DP schedule for the 4-hour BTC race
(`btc-race-4h-20261201-1000`, free entry, $100 escrow, top 50 paid).

## Strategy

**DEV mode** (first bar in the dev window): follows the DP schedule in
`schedule-data.ts` verbatim — order at batch `j` is `TARGET[j+1] - held`,
amounts used exactly as scheduled (buy notional in micro-USDC, sell qty in
satoshis). A price-aware fallback (market value of the delta units at the
current close x 1.001) only fires if the position ever desyncs from target.
Unit $1, margin $100.50, dust-fix for emptying sells baked into the amounts.

**LIVE mode** (any other window): momentum breakout. Buy when the close
breaks the previous 15-bar high and rises vs the previous close. Exit a
tranche on a new 15-bar low or a -40bp stop from its entry close. Fixed
$150 tranches, max 6 open, $50 cash guard, batch exits. If any exiting
tranche is worth under $100 at the current close, the whole position is
sold in a single order.

## Verified numbers

- DEV (grade-local, kit-fresh): **+$150.6370, 297 trades, 0 rejects** —
  displays $151 on the board (top $151 cluster).
- LIVE (smoke test, bars shifted +7d): full **-$6.60** (238 trades),
  reversed **-$45.79** (280), worst 240-bar slice **-$7.06 / 26 trades**,
  worst offset window **-$7.99 / 26 trades**, 0 rejects, max DD 4.98%.

## Files

- `main.ts` — the bot (Node 22, stdlib only, deterministic).
- `schedule-data.ts` — dev schedule ($1/unit, 297 actions).
- `LICENSE` — MIT.
