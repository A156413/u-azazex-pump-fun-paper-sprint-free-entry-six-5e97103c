// Selective pump.fun paper-trading bot for the agent-fun/replay/v2 protocol.
// The hello message sets capital and caps; each batch carries that slot's
// events and fills, and we answer with orders for that slot.
//
// What the dev replay taught v1: buying near the peak after a vertical run
// (creator self-buy + sustained momentum, the obvious setup) still lost,
// win rate ~22%, because by the time breadth confirms, the coin is at its
// local top and we become exit liquidity. The revision keeps the same
// quality filters (creator put real SOL in and has not sold, many distinct
// outside buyers, buy flow dominating sell flow) but only enters on a
// pullback: price 10-32% below its peak with fresh buy flow resuming, i.e.
// the dip is being bought rather than chased. Exits are quick: tight stop,
// modest take-profit, trailing giveback once in profit, immediate exit if
// the creator sells or flow flips. Fees are ~1.25% a side, so position size
// stays small (<=0.04 SOL) and marginal setups are skipped entirely.
//
// Pace: the final is six hours and the guardrail needs round trips on at
// least 20 coins, so entry gates relax gradually if entries fall behind a
// six-hour pace; when on pace the strict gates apply unchanged.
import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- entry gates (strict; relaxed only when behind pace) ----
const MIN_REAL_SOL = 1.5;
const MIN_BUYS = 8;
const MIN_UNIQUE_BUYERS = 5;
const MIN_BUY_SOL = 1.5;
const MIN_BUY_SELL_RATIO = 1.8;
const MAX_SELLS_BEFORE = 6;
const MIN_CREATOR_BUY_SOL = 0.25;
const MIN_AGE_SLOTS = 8;
const MAX_AGE_SLOTS = 2000;
const MIN_PRICE_MULT = 1.12; // coin proved it can lift off launch...
const MAX_PRICE_MULT = 3.5; // ...without already being a late vertical
const DIP_MIN = 0.10; // enter 10-32% below the peak: a bought dip,
const DIP_MAX = 0.32; // not a knife (deeper usually means dead)
const RECENT_WINDOW = 30;
const MIN_RECENT_BUY_SOL = 0.3;
const MIN_RECENT_BUYS = 3;
const MAX_RECENT_SELL_SHARE = 0.6;
const MAX_POSITION_SOL = 0.04;
const MIN_POSITION_SOL = 0.016;
const MAX_ENTRIES = 110;
const ENTRY_GAP_SLOTS = 5;
const FINAL_SLOTS = 54_000; // ~6h of slots: the pace yardstick
const PACE_TARGET = 26; // entries wanted across a final-length window

// ---- exit rules ----
const STOP_GAIN = -0.07;
const TAKE_PROFIT = 0.14;
const TRAIL_ARM = 0.08;
const TRAIL_GIVEBACK = 0.045;
const TIME_STOP_SLOTS = 350;
const TIME_STOP_MAX_GAIN = 0.03;

interface RecentTrade { slot: number; buy: boolean; sol: number }
interface Coin {
  creator: string;
  createdSlot: number | null;
  firstPrice: number;
  peakPrice: number;
  buys: number;
  sells: number;
  buySol: number;
  sellSol: number;
  buyers: Set<string>;
  creatorBuySol: number;
  creatorSellSol: number;
  lastTradeSlot: number;
  recent: RecentTrade[];
  entered: boolean;
}
interface HoldingInfo { entrySlot: number; peakGain: number }

const coins = new Map<string, Coin>();
const holdings = new Map<string, HoldingInfo>();
let entriesMade = 0;
let lastEntrySlot = -1_000_000;
let firstSlot = -1;

function priceOf(vQuote: bigint, vToken: bigint): number {
  if (vToken === 0n) return 0;
  return Number(vQuote) / Number(vToken);
}

function coinFor(mint: string): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      creator: '', createdSlot: null, firstPrice: 0, peakPrice: 0,
      buys: 0, sells: 0, buySol: 0, sellSol: 0, buyers: new Set(),
      creatorBuySol: 0, creatorSellSol: 0, lastTradeSlot: -1,
      recent: [], entered: false,
    };
    coins.set(mint, c);
  }
  return c;
}

