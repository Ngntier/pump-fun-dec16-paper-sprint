// Paper sprint bot: breadth-confirmed momentum on the replay hello/batch/orders/slot protocol.
// Idea: most fresh curves die; the few that keep attracting many distinct buyers while the
// real SOL reserve grows tend to continue for a few minutes. We buy only that confirmed
// flow (never the first print), keep stakes small versus the 10 SOL book so five slots can
// rotate through 20+ distinct coins, and leave fast on take-profit, stop-loss, a trailing
// give-back, a creator sale, or a time stop. Deterministic: no clock, no randomness.
import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;
// Entry gates (lamports converted where noted).
const MIN_REAL_SOL = 6; // 1% cap then allows >= 0.06 SOL, well above the 0.01 round-trip floor
const MAX_REAL_SOL = 60; // late curves have little headroom before completion dumps
const MIN_TRADES = 40;
const MIN_BUYERS = 20;
const MIN_AGE_SLOTS = 120;
const MAX_AGE_SLOTS = 6_000;
const FLOW_WINDOW = 420; // slots of recent flow examined per candidate
const MIN_BUY_SHARE = 0.72;
const MIN_RECENT_BUYERS = 12;
const MIN_NET_FLOW_SOL = 0.8;
const MOM_WINDOW = 320;
const MIN_MOMENTUM = 0.12;
// Late-window guardrail insurance: if distinct coins are still short deep into the
// window, relax the gates with tiny stakes rather than miss the 20-coin floor.
const FILLER_AFTER_SLOTS = 10_000_000; // disabled: filler trades consistently lost on dev
const FILLER_PROJECTED_MIN = 20.5; // relax only if the coin pace projects below this
const WINDOW_SLOTS = 54_000; // 6h at ~2.5 slots/sec
const FILLER_STAKE_SOL = 0.025;
const MAX_MOMENTUM = 0.70;
const MAX_SPIKE = 0.22; // rise inside 80 slots: too vertical to chase with 2-slot latency
const MAX_STAKE_SOL = 0.15;
const MIN_STAKE_SOL = 0.02;
// Exit gates, as mark-to-cost ratios (cost includes buy fees).
const TAKE_PROFIT = 1.25;
const STOP_LOSS = 0.94;
const TRAIL_ARM = 1.10; // once up this much, protect the gain
const TRAIL_GIVEBACK = 0.93; // sell if price falls to 93% of its post-entry peak
const SOFT_TIME_SLOTS = 700; // ~5 min: leave if not clearly working
const HARD_TIME_SLOTS = 2_000; // ~13 min: leave regardless
const BUY_SLIPPAGE_BPS = 900;
const SELL_SLIPPAGE_BPS = 2_500;

interface Print { slot: number; price: number; realSol: number }
interface Flow { slot: number; buy: boolean; sol: number; user: string }
interface Coin {
  firstSlot: number;
  creator: string;
  creatorSold: boolean;
  trades: number;
  buyers: Set<string>;
  prints: Print[];
  flow: Flow[];
  peakPrice: number;
  lastPrice: number;
  lastSlot: number;
}
interface Held {
  entrySlot: number;
  entryPrice: number;
  peakPrice: number;
  exitSent: boolean;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const everBought = new Set<string>();
let firstSlotSeen = -1;
let lastSlotSeen = -1;

function priceOf(vQuote: bigint, vToken: bigint): number {
  if (vToken <= 0n) return 0;
  return Number(vQuote) / Number(vToken);
}

function coinFor(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      firstSlot: slot, creator: '', creatorSold: false, trades: 0,
      buyers: new Set(), prints: [], flow: [], peakPrice: 0, lastPrice: 0, lastSlot: slot,
    };
    coins.set(mint, c);
  }
  return c;
}

// Price at or before a target slot from the sampled prints; 0 when unknown.
function priceAgo(c: Coin, targetSlot: number): number {
  let best = 0;
  for (const p of c.prints) {
    if (p.slot > targetSlot) break;
    best = p.price;
  }
  return best;
}

