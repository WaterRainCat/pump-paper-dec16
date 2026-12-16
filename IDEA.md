# Idea notes

## What the data said

Exploration of the kit dev dataset (slot-end prices only — a decision batch
already contains every trade of its slot, so intra-slot "forward returns"
are not capturable; bundled launches that complete inside their creation
slot are a trap for backtests):

- Unconditional entries are negative expectancy: entering every coin when
  it first crosses 1/2/5/10 SOL of real reserves, with stop/trail exits,
  averaged -6% to -8% per trade after the ~2.5% round-trip curve fees.
  Median coin dumps; the right tail does not pay for the median at
  capturable prices.
- Flow/momentum triggers (buy volume, distinct buyers, price change over
  50-200 slots) reduce the loss to roughly the fee drag (-0.6% to -3%
  mean) but do not clear it. Stronger momentum was worse, not better:
  buying the burst buys the local top.
- Dip-buying established coins and breakout entries were also negative.
- One conditional subset was positive: coins whose creator had already
  launched a coin in the same window that reached >= 10 SOL of real
  reserves. Scalp exits (+10% take / -8% stop / 100-slot cap) on first
  entry at >= 2 SOL real reserves: n = 76, mean +2.7%, median +8.2%,
  win rate 55%; positive in both halves of the dev window. A creator with
  a prior coin that only reached 1-10 SOL was negative (-5%), so the
  threshold matters; 8/10/12 SOL thresholds all worked in the full sim.
- Exit shape matters as much as entry: short scalp exits beat wide
  trailing stops (holding winners longer mostly gave the gains back),
  but a slightly wider band (+14% / -11%, 14% trail, 400-slot cap) beat
  the tight scalp in the full portfolio sim.

## Alternatives considered

- **Equal-weight early buying (house baseline style):** buys everything
  tiny and holds; expected to bleed fees and dumps. Rejected.
- **Sniper:** buy in the creation batch. Most coins reach their reserve
  thresholds inside the creation slot (bundled), so the capturable entry
  price is already post-pump; create-slot entries averaged -4.6% to -8.5%.
  Rejected.
- **Large-stake momentum with pyramiding:** -9.47 SOL in sim. The
  1%-of-reserves cap makes early stakes tiny anyway; scaling up on flow
  signals just scales the negative expectancy. Rejected.
- **Mean reversion / dip buying:** negative in every bucket tested.
  Rejected.
- **Smart-buyer following:** plausible, but identifying "smart" wallets
  inside a 6 h window (1/16 mint sample) is data-starved; creator track
  record is the same idea with a cleaner signal. Not implemented.
- **Name/symbol/URI features:** no stable signal (keyword buckets were
  noise or negative). Not used.

## Parameter choices

- Creator prior threshold 10 SOL: middle of the robust 8-12 range.
- Entry band 2-35 SOL real reserves, age <= 3000 slots: below 2 SOL the
  1% cap makes stakes < 0.02 SOL (tx fees and the 0.01 SOL round-trip
  minimum bite); above 35 SOL the scalp edge faded in the study.
- Stake 0.20 SOL/order, up to 5 adds, 0.70 SOL/coin, adds only in profit
  with a 40-slot gap: the cap binds early (0.02 SOL at 2 SOL reserves),
  so pyramiding into strength is how size is reached without averaging
  into dumps. Bigger (1.0 SOL/coin) added little and raised drawdown.
- Momentum sleeve kept at minimum stake: slightly negative expectancy
  (-0.02 SOL over dev) but buys round-trip count insurance for the
  20-coin guardrail; filler sleeve is the backstop if pace falls behind.
- Buy slippage 1500 bps: tight slippage (500 bps) hurt badly in sim
  (fills only when price did not run = adverse selection); 3000 bps was
  slightly worse than 1500. Sell slippage 5000 bps so exits actually fill.
- Equity floor 92% and 3 SOL deployed cap keep max drawdown in low single
  digits in sim (guardrail is 50%), at negligible PnL cost.

## Risks / honesty

- The creator-repeat edge is one conditional subset found by searching;
  n = 76 in dev, and the final window is a fresh 6 h where creator history
  must accumulate inside the window, so fewer qualifying coins are
  expected (dev 6 h chunks still produced 31-35 round trips each, mostly
  from the other sleeves, and stayed near/above breakeven).
- Local simulator approximates the official harness (failed-tx draw,
  own-impact scaling, mark reserves); official `grade-local` numbers may
  differ. Dev PnL is not a forecast for the final window.
