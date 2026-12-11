// Retrace-and-Reclaim — an original Pump.fun paper-trading bot.
//
// Edge: chasing a fresh Pump.fun pump means buying other traders' exit
// liquidity two slots late. This bot does the opposite: it waits for a curve
// that already proved demand (>=30 trades, buy-volume share >=55%, no creator
// selling, no dominant buyer), retraced 5-50% from its own peak, and then
// reclaims with renewed short-window momentum (+15% over ~100s). It buys the
// reclaim, not the top, sizes at the harness cap (1% of real reserve, max
// 0.8 SOL), and exits first: +30% take-profit, reserve-drain and sell-streak
// exits, a ~10-minute time stop, and a wide hard stop for true rugs.
//
// Deterministic: decisions depend only on the event stream. No randomness,
// no clock, no network.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

// ---- tunable parameters (dev-tuned, kept round to avoid overfitting) ----
const P = {
  minAgeSlots: 10,          // skip the very first slots
  maxAgeSlots: 20000,        // retrace can come late; age is not the filter
  minRealSol: 1,            // proof of real money in the curve
  maxRealSol: 91,           // leave room before graduation churn
  minBuyers: 1,            // breadth is enforced via trades + concentration caps
  minTrades: 30,
  minBuyShare: 0.55,        // buy volume share of all volume
  minPriceMult: 0.8,        // vs launch price
  maxPriceMult: 12.8,          // beyond this the easy move is gone
  momWindowSlots: 250,      // ~100s lookback
  minMom: 0.15,             // reclaim: +15% over the lookback
  maxMom: 2,              // but not a vertical blow-off
  maxBuyerShare: 0.6,      // concentration / rug filter
  maxCreatorShare: 0.42,
  stakeCapSol: 0.8,
  minStakeSol: 0.02,
  takeProfit: 0.3,
  trailArm: 99,            // trailing exit disabled: take-profit + time stop tested better
  trailGiveback: 0.12,
  stopLoss: -0.5,
  timeStopSlots: 1500,      // ~10min
  timeStopMinGain: 0.1,
  drainRatio: 0.4,         // real reserve fell below 40% of entry: exit
  sellStreakExit: 4,        // consecutive sells while holding: exit
  graduateRealSol: 72,      // lock in before migration churn
  minDip: -0.5,             // price vs its own peak: buy the retrace, not the top
  maxDip: -0.05,
  requireCreatorClean: true,
  requireLastBuy: true,
};

const SOL = 1e9;
const INIT_PRICE = 30e9 / 1.073e15; // virtual SOL / virtual tokens at create

interface MintStats {
  createdSlot: number;
  creator: string;
  buyers: Map<string, number>; // buyer -> buy SOL
  buyVol: number;
  sellVol: number;
  trades: number;
  creatorBuy: number;
  creatorSold: boolean;
  lastIsBuy: boolean;
  sellStreak: number;
  hist: { slot: number; price: number }[];
  entered: boolean;
  peakPrice: number;
}

interface PosMeta {
  entrySlot: number;
  entryRealSol: number;
  peakRatio: number; // peak mark / cost
  sellOrderSent: boolean;
}

const stats = new Map<string, MintStats>();
const posMeta = new Map<string, PosMeta>();
const pendingBuy = new Set<string>();

function priceOf(vSol: bigint, vTok: bigint): number {
  return vTok === 0n ? 0 : Number(vSol) / Number(vTok);
}

