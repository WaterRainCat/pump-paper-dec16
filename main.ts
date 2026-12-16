// Pump.fun 6H Paper Sprint bot (agent-fun/replay/v2).
//
// Protocol: the harness sends one hello line, then one batch line per slot that
// carries universe events; the bot answers each batch with one reply line
// echoing the batch seq and holding its orders. A final done line ends the
// run (no reply). Orders decided on the batch for slot s fill at slot s+2
// against that mint's latest post-trade reserves, so every decision below
// uses only data delivered up to the current batch (no lookahead).
//
// Strategy (tuned on the kit's dev dataset with a local replay simulator):
//   1. Creator-repeat sleeve (the edge): a creator whose earlier coin in this
//      window already reached >= 10 SOL of real reserves tends to launch
//      coins that scalp well. Enter those at 2-35 SOL real reserves, stake up
//      to the per-batch cap (1% of real reserves), and add up to 5 times
//      while the position is in profit, capped at 0.70 SOL per coin.
//   2. Momentum sleeve (small): coins at 5-25 SOL real reserves with a
//      +5%..+35% price move over the last 200 slots, >= 2.5 SOL of buy flow
//      and >= 8 distinct buyers in the last 100 slots, sell flow <= 40% of
//      buy flow. Stake is the minimum useful size; this sleeve mainly keeps
//      the round-trip count comfortably above the 20-coin guardrail.
//   3. Filler sleeve: if the round-trip pace falls behind the guardrail
//      (20 coins with >= 0.01 SOL round trips), take minimum-size entries on
//      organic coins with positive recent flow.
// Exits for every sleeve: take profit +14%, stop -11%, trailing stop 14%
// below the peak price once up > 5%, time stop after 400 slots if not up
// > 2%, stale exit if the coin has not traded for 350 slots. Curve fees are
// ~1.25% per side, so the take/stop band is set wide enough to clear fees
// while cutting the typical post-pump dump. At most 5 open positions
// (harness cap), at most 3 SOL deployed, and new non-filler entries stop if
// equity falls below 92% of starting capital (drawdown guardrail is 50%).
//
// Deterministic: no randomness, no clock, no network, no file reads.

import { createInterface } from 'node:readline';

const SOL = 1_000_000_000;
const FEE_RATE = 0.0125; // protocol 95 bps + creator 30 bps, per side

// ---- strategy parameters (see README for the backtest) ----
const CREATOR_PRIOR_MIN_SOL = 10;
const CREATOR_RQ_LO = 2;
const CREATOR_RQ_HI = 35;
const CREATOR_MAX_AGE_SLOTS = 3000;
const CREATOR_STAKE_SOL = 0.2;
const CREATOR_MAX_ADDS = 5;
const CREATOR_MAX_TOTAL_SOL = 0.7;
const ADD_GAP_SLOTS = 40;

const MOM_RQ_LO = 5;
const MOM_RQ_HI = 25;
const MOM_RET_LO = 0.05;
const MOM_RET_HI = 0.35;
const MOM_MIN_BUY_VOL_SOL = 2.5;
const MOM_MIN_BUYERS = 8;
const MOM_MAX_SELL_RATIO = 0.4;
const MOM_MAX_AGE_SLOTS = 60000;
const MOM_STAKE_SOL = 0.012;

const FILLER_STAKE_SOL = 0.015;
const FILLER_AFTER_SLOTS = 25000;

const TAKE_PROFIT = 0.14;
const STOP_LOSS = -0.11;
const TRAIL = 0.14;
const TRAIL_ARM = 0.05;
const MAX_HOLD_SLOTS = 400;
const HOLD_MIN_RET = 0.02;
const STALE_SLOTS = 350;

const MIN_STAKE_SOL = 0.011; // guardrail round trip needs >= 0.01 SOL bought
const MAX_DEPLOYED_SOL = 3;
const EQUITY_FLOOR = 0.92;
const BUY_SLIPPAGE_BPS = 1500;
const SELL_SLIPPAGE_BPS = 5000;

