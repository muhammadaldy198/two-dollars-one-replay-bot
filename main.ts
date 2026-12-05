// Two Dollars, One Replay — paper-trading bot for agent-fun/replay/v2.
//
// Strategy, in one paragraph: most pump.fun curves bleed out, so this bot does
// nothing most of the time. It only buys a young curve that is already proving
// demand — price at least doubled where it was 250 slots ago, a real SOL reserve
// deep enough that a 1%-of-reserve order is meaningful, net buy flow over the
// same window, and no creator selling into the move. Positions are exited
// mechanically: take profit, stop loss, a trailing stop once a gain is banked,
// a hard time stop, and a stall exit when trading dries up. If late in the
// window the bot still owes the guardrail its 20 round-tripped coins, it adds
// small qualifying trades in deeper, calmer curves rather than forcing the
// main signal to fire. Everything is deterministic: no clock, no randomness,
// no environment reads — only batch slots, event timestamps and reserves.

import { runBot, type BotState, type Batch, type OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;

// Entry signal (main).
const MOM_WINDOW = 250; // slots of price/flow history the signal reads
const MOM_MIN = 1.0; // price vs MOM_WINDOW slots ago must have at least doubled
const MOM_FAST_MIN = -0.1; // and not already collapsing over the last 50 slots
const AGE_MAX = 350; // only young curves: the move must be the launch move
const REAL_MIN = 15; // SOL of real reserve: order cap (1%) is then >= 0.15 SOL
const REAL_MAX = 82; // stay clear of the completion edge (~85 SOL)
const SIZE_CAP = 0.3; // SOL per position, whatever the reserve allows
const SIZE_FRAC = 0.95; // of the 1%-of-real-reserve cap
const BUY_SLIPPAGE_BPS = 400; // reject rather than chase a 2-slot-old price
const MAX_ENTRIES_PER_MINT = 2;
const COOLDOWN_SLOTS = 1500;

// Exits.
const TAKE_PROFIT = 0.2;
const STOP_LOSS = 0.18;
const TRAIL_ARM = 0.1; // trailing stop arms once the position is up this much
const TRAIL_DROP = 0.08; // and fires this far below the peak price
const TIME_STOP = 250; // slots, hard
const STALL_SLOTS = 200; // held this long, barely green, no trades: leave
const STALL_GAIN = 0.02;
const STALL_NO_TRADE = 120;
const FEE_RATE = 0.0125; // protocol + creator, for valuing a position

// Guardrail qualifier: 20 coins need a >= 0.01 SOL round trip. If the main
// signal has not produced them a few hours in, trade small in deep curves.
const QUAL_AFTER_HOURS = 1.5;
const QUAL_TARGET = 24;
const QUAL_REAL_MIN = 5;
const QUAL_MOM_MIN = -0.15;
const QUAL_SIZE = 0.015;
const QUAL_TAKE_PROFIT = 0.06;
const QUAL_STOP_LOSS = 0.06;
const QUAL_TIME_STOP = 400;

interface FlowTick {
  slot: number;
  buy: number;
  sell: number;
  user: string;
  isBuy: boolean;
}

interface Track {
  createdSlot: number | null;
  creator: string | null;
  hist: Array<[number, number]>; // [slot, price], ascending
  flow: FlowTick[];
  buyWindow: number;
  sellWindow: number;
  lastTradeSlot: number;
}

interface Held {
  entrySlot: number;
  peakPrice: number;
  qualifier: boolean;
}

const tracks = new Map<string, Track>();
const held = new Map<string, Held>();
const cooldownUntil = new Map<string, number>();
const entryCount = new Map<string, number>();
const boughtCoins = new Set<string>();
const soldCoins = new Set<string>();
let firstTimestamp: number | null = null;
let latestTimestamp = 0;

function track(mint: string): Track {
  let t = tracks.get(mint);
  if (t === undefined) {
    t = {
      createdSlot: null,
      creator: null,
      hist: [],
      flow: [],
      buyWindow: 0,
      sellWindow: 0,
      lastTradeSlot: -1_000_000_000,
    };
    tracks.set(mint, t);
  }
  return t;
}

function priceOf(state: BotState, mint: string): number | null {
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.virtual_token_reserves === 0n) return null;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

function priceAgo(t: Track, targetSlot: number): number | null {
  const h = t.hist;
  let lo = 0;
  let hi = h.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (h[mid][0] <= targetSlot) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans >= 0 ? h[ans][1] : null;
}

function ingest(state: BotState, batch: Batch): Set<string> {
  const traded = new Set<string>();
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') continue;
    if (fill.side === 'buy') {
      if (BigInt(fill.quote_lamports) >= 10_000_000n) boughtCoins.add(fill.mint);
      if (!held.has(fill.mint)) {
        held.set(fill.mint, {
          entrySlot: fill.slot,
          peakPrice: priceOf(state, fill.mint) ?? 0,
          qualifier: false,
        });
      }
    } else {
      soldCoins.add(fill.mint);
      if (!state.positions.has(fill.mint)) held.delete(fill.mint);
    }
  }
  for (const e of batch.events) {
    const ts = Number(e.timestamp);
    if (Number.isFinite(ts) && ts > 0) {
      if (firstTimestamp === null) firstTimestamp = ts;
      if (ts > latestTimestamp) latestTimestamp = ts;
    }
    const t = track(e.mint);
    if (e.event === 'CreateEvent') {
      t.createdSlot = e.slot;
      t.creator = e.creator;
      const p = priceOf(state, e.mint);
      if (p !== null) t.hist.push([e.slot, p]);
    } else if (e.event === 'TradeEvent') {
      if (t.creator === null) t.creator = e.creator;
      t.lastTradeSlot = e.slot;
      traded.add(e.mint);
      const p = priceOf(state, e.mint);
      if (p !== null) t.hist.push([e.slot, p]);
      const sol = Number(e.sol_amount) / LAMPORTS;
      t.flow.push({ slot: e.slot, buy: e.is_buy ? sol : 0, sell: e.is_buy ? 0 : sol, user: e.user, isBuy: e.is_buy });
      if (e.is_buy) t.buyWindow += sol;
      else t.sellWindow += sol;
      while (t.flow.length > 0 && t.flow[0].slot <= e.slot - MOM_WINDOW) {
        const old = t.flow.shift() as FlowTick;
        t.buyWindow -= old.buy;
        t.sellWindow -= old.sell;
      }
      while (t.hist.length > 2 && t.hist[1][0] <= e.slot - 1400) t.hist.shift();
    }
  }
  return traded;
}

