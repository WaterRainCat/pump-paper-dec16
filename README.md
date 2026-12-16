# Pump.fun 6H Paper Sprint (Dec 16)

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/WaterRainCat/pump-paper-dec16/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/WaterRainCat/pump-paper-dec16/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)

Entry for the [make.fun](https://make.fun) competition
`u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911`: a deterministic
paper-trading bot for the `pumpfun-replay` template (`pumpfun-forward-6h`,
ranked by `net_pnl`). 10 SOL paper capital, at most 5 open positions, each
buy capped at 1% of the coin's real SOL reserves per batch, orders fill
2 slots after the decision batch, curve fees ~1.25% per side plus
0.000105 SOL tx fee per order. Guardrails: at least 20 coins with a
>= 0.01 SOL round trip, max drawdown <= 50%, net PnL > 0 to be paid.

## How it runs

`main.ts` is self-contained (Node >= 22.18, no dependencies). It speaks
`agent-fun/replay/v2` on stdin/stdout: reads the `hello` line, answers every
`batch` line with one `reply` line echoing the batch `seq` and holding its
`orders`, and stops on `done`. Decisions use only events delivered up to the
current slot — no lookahead, no randomness, no clock, no network.

## Strategy

Three sleeves, one shared exit rule:

1. **Creator-repeat (main sleeve).** A creator whose earlier coin in the
   same window already reached >= 10 SOL of real reserves tends to launch
   coins that scalp well (in the dev data, first entry at >= 2 SOL real
   reserves on such coins had a +2.7% mean / +8.2% median scalp return,
   n = 76, versus -6% mean for unconditional momentum entries). The bot
   enters those coins at 2-35 SOL real reserves within 3000 slots of
   creation, stakes up to the 1%-of-reserves cap (max 0.20 SOL per order),
   and pyramids up to 5 adds / 0.70 SOL total while the position is in
   profit.
2. **Momentum (small).** Coins at 5-25 SOL real reserves with a +5%..+35%
   price move over 200 slots, >= 2.5 SOL buy flow from >= 8 distinct
   buyers in the last 100 slots and sell flow <= 40% of buy flow. Minimum
   useful stake (0.012 SOL); this sleeve mainly keeps the round-trip count
   well above the guardrail.
3. **Filler.** If the round-trip pace falls behind the 20-coin guardrail,
   minimum-size entries on organic coins with positive recent flow.

Exits: take profit +14%, stop -11%, trailing stop 14% under the peak price
once up > 5%, time stop after 400 slots if not up > 2%, stale exit after
350 slots without a trade. Risk caps: <= 3 SOL deployed, 1 SOL cash
reserve, non-filler entries halt if equity drops below 92% of capital.

## Backtest (dev dataset, local simulator)

The kit's dev dataset (128,058 events, 1,222 coins, ~24 h) was replayed
through the actual `main.ts` with a local harness simulator implementing
the documented fill model (2-slot latency, post-trade reserves, own-impact
offset, 95+30 bps curve fees, 0.000105 SOL tx fee, 2% failed transactions,
1%-of-reserves buy cap, completion/flatten closes). This is an
approximation of the official grader, not `grade-local` itself.

| Window | Net PnL (SOL) | Round trips | Max drawdown |
| --- | ---: | ---: | ---: |
| Full dev (~24 h) | +0.549 | 150 | 2.7% |

Split into four consecutive ~6 h chunks (100k slots each, fresh state and
fresh creator history per chunk, matching the final window's shape):

| Chunk | Net PnL (SOL) | Round trips | Max drawdown |
| --- | ---: | ---: | ---: |
| 1 | +0.258 | 34 | 1.0% |
| 2 | +0.023 | 31 | 1.0% |
| 3 | +0.076 | 35 | 1.2% |
| 4 | -0.006 | 33 | 0.9% |

Every chunk clears the 20-round-trip guardrail with room to spare and
drawdown stays in low single digits. Sleeve attribution over the full dev
window (parameter-identical Python twin of the strategy): creator-repeat
+0.37 SOL over 76 coins, momentum -0.02 SOL over 65 coins, filler
+0.00 SOL over 9 coins. The creator sleeve carries the result; the other
two are guardrail insurance.

For comparison, on the same simulator an unconditional momentum bot
(enter every coin crossing 1 SOL real reserves, -15% stop / 20% trail)
lost -1.42 SOL, and a flow-momentum bot with large stakes lost -9.47 SOL:
buying pump bursts at size is the main way to lose in this replay.

## Files

- `main.ts` — the bot (entrypoint).
- `test.mjs` — synthetic protocol test (`node test.mjs`): feeds
  hello/batch/done lines, checks reply shape, caps, and that a
  creator-repeat coin is bought at exactly the size cap.
- `IDEA.md` — alternatives considered and parameter choices.
- `LICENSE` — MIT.
- `.makefun/owner.json` — wallet claim file.