type Kind = 'creator' | 'mom' | 'filler';

interface Curve {
  createdSlot: number;
  creator: string | null;
  vq: number; // virtual quote reserves (lamports, as float)
  vt: number; // virtual token reserves
  rq: number; // real quote reserves (lamports)
  rt: number; // real token reserves
  complete: boolean;
  lastTradeSlot: number;
  peakRqSol: number;
  recent: Array<{ slot: number; isBuy: boolean; quoteSol: number; user: string }>;
  hist: Array<{ slot: number; price: number }>;
}

interface Meta {
  kind: Kind;
  entrySlot: number;
  peakPrice: number;
  adds: number;
  spendSol: number;
  lastAddSlot: number;
}

interface Pending {
  mint: string;
  side: 'buy' | 'sell';
  kind: Kind;
  amtSol: number;
}

interface Order {
  side: 'buy' | 'sell';
  client_id: string;
  mint: string;
  quote_lamports?: string;
  token_amount?: string;
  max_slippage_bps: number;
}

let caps = { maxOpen: 5, maxOrderBps: 100, maxOrders: 16 };
let txFeeSol = 0.000105;
let capitalSol = 10;
let cashSol = 10;
let firstSlot: number | null = null;
let orderSeq = 0;

const curves = new Map<string, Curve>();
const positions = new Map<string, { tokens: number; costSol: number }>();
const meta = new Map<string, Meta>();
const pending = new Map<string, Pending>();
const traded = new Set<string>();
const roundTrips = new Set<string>();
// creator -> mint -> peak real reserves (SOL) observed in this window
const creatorPeak = new Map<string, Map<string, number>>();

function newCurve(slot: number, creator: string | null): Curve {
  return {
    createdSlot: slot,
    creator,
    vq: 30 * SOL,
    vt: 1073e12,
    rq: 0,
    rt: 793.1e12,
    complete: false,
    lastTradeSlot: slot,
    peakRqSol: 0,
    recent: [],
    hist: [],
  };
}

function price(c: Curve): number {
  return c.vt > 0 ? c.vq / c.vt : 0;
}

// What selling `tokens` now would pay, after curve fees (before tx fee).
function sellValueSol(c: Curve, tokens: number): number {
  if (tokens <= 0 || c.vt <= 0) return 0;
  const q = Math.min(c.rq, (tokens * c.vq) / (c.vt + tokens));
  return (q * (1 - FEE_RATE)) / SOL;
}

function priorBestSol(c: Curve, mint: string): number {
  if (!c.creator) return 0;
  const byMint = creatorPeak.get(c.creator);
  if (!byMint) return 0;
  let best = 0;
  for (const [m, peak] of byMint) {
    if (m !== mint && peak > best) best = peak;
  }
  return best;
}

function flow(c: Curve, slot: number, window: number) {
  let buyVol = 0;
  let sellVol = 0;
  const buyers = new Set<string>();
  for (const t of c.recent) {
    if (t.slot <= slot - window) continue;
    if (t.isBuy) {
      buyVol += t.quoteSol;
      buyers.add(t.user);
    } else {
      sellVol += t.quoteSol;
    }
  }
  return { buyVol, sellVol, buyers: buyers.size };
}

// Price change versus the last recorded price at or before slot-200.
function ret200(c: Curve, slot: number): number | null {
  if (c.hist.length === 0) return null;
  const now = c.hist[c.hist.length - 1].price;
  let past: number | null = null;
  for (const h of c.hist) {
    if (h.slot <= slot - 200) past = h.price;
    else break;
  }
  if (past === null || past <= 0) return null;
  return now / past - 1;
}

function applyHello(msg: any): void {
  caps = {
    maxOpen: msg.caps.max_open_positions,
    maxOrderBps: msg.caps.max_order_bps_of_real_reserve,
    maxOrders: msg.caps.max_orders_per_batch,
  };
  txFeeSol =
    (Number(BigInt(msg.fees.base_fee_lamports)) +
      Number(BigInt(msg.fees.priority_fee_lamports))) /
    SOL;
  capitalSol = Number(BigInt(msg.capital.lamports)) / SOL;
  cashSol = capitalSol;
}