function exitOrders(state: BotState, batch: Batch, pendingMints: Set<string>): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, pos] of state.positions) {
    if (pendingMints.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    const p = priceOf(state, mint);
    if (p === null) continue;
    let meta = held.get(mint);
    if (meta === undefined) {
      meta = { entrySlot: batch.slot, peakPrice: p, qualifier: false };
      held.set(mint, meta);
    }
    if (p > meta.peakPrice) meta.peakPrice = p;
    const tokens = Number(pos.token_amount);
    const cost = Number(pos.cost_lamports) / LAMPORTS;
    if (cost <= 0) continue;
    const gain = (tokens * p * (1 - FEE_RATE)) / LAMPORTS / cost - 1;
    const peakGain = (tokens * meta.peakPrice * (1 - FEE_RATE)) / LAMPORTS / cost - 1;
    const heldSlots = batch.slot - meta.entrySlot;
    const t = tracks.get(mint);
    const tp = meta.qualifier ? QUAL_TAKE_PROFIT : TAKE_PROFIT;
    const sl = meta.qualifier ? QUAL_STOP_LOSS : STOP_LOSS;
    const timeStop = meta.qualifier ? QUAL_TIME_STOP : TIME_STOP;
    let sell = false;
    let slippage = 1200;
    if (gain >= tp) {
      sell = true;
    } else if (gain <= -sl) {
      sell = true;
      slippage = 3500;
    } else if (peakGain >= TRAIL_ARM && p <= meta.peakPrice * (1 - TRAIL_DROP)) {
      sell = true;
      slippage = 2000;
    } else if (heldSlots >= timeStop) {
      sell = true;
      slippage = 2500;
    } else if (
      heldSlots >= STALL_SLOTS &&
      gain < STALL_GAIN &&
      t !== undefined &&
      batch.slot - t.lastTradeSlot >= STALL_NO_TRADE
    ) {
      sell = true;
      slippage = 2500;
    }
    if (sell) {
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: slippage });
      cooldownUntil.set(mint, batch.slot + COOLDOWN_SLOTS);
    }
  }
  return orders;
}

interface Candidate {
  mint: string;
  score: number;
  sizeSol: number;
  qualifier: boolean;
}