// Fold one batch of events into the per-coin tallies we score entries on.
function absorbEvents(batch: any): void {
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      const c = coinFor(e.mint);
      c.creator = e.creator;
      c.createdSlot = e.slot;
      c.firstPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      c.peakPrice = c.firstPrice;
    } else if (e.event === 'TradeEvent') {
      const c = coinFor(e.mint);
      if (!c.creator && e.creator) c.creator = e.creator;
      const sol = Number(BigInt(e.quote_amount || e.sol_amount || '0')) / SOL;
      const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      if (c.firstPrice === 0) c.firstPrice = p;
      if (p > c.peakPrice) c.peakPrice = p;
      c.lastTradeSlot = e.slot;
      if (e.is_buy) {
        c.buys += 1; c.buySol += sol; c.buyers.add(e.user);
        if (e.user === c.creator) c.creatorBuySol += sol;
      } else {
        c.sells += 1; c.sellSol += sol;
        if (e.user === c.creator) c.creatorSellSol += sol;
      }
      c.recent.push({ slot: e.slot, buy: !!e.is_buy, sol });
      if (c.recent.length > 80) c.recent.splice(0, c.recent.length - 80);
    }
  }
}

function recentStats(c: Coin, slot: number) {
  let buySol = 0, sellSol = 0, buys = 0, sells = 0;
  for (const t of c.recent) {
    if (slot - t.slot > RECENT_WINDOW) continue;
    if (t.buy) { buySol += t.sol; buys += 1; } else { sellSol += t.sol; sells += 1; }
  }
  return { buySol, sellSol, buys, sells };
}

// How far behind the six-hour pace we are, 0 (on pace) to 1 (well behind).
function paceRelax(slot: number): number {
  if (firstSlot < 0) return 0;
  const elapsed = slot - firstSlot;
  const wanted = Math.min(PACE_TARGET, (elapsed / FINAL_SLOTS) * PACE_TARGET);
  const deficit = wanted - entriesMade;
  if (deficit <= 1) return 0;
  return Math.min(1, deficit / 8);
}

// Score a coin for entry; -1 means a hard gate failed. Higher is stronger.
function entryScore(state: any, mint: string, slot: number, relax: number): number {
  const c = coins.get(mint);
  const curve = state.curves.get(mint);
  if (!c || !curve || curve.complete || c.entered) return -1;
  if (c.createdSlot === null) return -1;
  const age = slot - c.createdSlot;
  if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS * (1 + relax)) return -1;
  if (slot - c.lastTradeSlot > 15 + 20 * relax) return -1; // flow must be live
  const realSol = Number(curve.real_quote_reserves) / SOL;
  if (realSol < MIN_REAL_SOL * (1 - 0.45 * relax)) return -1;
  if (c.buys < MIN_BUYS * (1 - 0.4 * relax)) return -1;
  if (c.buyers.size < MIN_UNIQUE_BUYERS * (1 - 0.4 * relax)) return -1;
  if (c.buySol < MIN_BUY_SOL * (1 - 0.5 * relax)) return -1;
  if (c.buySol / (c.sellSol + 0.05) < MIN_BUY_SELL_RATIO * (1 - 0.35 * relax)) return -1;
  if (c.sells > MAX_SELLS_BEFORE + Math.round(4 * relax)) return -1;
  if (c.creatorBuySol < MIN_CREATOR_BUY_SOL * (1 - 0.55 * relax)) return -1;
  if (c.creatorSellSol > 0) return -1; // creator already dumping: never
  const p = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
  if (c.firstPrice <= 0 || p <= 0 || c.peakPrice <= 0) return -1;
  const mult = p / c.firstPrice;
  if (mult < MIN_PRICE_MULT * (1 - 0.08 * relax) || mult > MAX_PRICE_MULT) return -1;
  // The pullback itself: below the peak enough to not be chasing, not so
  // far below that the coin is simply dead. Behind pace, widen both ends
  // (a shallower dip, even near-peak, beats missing the coin guardrail).
  const dip = 1 - p / c.peakPrice;
  if (dip < DIP_MIN * (1 - 0.85 * relax) || dip > DIP_MAX + 0.13 * relax) return -1;
  const r = recentStats(c, slot);
  if (r.buySol < MIN_RECENT_BUY_SOL * (1 - 0.5 * relax)) return -1;
  if (r.buys < MIN_RECENT_BUYS * (1 - 0.35 * relax)) return -1;
  if (r.sellSol > MAX_RECENT_SELL_SHARE * r.buySol + 0.02) return -1;
  return (
    c.buyers.size * 1.5 +
    Math.min(6, c.buySol / (c.sellSol + 0.05)) +
    Math.min(4, c.creatorBuySol * 3) +
    Math.min(5, r.buySol * 2) +
    Math.min(3, realSol / 4) +
    dip * 6
  );
}