function applyBatch(msg: any): string[] {
  const slot: number = msg.slot;
  if (firstSlot === null) firstSlot = slot;

  // Fills resolve pending orders and update position metadata.
  for (const f of msg.fills ?? []) {
    const p = pending.get(f.client_id);
    if (p) pending.delete(f.client_id);
    if (f.status !== 'filled') continue;
    const quoteSol = Number(BigInt(f.quote_lamports)) / SOL;
    if (f.side === 'buy') {
      traded.add(f.mint);
      const m = meta.get(f.mint);
      if (m) {
        m.adds += 1;
        m.spendSol += quoteSol;
        m.lastAddSlot = slot;
      } else {
        const c = curves.get(f.mint);
        meta.set(f.mint, {
          kind: p?.kind ?? 'mom',
          entrySlot: slot,
          peakPrice: c ? price(c) : 0,
          adds: 1,
          spendSol: quoteSol,
          lastAddSlot: slot,
        });
      }
    } else {
      // Any sell fill closes the position (we always sell the whole stack;
      // harness closes for completion/flatten arrive the same way).
      const m = meta.get(f.mint);
      if (m && m.spendSol >= 0.01) roundTrips.add(f.mint);
      meta.delete(f.mint);
    }
  }

  // Account snapshot after fills.
  cashSol = Number(BigInt(msg.account.cash_lamports)) / SOL;
  positions.clear();
  for (const p of msg.account.positions ?? []) {
    const tokens = Number(BigInt(p.token_amount));
    if (tokens > 0) {
      positions.set(p.mint, {
        tokens,
        costSol: Number(BigInt(p.cost_lamports)) / SOL,
      });
    }
  }

  // Marks: latest reserves for held / pending mints.
  for (const mk of msg.marks ?? []) {
    let c = curves.get(mk.mint);
    if (!c) {
      c = newCurve(slot, null);
      curves.set(mk.mint, c);
    }
    c.vq = Number(BigInt(mk.virtual_quote_reserves));
    c.vt = Number(BigInt(mk.virtual_token_reserves));
    c.rq = Number(BigInt(mk.real_quote_reserves));
    c.rt = Number(BigInt(mk.real_token_reserves));
  }

  // Events of this slot, in chain order.
  const batchMints: string[] = [];
  for (const e of msg.events ?? []) {
    const mint: string = e.mint;
    batchMints.push(mint);
    if (e.event === 'CreateEvent') {
      if (!curves.has(mint)) {
        const c = newCurve(slot, e.creator ?? null);
        c.vq = Number(BigInt(e.virtual_quote_reserves));
        c.vt = Number(BigInt(e.virtual_token_reserves));
        c.rt = Number(BigInt(e.real_token_reserves));
        c.rq = 0;
        curves.set(mint, c);
      }
    } else if (e.event === 'TradeEvent') {
      let c = curves.get(mint);
      if (!c) {
        c = newCurve(slot, e.creator ?? null);
        curves.set(mint, c);
      }
      c.vq = Number(BigInt(e.virtual_quote_reserves));
      c.vt = Number(BigInt(e.virtual_token_reserves));
      c.rq = Number(BigInt(e.real_quote_reserves));
      c.rt = Number(BigInt(e.real_token_reserves));
      c.lastTradeSlot = slot;
      c.peakRqSol = Math.max(c.peakRqSol, c.rq / SOL);
      c.recent.push({
        slot,
        isBuy: !!e.is_buy,
        quoteSol: Number(BigInt(e.quote_amount)) / SOL,
        user: e.user,
      });
      while (c.recent.length && c.recent[0].slot < slot - 300) c.recent.shift();
    } else if (e.event === 'CompleteEvent') {
      let c = curves.get(mint);
      if (!c) {
        c = newCurve(slot, null);
        curves.set(mint, c);
      }
      c.complete = true;
    }
  }

  // Slot-end bookkeeping: price history and creator track record.
  for (const mint of new Set(batchMints)) {
    const c = curves.get(mint);
    if (!c) continue;
    if (c.vt > 0 && (c.hist.length === 0 || c.hist[c.hist.length - 1].slot !== slot)) {
      c.hist.push({ slot, price: price(c) });
      while (c.hist.length && c.hist[0].slot < slot - 2000) c.hist.shift();
    }
    if (c.creator) {
      let byMint = creatorPeak.get(c.creator);
      if (!byMint) {
        byMint = new Map();
        creatorPeak.set(c.creator, byMint);
      }
      byMint.set(mint, Math.max(byMint.get(mint) ?? 0, c.rq / SOL));
    }
  }
  return batchMints;
}