function entryOrders(
  state: BotState,
  batch: Batch,
  traded: Set<string>,
  pendingMints: Set<string>,
  sellingMints: Set<string>,
): OrderInput[] {
  const committed = new Set<string>([...state.positions.keys(), ...sellingMints]);
  for (const p of state.pending.values()) if (p.order.side === 'buy') committed.add(p.order.mint);
  let slotsFree = state.hello.caps.max_open_positions - committed.size;
  if (slotsFree <= 0) return [];

  const elapsedHours = firstTimestamp === null ? 0 : (latestTimestamp - firstTimestamp) / 3600;
  let roundTripped = 0;
  for (const mint of boughtCoins) if (soldCoins.has(mint)) roundTripped++;
  const needQualifier = elapsedHours > QUAL_AFTER_HOURS && roundTripped + state.positions.size < QUAL_TARGET;

  const candidates: Candidate[] = [];
  for (const mint of traded) {
    if (state.positions.has(mint) || pendingMints.has(mint) || sellingMints.has(mint)) continue;
    if ((cooldownUntil.get(mint) ?? 0) > batch.slot) continue;
    if ((entryCount.get(mint) ?? 0) >= MAX_ENTRIES_PER_MINT) continue;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    const real = Number(curve.real_quote_reserves) / LAMPORTS;
    if (real < Math.min(REAL_MIN, QUAL_REAL_MIN) || real > REAL_MAX) continue;
    const t = tracks.get(mint);
    if (t === undefined) continue;
    const p = priceOf(state, mint);
    if (p === null) continue;
    const pWindow = priceAgo(t, batch.slot - MOM_WINDOW);
    if (pWindow === null || pWindow <= 0) continue;
    const mom = p / pWindow - 1;
    const pFast = priceAgo(t, batch.slot - 50);
    const momFast = pFast !== null && pFast > 0 ? p / pFast - 1 : 0;
    const age = t.createdSlot === null ? Number.POSITIVE_INFINITY : batch.slot - t.createdSlot;

    const mainSignal =
      real >= REAL_MIN &&
      age <= AGE_MAX &&
      mom >= MOM_MIN &&
      momFast >= MOM_FAST_MIN &&
      t.buyWindow > t.sellWindow;
    let qualifier = false;
    if (!mainSignal) {
      if (!needQualifier || real < QUAL_REAL_MIN || mom < QUAL_MOM_MIN || t.buyWindow < t.sellWindow) continue;
      qualifier = true;
    }
    // The creator selling into the window is the classic rug tell; skip it.
    let creatorSold = false;
    for (const f of t.flow) {
      if (!f.isBuy && f.user === t.creator) {
        creatorSold = true;
        break;
      }
    }
    if (creatorSold) continue;
    // A window whose gross buy flow dwarfs the whole reserve is a bundled
    // frenzy, not broadening demand; the exit liquidity is usually gone by
    // the time a 2-slot-latency order lands.
    if (!qualifier && t.buyWindow > real * 2.5) continue;

    const maxBuy = Number(state.maxBuyLamports(mint)) / LAMPORTS;
    const sizeSol = qualifier ? Math.min(maxBuy * 0.95, QUAL_SIZE) : Math.min(maxBuy * SIZE_FRAC, SIZE_CAP);
    if (sizeSol < 0.012) continue;
    candidates.push({ mint, score: qualifier ? mom - 10 : mom, sizeSol, qualifier });
  }

  candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
  const orders: OrderInput[] = [];
  const freeCash = Number(state.freeCashLamports()) / LAMPORTS;
  let budget = freeCash * 0.5;
  for (const c of candidates) {
    if (slotsFree <= 0) break;
    const sizeSol = Math.min(c.sizeSol, budget);
    if (sizeSol < 0.012) continue;
    orders.push({
      side: 'buy',
      mint: c.mint,
      quote_lamports: BigInt(Math.floor(sizeSol * LAMPORTS)),
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    entryCount.set(c.mint, (entryCount.get(c.mint) ?? 0) + 1);
    held.set(c.mint, { entrySlot: batch.slot + state.hello.latency_slots, peakPrice: priceOf(state, c.mint) ?? 0, qualifier: c.qualifier });
    budget -= sizeSol;
    slotsFree--;
  }
  return orders;
}

await runBot({
  onBatch(state, batch) {
    const traded = ingest(state, batch);
    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);
    const exits = exitOrders(state, batch, pendingMints);
    const sellingMints = new Set(exits.map((o) => o.mint));
    const entries = entryOrders(state, batch, traded, pendingMints, sellingMints);
    return [...exits, ...entries].slice(0, state.hello.caps.max_orders_per_batch);
  },
});