function recentFlow(c: Coin, nowSlot: number): { buyShare: number; netSol: number; buyers: number; sells: number } {
  let buySol = 0;
  let sellSol = 0;
  let sells = 0;
  const buyers = new Set<string>();
  for (const f of c.flow) {
    if (f.slot < nowSlot - FLOW_WINDOW) continue;
    if (f.buy) { buySol += f.sol; buyers.add(f.user); }
    else { sellSol += f.sol; sells += 1; }
  }
  const total = buySol + sellSol;
  return {
    buyShare: total > 0 ? buySol / total : 0,
    netSol: buySol - sellSol,
    buyers: buyers.size,
    sells,
  };
}

await runBot({
  onHello(state) {
    void state.hello.seed; // deterministic strategy: seed intentionally unused
  },
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlotSeen < 0) firstSlotSeen = slot;
    lastSlotSeen = slot;
    const touched = new Set<string>();

    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const c = coinFor(e.mint, e.slot);
        c.creator = e.creator;
        c.firstSlot = e.slot;
        const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (p > 0) { c.lastPrice = p; c.peakPrice = p; c.prints.push({ slot: e.slot, price: p, realSol: 0 }); }
      } else if (e.event === 'TradeEvent') {
        const c = coinFor(e.mint, e.slot);
        if (!c.creator) c.creator = e.creator;
        c.trades += 1;
        c.lastSlot = e.slot;
        const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (p > 0) {
          c.lastPrice = p;
          if (p > c.peakPrice) c.peakPrice = p;
          const last = c.prints[c.prints.length - 1];
          if (!last || e.slot - last.slot >= 20) {
            c.prints.push({ slot: e.slot, price: p, realSol: Number(e.real_quote_reserves) / SOL });
            if (c.prints.length > 900) c.prints.splice(0, c.prints.length - 900);
          }
        }
        const sol = Number(e.quote_amount) / SOL;
        c.flow.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user });
        if (c.flow.length > 500) c.flow.splice(0, c.flow.length - 500);
        if (e.is_buy && c.buyers.size < 400) c.buyers.add(e.user);
        if (!e.is_buy && c.creator && e.user === c.creator) c.creatorSold = true;
        touched.add(e.mint);
      }
    }

    const orders: OrderInput[] = [];
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();

    // --- exits first: freeing a position slot matters more than a new entry ---
    for (const [mint, pos] of state.positions) {
      const c = coins.get(mint);
      const curve = state.curves.get(mint);
      if (!c || !curve || curve.complete) continue;
      let h = held.get(mint);
      if (!h) {
        h = { entrySlot: slot, entryPrice: c.lastPrice, peakPrice: c.lastPrice, exitSent: false };
        held.set(mint, h);
      }
      if (c.lastPrice > h.peakPrice) h.peakPrice = c.lastPrice;
      if (h.exitSent) continue;
      const mark = Number(pos.token_amount) * c.lastPrice;
      const ratio = pos.cost_lamports > 0n ? mark / Number(pos.cost_lamports) : 1;
      const age = slot - h.entrySlot;
      const flow = recentFlow(c, slot);
      let leave = false;
      if (ratio >= TAKE_PROFIT) leave = true;
      else if (ratio <= STOP_LOSS) leave = true;
      else if (c.creatorSold) leave = true;
      else if (ratio >= TRAIL_ARM && h.peakPrice > 0 && c.lastPrice <= h.peakPrice * TRAIL_GIVEBACK) leave = true;
      else if (age >= HARD_TIME_SLOTS) leave = true;
      else if (age >= SOFT_TIME_SLOTS && ratio < 1.06) leave = true;
      else if (age >= 500 && ratio < 0.97 && flow.buyShare < 0.42) leave = true;
      if (leave && orders.length < state.hello.caps.max_orders_per_batch) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
        h.exitSent = true;
        free -= tx;
      }
    }
    // Forget holds the account no longer shows (filled sells, completions, flatten).
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint)) held.delete(mint);
    }

    // --- entries: score every touched coin, take the best that fit the caps ---
    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    if (slotsFree > 0 && orders.length < state.hello.caps.max_orders_per_batch) {
      interface Cand { mint: string; score: number; stake: bigint }
      const cands: Cand[] = [];
      const elapsed = slot - firstSlotSeen;
      const projectedCoins = elapsed > 0 ? (everBought.size * WINDOW_SLOTS) / elapsed : 99;
      const filler = elapsed > FILLER_AFTER_SLOTS && projectedCoins < FILLER_PROJECTED_MIN;
      const gateBuyShare = filler ? 0.68 : MIN_BUY_SHARE;
      const gateBuyers = filler ? 10 : MIN_RECENT_BUYERS;
      const gateNetFlow = filler ? 0.6 : MIN_NET_FLOW_SOL;
      const gateMomentum = filler ? 0.08 : MIN_MOMENTUM;
      const gateRealSol = filler ? 5 : MIN_REAL_SOL;
      for (const mint of touched) {
        if (everBought.has(mint) || state.positions.has(mint)) continue;
        const c = coins.get(mint);
        const curve = state.curves.get(mint);
        if (!c || !curve || curve.complete || c.creatorSold) continue;
        const realSol = Number(curve.real_quote_reserves) / SOL;
        if (realSol < gateRealSol || realSol > MAX_REAL_SOL) continue;
        const age = slot - c.firstSlot;
        if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) continue;
        if (c.trades < MIN_TRADES || c.buyers.size < MIN_BUYERS) continue;
        if (c.peakPrice > 0 && c.lastPrice < c.peakPrice * 0.90) continue; // must still be near its high
        const flow = recentFlow(c, slot);
        if (flow.buyShare < gateBuyShare || flow.buyers < gateBuyers) continue;
        if (flow.netSol < gateNetFlow) continue;
        const past = priceAgo(c, slot - MOM_WINDOW);
        if (past <= 0) continue;
        const momentum = c.lastPrice / past - 1;
        if (momentum < gateMomentum || momentum > MAX_MOMENTUM) continue;
        const spikeBase = priceAgo(c, slot - 80);
        if (spikeBase > 0 && c.lastPrice / spikeBase - 1 > MAX_SPIKE) continue;
        const cap = state.maxBuyLamports(mint);
        const strictOk =
          realSol >= MIN_REAL_SOL && flow.buyShare >= MIN_BUY_SHARE
          && flow.buyers >= MIN_RECENT_BUYERS && flow.netSol >= MIN_NET_FLOW_SOL
          && momentum >= MIN_MOMENTUM;
        const scaled = Math.min(MAX_STAKE_SOL, 0.05 + realSol * 0.006);
        const want = BigInt(Math.floor((filler && !strictOk ? Math.min(scaled, FILLER_STAKE_SOL) : scaled) * SOL));
        const stake = cap < want ? cap : want;
        if (stake < BigInt(Math.floor(MIN_STAKE_SOL * SOL))) continue;
        // Score: breadth and net flow first, momentum second, prefer mid-size reserves.
        const score =
          flow.buyers * 2 + flow.netSol * 3 + momentum * 18 + flow.buyShare * 10
          - Math.abs(realSol - 18) * 0.06;
        cands.push({ mint, score, stake });
      }
      cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      for (const cand of cands) {
        if (slotsFree <= 0 || orders.length >= state.hello.caps.max_orders_per_batch) break;
        if (free < cand.stake + tx) continue;
        const c = coins.get(cand.mint);
        orders.push({ side: 'buy', mint: cand.mint, quote_lamports: cand.stake, max_slippage_bps: BUY_SLIPPAGE_BPS });
        everBought.add(cand.mint);
        held.set(cand.mint, {
          entrySlot: slot, entryPrice: c ? c.lastPrice : 0,
          peakPrice: c ? c.lastPrice : 0, exitSent: false,
        });
        free -= cand.stake + tx;
        slotsFree -= 1;
      }
    }
    void firstSlotSeen;
    void lastSlotSeen;
    return orders;
  },
});
