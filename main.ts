// Runner-momentum paper bot for agent-fun/replay/v2.
//
// Idea: a young bonding curve that has already doubled while real SOL keeps
// flowing in is showing genuine demand, not just a launch spike. Buy those
// curves in size, cut losers at -18%, and let winners run: once a position
// is up 30% a 15% trailing stop replaces any fixed take-profit, so a coin
// that keeps climbing is held instead of sold at an arbitrary target.
// Positions that go nowhere are recycled after a long time stop so the
// five slots keep working on fresh curves.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// Entry filters: young curve, real money in it, proven momentum.
const MAX_AGE_SLOTS = 350;
const MIN_REAL_SOL = 15;
const MAX_REAL_SOL = 82;
const MOMENTUM_SLOTS = 250;
const MOMENTUM_MIN_RATIO = 2.0;
const RECENT_SLOTS = 50;
const RECENT_MIN_RATIO = 0.92; // not collapsing over the last 50 slots
const RECENT_MAX_RATIO = 3.5; // but not a vertical blow-off either: buying
// the top of a 3.5x-in-50-slots spike pays the exit liquidity of everyone
// who got in earlier, and the 2-slot latency makes the fill worse still.
const FLOW_SLOTS = 100;
const FLOW_MIN_RATIO = 1.15; // net buy flow must beat sell flow

// Sizing: up to 0.8 SOL, still under 95% of the 1%-of-reserve order cap.
const SIZE_CAP_SOL = 0.8;
const SIZE_CAP_SHARE = 0.95;
const MIN_SIZE_SOL = 0.05;
const CASH_FLOOR_SOL = 0.25;

// Exits.
const STOP_RATIO = 0.82; // -18% hard stop
const TRAIL_ARM_RATIO = 1.3; // trailing stop arms at +30%
const TRAIL_DROP = 0.85; // sell 15% below the peak mark
const TIME_STOP_SLOTS = 1500;
const STALE_SLOTS = 350; // no trades at all and underwater: leave

// Qualifier trades: only late, only if the 20-coin round-trip bar is at
// risk, and only in small size so they cannot hurt the book.
const QUALIFIER_AFTER_SLOTS = 26000;
const QUALIFIER_TARGET_COINS = 24;
const QUALIFIER_SIZE_SOL = 0.02;
const QUALIFIER_TP = 1.12;
const QUALIFIER_SL = 0.9;
const QUALIFIER_TIME = 300;

const BUY_SLIPPAGE_BPS = 1200;
const SELL_SLIPPAGE_BPS = 2500;
const SELL_FEE_SHARE = 0.9875; // ~1.25% curve fees on the way out

interface Tick {
  slot: number;
  price: number;
}

interface Flow {
  slot: number;
  buy: number;
  sell: number;
}

interface CurveMemory {
  createdSlot: number | null;
  creator: string | null;
  creatorSold: boolean;
  complete: boolean;
  lastTradeSlot: number;
  ticks: Tick[];
  flows: Flow[];
}

interface PositionMemory {
  entrySlot: number;
  peakRatio: number;
  qualifier: boolean;
}

const curves = new Map<string, CurveMemory>();
const positions = new Map<string, PositionMemory>();
const boughtMints = new Set<string>();
const roundTripped = new Set<string>();
const buyCooldownUntil = new Map<string, number>();
let firstSlot: number | null = null;

function memoryFor(mint: string): CurveMemory {
  let mem = curves.get(mint);
  if (!mem) {
    mem = {
      createdSlot: null,
      creator: null,
      creatorSold: false,
      complete: false,
      lastTradeSlot: -1,
      ticks: [],
      flows: [],
    };
    curves.set(mint, mem);
  }
  return mem;
}

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

// Price at or just before `slot`, from the ticks we kept.
function priceAt(mem: CurveMemory, slot: number): number | null {
  let found: number | null = null;
  for (const tick of mem.ticks) {
    if (tick.slot > slot) break;
    found = tick.price;
  }
  return found;
}