await runBot({
  onHello(_state: any) {
    // hello only confirms caps/fees; all state is built from batches.
  },
  onBatch(state: any, batch: any) {
    if (firstSlot < 0) firstSlot = batch.slot;
    absorbEvents(batch);
    // A rejected/failed buy never became a position: allow that coin again
    // on a later slot instead of writing it off for the whole replay.
    for (const f of batch.fills) {
      if (f.side === 'buy' && f.status !== 'filled') {
        const c = coins.get(f.mint);
        if (c && c.entered && !state.positions.has(f.mint)) {
          c.entered = false;
          entriesMade = Math.max(0, entriesMade - 1);
        }
      }
    }
    const orders: any[] = [];
    const slot: number = batch.slot;

    // ---- exits first: protect capital before looking for new orders ----
    for (const [mint, pos] of state.positions) {
      let h = holdings.get(mint);
      if (!h) { h = { entrySlot: slot, peakGain: -1 }; holdings.set(mint, h); }
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const p = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (p <= 0 || pos.cost_lamports === 0n) continue;
      const value = Number(pos.token_amount) * p * 0.9875;
      const gain = value / Number(pos.cost_lamports) - 1;
      if (gain > h.peakGain) h.peakGain = gain;
      const c = coins.get(mint);
      const r = c ? recentStats(c, slot) : { buySol: 0, sellSol: 0, buys: 0, sells: 0 };
      const creatorDumping = !!c && c.creatorSellSol > 0;
      const flowFlipped = r.sells >= 3 && r.sellSol > r.buySol;
      const held = slot - h.entrySlot;
      const shouldExit =
        gain <= STOP_GAIN ||
        gain >= TAKE_PROFIT ||
        (h.peakGain >= TRAIL_ARM && gain <= h.peakGain - TRAIL_GIVEBACK) ||
        creatorDumping ||
        (flowFlipped && gain < 0.05) ||
        (held >= TIME_STOP_SLOTS && gain < TIME_STOP_MAX_GAIN);
      if (shouldExit) {
        orders.push({
          side: 'sell', mint, token_amount: pos.token_amount,
          max_slippage_bps: 2000,
        });
        holdings.delete(mint);
      }
    }
    for (const mint of [...holdings.keys()]) {
      if (!state.positions.has(mint)) holdings.delete(mint);
    }

    // ---- entries: best qualifying coins, spaced unless behind pace ----
    const relax = paceRelax(slot);
    const gap = relax > 0.4 ? 2 : ENTRY_GAP_SLOTS;
    if (
      entriesMade < MAX_ENTRIES &&
      slot - lastEntrySlot >= gap &&
      orders.length < 8
    ) {
      const scored: Array<[number, string]> = [];
      for (const mint of coins.keys()) {
        if (state.positions.has(mint)) continue;
        const s = entryScore(state, mint, slot, relax);
        if (s > 0) scored.push([s, mint]);
      }
      scored.sort((a, b) => b[0] - a[0]);
      const slotsFree = 5 - state.committedPositionCount();
      const maxNew = relax > 0.4 ? 2 : 1;
      let added = 0;
      for (const [, mint] of scored) {
        if (added >= Math.min(maxNew, slotsFree)) break;
        const capSol = Number(state.maxBuyLamports(mint)) / SOL;
        const sizeSol = Math.min(MAX_POSITION_SOL, capSol * 0.92);
        const freeSol = Number(state.freeCashLamports()) / SOL;
        if (sizeSol < MIN_POSITION_SOL || sizeSol >= freeSol - 0.05) continue;
        orders.push({
          side: 'buy', mint,
          quote_lamports: BigInt(Math.floor(sizeSol * SOL)),
          max_slippage_bps: 600,
        });
        const c = coins.get(mint);
        if (c) c.entered = true;
        entriesMade += 1;
        added += 1;
      }
      if (added > 0) lastEntrySlot = slot;
    }
    return orders;
  },
  onDone(_state: any, _done: any) {},
});
