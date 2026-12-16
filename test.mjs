// Synthetic protocol test: feeds hello/batch/done lines to main.ts and checks
// that every batch gets exactly one well-formed reply echoing its seq, that
// orders respect the caps, and that a creator-repeat coin gets bought.
// Run: node test.mjs
import { spawn } from 'node:child_process';
import assert from 'node:assert';

const hello = {
  type: 'hello',
  protocol: 'agent-fun/replay/v2',
  seed: '42',
  universe: {
    program: '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P',
    quote: 'SOL',
    mayhem: 'excluded',
    exclude_cashback: true,
    sample: { hash: 'sha256', modulus: 16, residue: 15 },
  },
  capital: { lamports: '10000000000' },
  caps: {
    max_open_positions: 5,
    max_order_bps_of_real_reserve: 100,
    max_orders_per_batch: 16,
    shorts: false,
    leverage: false,
  },
  latency_slots: 2,
  fees: {
    protocol_bps_fallback: 95,
    creator_bps_fallback: 30,
    base_fee_lamports: '5000',
    priority_fee_lamports: '100000',
    failed_tx_bps: 200,
  },
};

const CREATOR = 'Creator1111111111111111111111111111111111';
const MINT_A = 'MintA1111111111111111111111111111111111111';
const MINT_B = 'MintB1111111111111111111111111111111111111';

function createEvent(mint, slot) {
  return {
    event: 'CreateEvent', name: 'Test', symbol: 'TST', uri: 'https://example.com/x.json',
    mint, bonding_curve: 'Curve11111111111111111111111111111111111',
    user: CREATOR, creator: CREATOR, timestamp: '0',
    virtual_token_reserves: '1073000000000000', virtual_sol_reserves: '30000000000',
    real_token_reserves: '793100000000000', token_total_supply: '1000000000000000',
    token_program: 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb',
    is_mayhem_mode: false, is_cashback_enabled: false,
    quote_mint: '11111111111111111111111111111111',
    virtual_quote_reserves: '30000000000', creator_fee_bps: '0',
    is_holder_reward: false, depth: 0, slot, signature: 'sig', block_time: null, chain_seq: 0,
  };
}

function tradeEvent(mint, slot, realSol, user) {
  const rq = BigInt(Math.round(realSol * 1e9));
  return {
    event: 'TradeEvent', mint, sol_amount: '1000000000', token_amount: '1000000000000',
    is_buy: true, user, timestamp: '0',
    virtual_sol_reserves: String(30000000000n + rq),
    virtual_token_reserves: '1000000000000000',
    real_sol_reserves: String(rq), real_token_reserves: '700000000000000',
    fee_recipient: '11111111111111111111111111111111', fee_basis_points: '95', fee: '0',
    creator: CREATOR, creator_fee_basis_points: '30', creator_fee: '0',
    track_volume: false, total_unclaimed_tokens: '0', total_claimed_tokens: '0',
    current_sol_volume: '0', last_update_timestamp: '0', ix_name: 'buy',
    mayhem_mode: false, cashback_fee_basis_points: '0', cashback: '0',
    buyback_fee_basis_points: '0', buyback_fee: '0', shareholders: [],
    quote_mint: '11111111111111111111111111111111', quote_amount: '1000000000',
    virtual_quote_reserves: String(30000000000n + rq),
    real_quote_reserves: String(rq), holder_rewards_bps: '0', holder_rewards: '0',
    creator_fee_unclaimed: '0', slot, signature: 'sig', block_time: null, chain_seq: 1,
  };
}

function batch(seq, slot, events, account = { cash_lamports: '10000000000', positions: [] }, fills = []) {
  return { type: 'batch', seq, slot, events, marks: [], fills, account };
}

// Slot 100: creator launches coin A, it pumps to 15 SOL real reserves.
// Slot 200: same creator launches coin B, trades to 3 SOL -> creator-repeat
// entry should buy B (cap = 1% of 3 SOL = 0.03 SOL).
const lines = [
  hello,
  batch(0, 100, [createEvent(MINT_A, 100), tradeEvent(MINT_A, 100, 15, 'Buyer111111111111111111111111111111111111')]),
  batch(1, 200, [createEvent(MINT_B, 200), tradeEvent(MINT_B, 200, 3, 'Buyer222222222222222222222222222222222222')]),
  batch(2, 201, []),
  { type: 'done', seq: 3, reason: 'end_of_data', account: { cash_lamports: '10000000000', positions: [] } },
];

const child = spawn('node', ['main.ts'], { cwd: new URL('.', import.meta.url).pathname });
let out = '';
child.stdout.on('data', (d) => { out += d; });
child.stdin.end(lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
await new Promise((resolve, reject) => {
  child.on('close', resolve);
  child.on('error', reject);
});

const replies = out.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
assert.equal(replies.length, 3, `expected 3 replies, got ${replies.length}`);
replies.forEach((r, i) => {
  assert.equal(r.type, 'reply');
  assert.equal(r.seq, i, 'reply seq echoes batch seq');
  assert.ok(Array.isArray(r.orders) && r.orders.length <= 16, 'orders within cap');
  for (const o of r.orders) {
    assert.ok(!o.client_id.startsWith('_'), 'client_id not reserved');
    assert.ok(o.max_slippage_bps >= 0 && o.max_slippage_bps <= 10000);
  }
});
const buyB = replies[1].orders.find((o) => o.side === 'buy' && o.mint === MINT_B);
assert.ok(buyB, 'creator-repeat coin B should be bought');
assert.equal(buyB.quote_lamports, '30000000', 'stake capped at 1% of 3 SOL real reserves');
console.log('test.mjs: all checks passed');
console.log('replies:', JSON.stringify(replies));