function ingest(batch: Batch): void {
  for (const event of batch.events) {
    const mem = memoryFor(event.mint);
    if (event.event === 'CreateEvent') {
      mem.createdSlot = event.slot;
      mem.creator = event.creator;
      const price = priceOf(BigInt(event.virtual_quote_reserves), BigInt(event.virtual_token_reserves));
      if (price > 0) mem.ticks.push({ slot: event.slot, price });
    } else if (event.event === 'TradeEvent') {
      if (mem.creator === null) mem.creator = event.creator;
      if (!event.is_buy && event.user === mem.creator) mem.creatorSold = true;
      mem.lastTradeSlot = event.slot;
      const price = priceOf(BigInt(event.virtual_quote_reserves), BigInt(event.virtual_token_reserves));
      if (price > 0) mem.ticks.push({ slot: event.slot, price });
      const amount = Number(BigInt(event.quote_amount)) / SOL;
      mem.flows.push({
        slot: event.slot,
        buy: event.is_buy ? amount : 0,
        sell: event.is_buy ? 0 : amount,
      });
    } else {
      mem.complete = true;
    }
  }
  // Keep only the history the filters look back over, plus one older tick
  // so priceAt still answers at the edge of the window.
  const cutoff = batch.slot - MOMENTUM_SLOTS - 120;
  for (const mem of curves.values()) {
    while (mem.ticks.length > 1 && mem.ticks[1].slot <= cutoff) mem.ticks.shift();
    while (mem.flows.length > 0 && mem.flows[0].slot < batch.slot - FLOW_SLOTS) mem.flows.shift();
  }
}

function noteFills(batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') {
      if (fill.side === 'buy') buyCooldownUntil.set(fill.mint, batch.slot + 80);
      continue;
    }
    if (fill.side === 'buy') {
      boughtMints.add(fill.mint);
      if (!positions.has(fill.mint)) {
        positions.set(fill.mint, {
          entrySlot: fill.slot,
          peakRatio: 1,
          qualifier: Number(BigInt(fill.quote_lamports)) / SOL <= QUALIFIER_SIZE_SOL * 1.5,
        });
      }
    } else {
      if (boughtMints.has(fill.mint)) roundTripped.add(fill.mint);
      positions.delete(fill.mint);
    }
  }
}

function pendingSides(state: BotState): { buys: Set<string>; sells: Set<string> } {
  const buys = new Set<string>();
  const sells = new Set<string>();
  for (const pending of state.pending.values()) {
    if (pending.order.side === 'buy') buys.add(pending.order.mint);
    else sells.add(pending.order.mint);
  }
  return { buys, sells };
}

// Estimated net value of a holding over its cost, fees on exit included.
function markRatio(state: BotState, mint: string): number | null {
  const holding = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (!holding || !curve || holding.cost_lamports === 0n) return null;
  const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
  if (price <= 0) return null;
  const value = Number(holding.token_amount) * price * SELL_FEE_SHARE;
  return value / Number(holding.cost_lamports);
}

function exitOrders(state: BotState, batch: Batch, pendingSells: Set<string>): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, holding] of state.positions) {
    if (pendingSells.has(mint)) continue;
    const mem = curves.get(mint);
    if (mem?.complete) continue;
    const ratio = markRatio(state, mint);
    if (ratio === null) continue;
    let pos = positions.get(mint);
    if (!pos) {
      pos = { entrySlot: batch.slot, peakRatio: ratio, qualifier: false };
      positions.set(mint, pos);
    }
    if (ratio > pos.peakRatio) pos.peakRatio = ratio;
    const heldSlots = batch.slot - pos.entrySlot;

    let leave = false;
    if (pos.qualifier) {
      leave =
        ratio >= QUALIFIER_TP ||
        ratio <= QUALIFIER_SL ||
        heldSlots >= QUALIFIER_TIME;
    } else {
      const trailing =
        pos.peakRatio >= TRAIL_ARM_RATIO && ratio <= pos.peakRatio * TRAIL_DROP;
      const timedOut =
        heldSlots >= TIME_STOP_SLOTS && ratio < TRAIL_ARM_RATIO;
      const stale =
        mem !== undefined &&
        batch.slot - mem.lastTradeSlot >= STALE_SLOTS &&
        ratio < 1;
      leave = ratio <= STOP_RATIO || trailing || timedOut || stale;
    }
    if (leave) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
    }
  }
  return orders;
}

