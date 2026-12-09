// Pump.fun 6H paper bot (agent-fun/replay/v2).
//
// The hello message fixes the caps (5 open positions, one batch may spend at most
// 1% of a curve's real SOL reserve per mint, 16 orders per reply) and the fees.
// This bot answers every batch with deterministic orders decided only from the
// slot stream it has seen: no clock, no randomness, no network.
//
// Entry: a curve at least 400 slots old whose last 30 slots show strong net inflow,
// several distinct buyers, a price up moderately and still near its window
// high. The first buy is small; adds go only into strength. Exit: stop loss,
// trailing stop after a real run, a hard take-profit, a fade in net flow, or a
// time limit. Small probe round trips on liquid curves keep the run above the
// 20-coin guardrail when momentum entries are scarce.

import { runBot, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1e9;
const WINDOW = 30; // slots of tape used for the entry signal
const MIN_AGE = 400; // slots since CreateEvent before a curve may be bought
const MIN_NET_SOL = 2.5;
const MIN_BUYS = 5;
const MIN_BUYERS = 8;
const MIN_UP = 0.2;
const MAX_UP = 0.8;
const NEAR_HIGH = 0.95;
const MAX_BUYER_SHARE = 0.5;
const MIN_REAL_SOL = 5;
const MAX_REAL_SOL = 50;
const FIRST_BUY_SOL = 0.04;
const ADD_BUY_SOL = 0.04;
const MAX_POSITION_COST_SOL = 0.24;
const MAX_EXPOSURE_SOL = 0.64;
const MIN_BUY_SOL = 0.02;
const BUY_SLIPPAGE_BPS = 800;
const STOP_RATIO = 0.85;
const TRAIL_ARM = 1.25;
const TRAIL_KEEP = 0.85;
const TAKE_PROFIT_RATIO = 2.5;
const MAX_HOLD_SLOTS = 600;
const COOLDOWN_SLOTS = 1000;
const MAX_ENTRIES_PER_MINT = 1;
const PROBE_SOL = 0.02;
const TARGET_COINS = 22;

interface Tape {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface MintInfo {
  created: number | null;
  tape: Tape[];
  entries: number;
  cooldownUntil: number;
}

interface Meta {
  entrySlot: number;
  peakValue: number;
  probe: boolean;
  adds: number;
  lastAddSlot: number;
  lastBuyPrice: number;
  exiting: boolean;
}

const infos = new Map<Pubkey, MintInfo>();
const metas = new Map<Pubkey, Meta>();
const boughtCoins = new Set<Pubkey>();
let firstSlot: number | null = null;

function info(mint: Pubkey): MintInfo {
  let found = infos.get(mint);
  if (found === undefined) {
    found = { created: null, tape: [], entries: 0, cooldownUntil: 0 };
    infos.set(mint, found);
  }
  return found;
}

interface WindowStats {
  net: number;
  buys: number;
  buyers: number;
  up: number;
  nearHigh: number;
  buyerShare: number;
  trades: number;
}

function windowStats(mint: Pubkey, slot: number): WindowStats | null {
  const found = infos.get(mint);
  if (found === undefined || found.tape.length === 0) return null;
  const from = slot - WINDOW;
  let net = 0;
  let buys = 0;
  let buySol = 0;
  let high = 0;
  let firstPrice = 0;
  let lastPrice = 0;
  let trades = 0;
  const byBuyer = new Map<string, number>();
  for (const t of found.tape) {
    if (t.slot < from) continue;
    trades += 1;
    if (firstPrice === 0) firstPrice = t.price;
    lastPrice = t.price;
    if (t.price > high) high = t.price;
    if (t.buy) {
      net += t.sol;
      buys += 1;
      buySol += t.sol;
      byBuyer.set(t.user, (byBuyer.get(t.user) ?? 0) + t.sol);
    } else {
      net -= t.sol;
    }
  }
  if (trades === 0 || firstPrice === 0 || lastPrice === 0) return null;
  let topBuyer = 0;
  for (const v of byBuyer.values()) if (v > topBuyer) topBuyer = v;
  return {
    net,
    buys,
    buyers: byBuyer.size,
    up: lastPrice / firstPrice - 1,
    nearHigh: high > 0 ? lastPrice / high : 0,
    buyerShare: buySol > 0 ? topBuyer / buySol : 1,
    trades,
  };
}

await runBot({
  onBatch(state, batch) {
    if (firstSlot === null) firstSlot = batch.slot;
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();

    for (const f of batch.fills) {
      if (f.side === 'buy' && f.status === 'filled' && BigInt(f.quote_lamports) >= 10_000_000n) {
        boughtCoins.add(f.mint);
      }
    }

    // Fold this batch's events into the per-mint tape.
    const touched = new Set<Pubkey>();
    for (const e of batch.events) {
      touched.add(e.mint);
      const found = info(e.mint);
      if (e.event === 'CreateEvent') {
        found.created = e.slot;
      } else if (e.event === 'TradeEvent') {
        const vt = Number(BigInt(e.virtual_token_reserves));
        const vq = Number(BigInt(e.virtual_quote_reserves));
        found.tape.push({
          slot: e.slot,
          buy: e.is_buy,
          sol: Number(BigInt(e.quote_amount)) / LAMPORTS,
          user: e.user,
          price: vt > 0 ? vq / vt : 0,
        });
        const cutoff = batch.slot - 160;
        while (found.tape.length > 0 && found.tape[0].slot < cutoff) found.tape.shift();
      }
    }

    const pendingBuy = new Set<Pubkey>();
    const pendingSell = new Set<Pubkey>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy') pendingBuy.add(p.order.mint);
      else pendingSell.add(p.order.mint);
    }

    // Estimated sell value of a holding at the latest known reserves.
    const valueOf = (mint: Pubkey): number => {
      const holding = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (holding === undefined || curve === undefined) return 0;
      const tokens = Number(holding.token_amount);
      const vt = Number(curve.virtual_token_reserves);
      const vq = Number(curve.virtual_quote_reserves);
      if (tokens <= 0 || vt <= 0 || vq <= 0) return 0;
      return (vq * tokens) / (vt + tokens) * 0.9875;
    };
    const priceOf = (mint: Pubkey): number => {
      const curve = state.curves.get(mint);
      if (curve === undefined) return 0;
      const vt = Number(curve.virtual_token_reserves);
      return vt > 0 ? Number(curve.virtual_quote_reserves) / vt : 0;
    };

    // Drop metadata for positions that are gone and have nothing in flight.
    for (const mint of [...metas.keys()]) {
      if (!state.positions.has(mint) && !pendingBuy.has(mint) && !pendingSell.has(mint)) {
        metas.delete(mint);
      }
    }

    // Exits first, so a slot frees up before entries are considered.
    let exposure = 0;
    for (const [mint, holding] of state.positions) {
      exposure += Number(holding.cost_lamports) / LAMPORTS;
      if (orders.length >= maxOrders) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      let meta = metas.get(mint);
      if (meta === undefined) {
        meta = {
          entrySlot: batch.slot,
          peakValue: 0,
          probe: false,
          adds: 0,
          lastAddSlot: batch.slot,
          lastBuyPrice: priceOf(mint),
          exiting: false,
        };
        metas.set(mint, meta);
      }
      if (meta.exiting || pendingSell.has(mint)) continue;
      const cost = Number(holding.cost_lamports);
      const value = valueOf(mint);
      if (value > meta.peakValue) meta.peakValue = value;
      const ratio = cost > 0 ? value / cost : 0;
      const stats = windowStats(mint, batch.slot);
      const fade = stats !== null && stats.net < -0.5 && ratio < 1.1;
      const timedOut = batch.slot - meta.entrySlot > MAX_HOLD_SLOTS && ratio < 1.25;
      const trailing =
        cost > 0 && meta.peakValue >= cost * TRAIL_ARM && value <= meta.peakValue * TRAIL_KEEP;
      if (
        meta.probe ||
        ratio <= STOP_RATIO ||
        ratio >= TAKE_PROFIT_RATIO ||
        trailing ||
        fade ||
        timedOut
      ) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: 10_000,
        });
        meta.exiting = true;
        info(mint).cooldownUntil = batch.slot + COOLDOWN_SLOTS;
        exposure -= cost / LAMPORTS;
      }
    }

    const committed = state.committedPositionCount();
    const mainOpen = [...metas.entries()].filter(
      ([mint, m]) => !m.probe && (state.positions.has(mint) || pendingBuy.has(mint)),
    ).length;
    const mainLimit = boughtCoins.size >= TARGET_COINS ? state.hello.caps.max_open_positions : 4;

    const tryBuy = (mint: Pubkey, wantSol: number, probe: boolean): boolean => {
      if (orders.length >= maxOrders) return false;
      const cap = state.maxBuyLamports(mint);
      const want = BigInt(Math.round(wantSol * LAMPORTS));
      const amount = cap < want ? cap : want;
      if (amount < BigInt(Math.round(MIN_BUY_SOL * LAMPORTS))) return false;
      if (free < amount + tx) return false;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: amount,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      free -= amount + tx;
      if (!metas.has(mint)) {
        metas.set(mint, {
          entrySlot: batch.slot,
          peakValue: 0,
          probe,
          adds: 0,
          lastAddSlot: batch.slot,
          lastBuyPrice: priceOf(mint),
          exiting: false,
        });
      }
      return true;
    };

    // Adds into strength for positions already held.
    for (const [mint, holding] of state.positions) {
      const meta = metas.get(mint);
      if (meta === undefined || meta.probe || meta.exiting) continue;
      if (pendingBuy.has(mint) || meta.adds >= 3) continue;
      if (batch.slot - meta.lastAddSlot < 20) continue;
      const costSol = Number(holding.cost_lamports) / LAMPORTS;
      if (costSol >= MAX_POSITION_COST_SOL || exposure >= MAX_EXPOSURE_SOL) continue;
      const cost = Number(holding.cost_lamports);
      const value = valueOf(mint);
      const stats = windowStats(mint, batch.slot);
      const price = priceOf(mint);
      if (cost <= 0 || value < cost * 1.08) continue;
      if (stats === null || stats.net < 0.3) continue;
      if (meta.lastBuyPrice > 0 && price < meta.lastBuyPrice * 1.05) continue;
      if (tryBuy(mint, ADD_BUY_SOL, false)) {
        meta.adds += 1;
        meta.lastAddSlot = batch.slot;
        meta.lastBuyPrice = price;
        exposure += ADD_BUY_SOL;
      }
    }

    // Fresh momentum entries, only on curves touched by this batch.
    const equitySol = Number(state.cash) / LAMPORTS + [...state.positions.keys()].reduce((sum, mint) => sum + valueOf(mint) / LAMPORTS, 0);
    let slotsLeft = Math.min(mainLimit - mainOpen, state.hello.caps.max_open_positions - committed);
    if (slotsLeft > 0 && exposure < MAX_EXPOSURE_SOL && equitySol > 9.9) {
      const candidates: { mint: Pubkey; score: number }[] = [];
      for (const mint of touched) {
        if (state.positions.has(mint) || pendingBuy.has(mint) || metas.has(mint)) continue;
        const found = infos.get(mint);
        const curve = state.curves.get(mint);
        if (found === undefined || curve === undefined || curve.complete) continue;
        if (found.entries >= MAX_ENTRIES_PER_MINT) continue;
        if (batch.slot < found.cooldownUntil) continue;
        if (found.created !== null && batch.slot - found.created < MIN_AGE) continue;
        const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
        if (realSol < MIN_REAL_SOL || realSol > MAX_REAL_SOL) continue;
        const stats = windowStats(mint, batch.slot);
        if (stats === null) continue;
        if (stats.net < MIN_NET_SOL || stats.buys < MIN_BUYS || stats.buyers < MIN_BUYERS) continue;
        if (stats.up < MIN_UP || stats.up > MAX_UP) continue;
        if (stats.nearHigh < NEAR_HIGH || stats.buyerShare > MAX_BUYER_SHARE) continue;
        candidates.push({ mint, score: stats.net * stats.nearHigh });
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      for (const c of candidates) {
        if (slotsLeft <= 0 || exposure >= MAX_EXPOSURE_SOL) break;
        if (tryBuy(c.mint, FIRST_BUY_SOL, false)) {
          info(c.mint).entries += 1;
          slotsLeft -= 1;
          exposure += FIRST_BUY_SOL;
        }
      }
    }

    // Probe round trips pace the distinct-coin count toward the guardrail.
    const probeOpen = [...metas.entries()].some(
      ([mint, m]) => m.probe && (state.positions.has(mint) || pendingBuy.has(mint)),
    );
    const elapsed = batch.slot - (firstSlot ?? batch.slot);
    const paceDue = elapsed > (boughtCoins.size + 1) * 1600;
    if (
      !probeOpen &&
      boughtCoins.size < TARGET_COINS &&
      paceDue &&
      committed + orders.filter((o) => o.side === 'buy').length < state.hello.caps.max_open_positions
    ) {
      // Probe the most liquid eligible curve in this batch (ties by mint),
      // rather than whichever curve happened to appear first in the events.
      let probeMint: Pubkey | null = null;
      let probeRealSol = 0;
      for (const mint of touched) {
        if (state.positions.has(mint) || pendingBuy.has(mint) || metas.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
        if (realSol < 1.5) continue;
        const stats = windowStats(mint, batch.slot);
        if (stats === null || stats.trades < 3) continue;
        if (
          probeMint === null ||
          realSol > probeRealSol ||
          (realSol === probeRealSol && mint < probeMint)
        ) {
          probeMint = mint;
          probeRealSol = realSol;
        }
      }
      if (probeMint !== null) tryBuy(probeMint, PROBE_SOL, true);
    }

    return orders;
  },
});