await runBot({
  onBatch(state, batch) {
    const orders: OrderInput[] = [];
    const slot = batch.slot;

    // ---- ingest events into per-mint stats ----
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        stats.set(e.mint, {
          createdSlot: e.slot, creator: e.creator, buyers: new Map(),
          buyVol: 0, sellVol: 0, trades: 0, creatorBuy: 0, creatorSold: false,
          lastIsBuy: false, sellStreak: 0, hist: [], entered: false, peakPrice: 0,
        });
      } else if (e.event === 'TradeEvent') {
        let s = stats.get(e.mint);
        if (!s) {
          s = {
            createdSlot: e.slot, creator: e.creator, buyers: new Map(),
            buyVol: 0, sellVol: 0, trades: 0, creatorBuy: 0, creatorSold: false,
            lastIsBuy: false, sellStreak: 0, hist: [], entered: false, peakPrice: 0,
          };
          stats.set(e.mint, s);
        }
        const sol = Number(e.sol_amount) / SOL;
        s.trades += 1;
        s.lastIsBuy = e.is_buy;
        if (e.is_buy) {
          s.buyVol += sol;
          s.buyers.set(e.user, (s.buyers.get(e.user) ?? 0) + sol);
          s.sellStreak = 0;
          if (e.user === s.creator) s.creatorBuy += sol;
        } else {
          s.sellVol += sol;
          s.sellStreak += 1;
          if (e.user === s.creator) s.creatorSold = true;
        }
        const price = priceOf(BigInt(e.virtual_sol_reserves), BigInt(e.virtual_token_reserves));
        if (price > s.peakPrice) s.peakPrice = price;
        if (s.hist.length === 0 || slot - s.hist[s.hist.length - 1].slot >= 10) {
          s.hist.push({ slot: e.slot, price });
          while (s.hist.length > 2 && e.slot - s.hist[0].slot > P.momWindowSlots * 2) s.hist.shift();
        }
      }
    }

    // ---- reconcile position metadata with fills/account ----
    for (const f of batch.fills) {
      if (f.side === 'buy') pendingBuy.delete(f.mint);
    }
    for (const mint of [...posMeta.keys()]) {
      if (!state.positions.has(mint) && !pendingBuy.has(mint)) posMeta.delete(mint);
    }

    // ---- exits first ----
    for (const [mint, holding] of state.positions) {
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      let meta = posMeta.get(mint);
      if (!meta) {
        meta = { entrySlot: slot, entryRealSol: Number(curve.real_quote_reserves) / SOL, peakRatio: 1, sellOrderSent: false };
        posMeta.set(mint, meta);
      }
      if (meta.sellOrderSent) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const mark = Number(holding.token_amount) * price; // lamports, pre-fee/impact
      const ratio = holding.cost_lamports > 0n ? mark / Number(holding.cost_lamports) : 1;
      if (ratio > meta.peakRatio) meta.peakRatio = ratio;
      const gain = ratio - 1;
      const realSol = Number(curve.real_quote_reserves) / SOL;
      const s = stats.get(mint);
      const held = slot - meta.entrySlot;

      const exit =
        gain >= P.takeProfit ||
        gain <= P.stopLoss ||
        (meta.peakRatio - 1 >= P.trailArm && ratio <= meta.peakRatio * (1 - P.trailGiveback)) ||
        (held >= P.timeStopSlots && gain < P.timeStopMinGain) ||
        realSol < meta.entryRealSol * P.drainRatio ||
        realSol >= P.graduateRealSol ||
        (s !== undefined && s.sellStreak >= P.sellStreakExit && gain < 0.15);

      if (exit && orders.length < state.hello.caps.max_orders_per_batch) {
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 10_000 });
        meta.sellOrderSent = true;
      }
    }

    // ---- entries: score every candidate seen this batch, take the best ----
    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    let free = state.freeCashLamports();
    const tx = state.txFeeLamports();
    if (slotsFree > 0) {
      const seen = new Set<string>();
      const cands: { mint: string; score: number }[] = [];
      for (const e of batch.events) {
        if (e.event !== 'TradeEvent' || seen.has(e.mint)) continue;
        seen.add(e.mint);
        const s = stats.get(e.mint);
        const curve = state.curves.get(e.mint);
        if (!s || !curve || curve.complete || s.entered) continue;
        if (state.positions.has(e.mint) || pendingBuy.has(e.mint)) continue;
        const age = slot - s.createdSlot;
        if (age < P.minAgeSlots || age > P.maxAgeSlots) continue;
        const realSol = Number(curve.real_quote_reserves) / SOL;
        if (realSol < P.minRealSol || realSol > P.maxRealSol) continue;
        if (s.buyers.size < P.minBuyers || s.trades < P.minTrades) continue;
        if (P.requireCreatorClean && s.creatorSold) continue;
        const totalVol = s.buyVol + s.sellVol;
        if (totalVol <= 0 || s.buyVol / totalVol < P.minBuyShare) continue;
        let topBuyer = 0;
        for (const v of s.buyers.values()) if (v > topBuyer) topBuyer = v;
        if (topBuyer / s.buyVol > P.maxBuyerShare) continue;
        if (s.creatorBuy / s.buyVol > P.maxCreatorShare) continue;
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        const mult = price / INIT_PRICE;
        if (mult < P.minPriceMult || mult > P.maxPriceMult) continue;
        // momentum vs the oldest sample inside the lookback window
        let mom = 0;
        for (const h of s.hist) {
          if (slot - h.slot <= P.momWindowSlots) { mom = h.price > 0 ? price / h.price - 1 : 0; break; }
        }
        if (mom < P.minMom || mom > P.maxMom) continue;
        const dip = s.peakPrice > 0 ? price / s.peakPrice - 1 : 0;
        if (dip < P.minDip || dip > P.maxDip) continue;
        if (P.requireLastBuy && !s.lastIsBuy) continue;
        const score = s.buyers.size + mom * 40 + Math.min(realSol, 30) * 0.5 - (topBuyer / s.buyVol) * 20;
        cands.push({ mint: e.mint, score });
      }
      cands.sort((a, b) => b.score - a.score);
      for (const c of cands) {
        if (slotsFree <= 0 || orders.length >= state.hello.caps.max_orders_per_batch) break;
        const cap = state.maxBuyLamports(c.mint);
        const capSol = Number(cap) / SOL;
        const stakeSol = Math.min(capSol * 0.97, P.stakeCapSol);
        if (stakeSol < P.minStakeSol) continue;
        const amount = BigInt(Math.floor(stakeSol * SOL));
        if (free < amount + tx) continue;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: 1800 });
        const s = stats.get(c.mint);
        if (s) s.entered = true;
        pendingBuy.add(c.mint);
        posMeta.set(c.mint, {
          entrySlot: slot,
          entryRealSol: Number(state.curves.get(c.mint)!.real_quote_reserves) / SOL,
          peakRatio: 1, sellOrderSent: false,
        });
        free -= amount + tx;
        slotsFree -= 1;
      }
    }

    // prune stale stats to bound memory
    if (stats.size > 4000) {
      for (const [mint, s] of stats) {
        if (slot - s.createdSlot > 20000 && !state.positions.has(mint)) stats.delete(mint);
      }
    }
    return orders;
  },
});