interface Candidate {
  mint: string;
  score: number;
  sizeLamports: bigint;
  qualifier: boolean;
}

function flowRatio(mem: CurveMemory): number {
  let buy = 0;
  let sell = 0;
  for (const flow of mem.flows) {
    buy += flow.buy;
    sell += flow.sell;
  }
  if (buy <= 0) return 0;
  return buy / Math.max(sell, 0.001);
}

function candidates(state: BotState, batch: Batch, pendingBuys: Set<string>): Candidate[] {
  const found: Candidate[] = [];
  const elapsed = firstSlot === null ? 0 : batch.slot - firstSlot;
  const needQualifier =
    elapsed >= QUALIFIER_AFTER_SLOTS && roundTripped.size < QUALIFIER_TARGET_COINS;

  for (const [mint, curve] of state.curves) {
    if (curve.complete) continue;
    if (state.positions.has(mint) || pendingBuys.has(mint)) continue;
    if (boughtMints.has(mint)) continue;
    if ((buyCooldownUntil.get(mint) ?? -1) > batch.slot) continue;
    const mem = curves.get(mint);
    if (!mem || mem.createdSlot === null || mem.creatorSold) continue;

    const age = batch.slot - mem.createdSlot;
    const realSol = Number(curve.real_quote_reserves) / SOL;
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (price <= 0) continue;

    const capSol = Number(state.maxBuyLamports(mint)) / SOL;
    if (capSol < MIN_SIZE_SOL) continue;

    const momentumBase = priceAt(mem, batch.slot - MOMENTUM_SLOTS);
    const recentBase = priceAt(mem, batch.slot - RECENT_SLOTS);
    if (momentumBase === null || recentBase === null) continue;
    const momentum = price / momentumBase;
    const recent = price / recentBase;
    const flow = flowRatio(mem);

    const runner =
      age <= MAX_AGE_SLOTS &&
      realSol >= MIN_REAL_SOL &&
      realSol <= MAX_REAL_SOL &&
      momentum >= MOMENTUM_MIN_RATIO &&
      recent >= RECENT_MIN_RATIO &&
      recent <= RECENT_MAX_RATIO &&
      flow >= FLOW_MIN_RATIO;

    if (runner) {
      const sizeSol = Math.min(SIZE_CAP_SHARE * capSol, SIZE_CAP_SOL);
      if (sizeSol < MIN_SIZE_SOL) continue;
      found.push({
        mint,
        score: momentum * Math.min(flow, 4) * recent,
        sizeLamports: BigInt(Math.floor(sizeSol * SOL)),
        qualifier: false,
      });
    } else if (
      needQualifier &&
      age <= 900 &&
      realSol >= 8 &&
      realSol <= MAX_REAL_SOL &&
      momentum >= 1.3 &&
      recent >= 0.95 &&
      flow >= 1
    ) {
      const sizeSol = Math.min(SIZE_CAP_SHARE * capSol, QUALIFIER_SIZE_SOL);
      if (sizeSol < 0.011) continue;
      found.push({
        mint,
        score: -1 + momentum * 0.01, // qualifiers always rank below runners
        sizeLamports: BigInt(Math.floor(sizeSol * SOL)),
        qualifier: true,
      });
    }
  }
  found.sort((a, b) => b.score - a.score);
  return found;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (firstSlot === null) firstSlot = batch.slot;
    ingest(batch);
    noteFills(batch);

    const pending = pendingSides(state);
    const orders = exitOrders(state, batch, pending.sells);

    const maxPositions = state.hello.caps.max_open_positions;
    let committed = state.committedPositionCount();
    // Sells decided this batch free their slot only once filled, so they
    // do not open room for a buy in the same reply.
    let freeCash = Number(state.freeCashLamports()) / SOL;

    for (const candidate of candidates(state, batch, pending.buys)) {
      if (committed >= maxPositions) break;
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      const sizeSol = Number(candidate.sizeLamports) / SOL;
      if (freeCash - sizeSol < CASH_FLOOR_SOL) continue;
      orders.push({
        side: 'buy',
        mint: candidate.mint,
        quote_lamports: candidate.sizeLamports,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      committed += 1;
      freeCash -= sizeSol;
    }
    return orders;
  },
});
