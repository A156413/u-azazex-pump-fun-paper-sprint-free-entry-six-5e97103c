// Selective pump.fun paper-trading bot for the agent-fun/replay/v2 protocol.
// The hello message sets capital and caps; each batch carries that slot's
// events and fills, and we answer with orders for that slot. Strategy in one
// line: only buy coins where the creator put real SOL in early AND outside
// buyers kept coming in a sustained way, then leave fast when momentum dies.
// Few trades, small size, tight stops: fees are ~1.25% a side, so a coin must
// move several percent just to break even and marginal setups are skipped.
import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- entry gates (v1) ----
const MIN_REAL_SOL = 1.5; // curve must already hold real SOL (also lifts size cap)
const MIN_BUYS = 10;
const MIN_UNIQUE_BUYERS = 6;
const MIN_BUY_SOL = 2.2;
const MIN_BUY_SELL_RATIO = 2.8;
const MAX_SELLS_BEFORE = 3;
const MIN_CREATOR_BUY_SOL = 0.25;
const MIN_AGE_SLOTS = 8;
const MAX_AGE_SLOTS = 900;
const MIN_PRICE_MULT = 1.15; // proven lift off the launch price...
const MAX_PRICE_MULT = 2.6; // ...but not already vertical / late
const NEAR_PEAK = 0.92; // still close to its high, not rolling over
const RECENT_WINDOW = 30; // slots of "sustained" confirmation
const MIN_RECENT_BUY_SOL = 0.6;
const MIN_RECENT_BUYS = 4;
const MAX_RECENT_SELL_SHARE = 0.25;
const MAX_POSITION_SOL = 0.07;
const MIN_POSITION_SOL = 0.018;
const MAX_ENTRIES = 42;
const ENTRY_GAP_SLOTS = 12;

// ---- exit rules ----
const STOP_GAIN = -0.09;
const TAKE_PROFIT = 0.24;
const TRAIL_ARM = 0.12; // once up this much, protect it
const TRAIL_GIVEBACK = 0.07; // exit if gain falls this far below its peak
const TIME_STOP_SLOTS = 700;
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

// Score a coin for entry; -1 means a hard gate failed. Higher is stronger.
function entryScore(state: any, mint: string, slot: number, relax: number): number {
  const c = coins.get(mint);
  const curve = state.curves.get(mint);
  if (!c || !curve || curve.complete || c.entered) return -1;
  if (c.createdSlot === null) return -1;
  const age = slot - c.createdSlot;
  if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS * (1 + relax)) return -1;
  if (slot - c.lastTradeSlot > 15) return -1; // momentum must be live now
  const realSol = Number(curve.real_quote_reserves) / SOL;
  if (realSol < MIN_REAL_SOL * (1 - 0.4 * relax)) return -1;
  if (c.buys < MIN_BUYS * (1 - 0.4 * relax)) return -1;
  if (c.buyers.size < MIN_UNIQUE_BUYERS * (1 - 0.35 * relax)) return -1;
  if (c.buySol < MIN_BUY_SOL * (1 - 0.45 * relax)) return -1;
  if (c.buySol / (c.sellSol + 0.05) < MIN_BUY_SELL_RATIO * (1 - 0.35 * relax)) return -1;
  if (c.sells > MAX_SELLS_BEFORE + Math.round(3 * relax)) return -1;
  if (c.creatorBuySol < MIN_CREATOR_BUY_SOL * (1 - 0.5 * relax)) return -1;
  if (c.creatorSellSol > 0) return -1; // creator already dumping: never
  const p = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
  if (c.firstPrice <= 0 || p <= 0) return -1;
  const mult = p / c.firstPrice;
  if (mult < MIN_PRICE_MULT * (1 - 0.08 * relax) || mult > MAX_PRICE_MULT) return -1;
  if (p < NEAR_PEAK * c.peakPrice) return -1;
  const r = recentStats(c, slot);
  if (r.buySol < MIN_RECENT_BUY_SOL * (1 - 0.45 * relax)) return -1;
  if (r.buys < MIN_RECENT_BUYS * (1 - 0.3 * relax)) return -1;
  if (r.sellSol > MAX_RECENT_SELL_SHARE * r.buySol + 0.02) return -1;
  // Conviction: breadth of buyers, buy dominance, creator skin, fresh flow.
  return (
    c.buyers.size * 1.5 +
    Math.min(6, c.buySol / (c.sellSol + 0.05)) +
    Math.min(4, c.creatorBuySol * 3) +
    Math.min(5, r.buySol * 2) +
    Math.min(3, realSol / 4)
  );
}

await runBot({
  onHello(_state: any) {
    // hello only confirms caps/fees; all state is built from batches.
  },
  onBatch(state: any, batch: any) {
    absorbEvents(batch);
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
      // Mark value net of the sell-side curve fee we would pay to leave.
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
    // Drop bookkeeping for positions that are gone (filled sells / closes).
    for (const mint of [...holdings.keys()]) {
      if (!state.positions.has(mint)) holdings.delete(mint);
    }

    // ---- entries: at most one new coin per batch, spaced in slots ----
    const committed = state.committedPositionCount();
    if (
      entriesMade < MAX_ENTRIES &&
      committed < 4 &&
      slot - lastEntrySlot >= ENTRY_GAP_SLOTS &&
      orders.length < 8
    ) {
      // Guardrail needs >=20 coins round-tripped; if the replay is well
      // under way and we are behind that pace, loosen gates gradually.
      const seq: number = batch.seq;
      let relax = 0;
      if (seq > 6000 && entriesMade < 10) relax = 0.5;
      else if (seq > 12000 && entriesMade < 16) relax = 0.8;
      else if (seq > 20000 && entriesMade < 20) relax = 1;
      let bestMint = '';
      let bestScore = -1;
      for (const mint of coins.keys()) {
        if (state.positions.has(mint)) continue;
        const s = entryScore(state, mint, slot, relax);
        if (s > bestScore) { bestScore = s; bestMint = mint; }
      }
      if (bestMint && bestScore > 0) {
        const capSol = Number(state.maxBuyLamports(bestMint)) / SOL;
        const sizeSol = Math.min(MAX_POSITION_SOL, capSol * 0.92);
        const freeSol = Number(state.freeCashLamports()) / SOL;
        if (sizeSol >= MIN_POSITION_SOL && sizeSol < freeSol - 0.05) {
          orders.push({
            side: 'buy', mint: bestMint,
            quote_lamports: BigInt(Math.floor(sizeSol * SOL)),
            max_slippage_bps: 600,
          });
          const c = coins.get(bestMint);
          if (c) c.entered = true;
          entriesMade += 1;
          lastEntrySlot = slot;
        }
      }
    }
    return orders;
  },
  onDone(_state: any, _done: any) {},
});