function decide(slot: number, batchMints: string[]): Order[] {
  const orders: Order[] = [];
  const pendMints = new Set<string>();
  let pendingBuySol = 0;
  for (const p of pending.values()) {
    pendMints.add(p.mint);
    if (p.side === 'buy') pendingBuySol += p.amtSol + txFeeSol;
  }
  const freeCash = cashSol - pendingBuySol;

  const equity =
    cashSol +
    [...positions.entries()].reduce((sum, [mint, p]) => {
      const c = curves.get(mint);
      return sum + (c ? sellValueSol(c, p.tokens) : 0);
    }, 0);
  const deployed = [...positions.values()].reduce((s, p) => s + p.costSol, 0);

  // ---- exits ----
  for (const [mint, p] of positions) {
    if (pendMints.has(mint) || orders.length >= caps.maxOrders) continue;
    const c = curves.get(mint);
    if (!c || c.complete) continue;
    const m = meta.get(mint);
    const px = price(c);
    if (m) m.peakPrice = Math.max(m.peakPrice, px);
    const ret = p.costSol > 0 ? sellValueSol(c, p.tokens) / p.costSol - 1 : 0;
    const held = m ? slot - m.entrySlot : 0;
    let exit = false;
    if (ret >= TAKE_PROFIT) exit = true;
    else if (ret <= STOP_LOSS) exit = true;
    else if (m && px < m.peakPrice * (1 - TRAIL) && ret > TRAIL_ARM) exit = true;
    else if (held >= MAX_HOLD_SLOTS && ret < HOLD_MIN_RET) exit = true;
    else if (slot - c.lastTradeSlot >= STALE_SLOTS) exit = true;
    if (!exit) continue;
    const id = `o${++orderSeq}`;
    orders.push({
      side: 'sell',
      client_id: id,
      mint,
      token_amount: String(Math.floor(p.tokens)),
      max_slippage_bps: SELL_SLIPPAGE_BPS,
    });
    pending.set(id, { mint, side: 'sell', kind: m?.kind ?? 'mom', amtSol: 0 });
    pendMints.add(mint);
  }

  // ---- entries ----
  const elapsed = firstSlot === null ? 0 : slot - firstSlot;
  const paceTarget = 20 * Math.min(1, elapsed / 90000) + 4;
  const needFiller =
    elapsed > FILLER_AFTER_SLOTS && roundTrips.size + positions.size < paceTarget;

  interface Cand {
    pri: number;
    mint: string;
    kind: Kind;
    stakeSol: number;
  }
  const cands: Cand[] = [];
  for (const mint of new Set(batchMints)) {
    const c = curves.get(mint);
    if (!c || c.complete || pendMints.has(mint)) continue;
    const rqSol = c.rq / SOL;
    const age = slot - c.createdSlot;
    const capSol = (rqSol * caps.maxOrderBps) / 10000;

    if (positions.has(mint)) {
      // Pyramid only creator-sleeve winners, in profit, with a slot gap.
      const m = meta.get(mint);
      const p = positions.get(mint)!;
      if (!m || m.kind !== 'creator') continue;
      if (m.adds >= CREATOR_MAX_ADDS || slot - m.lastAddSlot < ADD_GAP_SLOTS) continue;
      if (m.spendSol >= CREATOR_MAX_TOTAL_SOL) continue;
      const ret = p.costSol > 0 ? sellValueSol(c, p.tokens) / p.costSol - 1 : 0;
      if (ret < 0) continue;
      cands.push({
        pri: 3,
        mint,
        kind: 'creator',
        stakeSol: Math.min(capSol, CREATOR_STAKE_SOL, CREATOR_MAX_TOTAL_SOL - m.spendSol),
      });
      continue;
    }
    if (traded.has(mint)) continue;

    const f = flow(c, slot, 100);
    if (
      priorBestSol(c, mint) >= CREATOR_PRIOR_MIN_SOL &&
      rqSol >= CREATOR_RQ_LO &&
      rqSol <= CREATOR_RQ_HI &&
      age <= CREATOR_MAX_AGE_SLOTS
    ) {
      cands.push({
        pri: 3,
        mint,
        kind: 'creator',
        stakeSol: Math.min(capSol, CREATOR_STAKE_SOL),
      });
    } else if (
      rqSol >= MOM_RQ_LO &&
      rqSol <= MOM_RQ_HI &&
      age <= MOM_MAX_AGE_SLOTS &&
      f.buyVol >= MOM_MIN_BUY_VOL_SOL &&
      f.buyers >= MOM_MIN_BUYERS &&
      f.sellVol <= f.buyVol * MOM_MAX_SELL_RATIO
    ) {
      const r = ret200(c, slot);
      if (r !== null && r >= MOM_RET_LO && r <= MOM_RET_HI) {
        cands.push({ pri: 2, mint, kind: 'mom', stakeSol: Math.min(capSol, MOM_STAKE_SOL) });
      }
    } else if (
      needFiller &&
      rqSol >= 1.2 &&
      rqSol <= 25 &&
      age <= 5000 &&
      f.buyVol >= 0.3 &&
      f.sellVol <= f.buyVol * 0.5
    ) {
      cands.push({
        pri: 1,
        mint,
        kind: 'filler',
        stakeSol: Math.min(capSol, FILLER_STAKE_SOL),
      });
    }
  }
  cands.sort((a, b) => b.pri - a.pri);

  let committed =
    positions.size + [...pending.values()].filter((p) => p.side === 'buy').length;
  let deployedNow = deployed;
  let freeNow = freeCash;
  for (const cand of cands) {
    if (orders.length >= caps.maxOrders) break;
    const isAdd = positions.has(cand.mint);
    if (!isAdd && committed >= caps.maxOpen) continue;
    if (cand.stakeSol < MIN_STAKE_SOL) continue;
    if (cand.kind !== 'filler' && deployedNow + cand.stakeSol > MAX_DEPLOYED_SOL) continue;
    if (cand.kind !== 'filler' && equity < capitalSol * EQUITY_FLOOR) continue;
    if (freeNow - cand.stakeSol - txFeeSol < 1) continue; // keep 1 SOL reserve
    const lamports = Math.floor(cand.stakeSol * SOL);
    if (lamports <= 0) continue;
    const id = `o${++orderSeq}`;
    orders.push({
      side: 'buy',
      client_id: id,
      mint: cand.mint,
      quote_lamports: String(lamports),
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    pending.set(id, { mint: cand.mint, side: 'buy', kind: cand.kind, amtSol: cand.stakeSol });
    deployedNow += cand.stakeSol;
    freeNow -= cand.stakeSol + txFeeSol;
    if (!isAdd) committed += 1;
    const m = meta.get(cand.mint);
    if (m) m.lastAddSlot = slot;
  }
  return orders;
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  const text = line.trim();
  if (!text) continue;
  const msg = JSON.parse(text);
  if (msg.type === 'hello') {
    applyHello(msg);
  } else if (msg.type === 'batch') {
    const batchMints = applyBatch(msg);
    const orders = decide(msg.slot, batchMints);
    process.stdout.write(
      JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n',
    );
  } else if (msg.type === 'done') {
    break;
  }
}
