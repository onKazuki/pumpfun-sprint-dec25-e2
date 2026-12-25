// Crowd-dip press, second iteration.
//
// Buy established bonding curves (18-90 SOL real reserve) that have pulled
// back 10-32% from their 200-slot peak while a broad crowd is still pushing
// SOL in: at least 55 buys, 20 SOL of buy flow, 13 SOL net and 40 distinct
// buyers in 100 slots, price up at least 8% over that window, and no single
// buyer above 41% of buy flow. The first ticket is 0.5 SOL; adds are
// cap-sized (1% of real reserve), spaced 10 slots, and only while the
// position is at least 1.05x its cost, up to a 2.5 SOL stake. Above 1.20x
// cost the stake cap grows 2.20x and adds tighten to every 2 slots, so
// proven runners get size fast and false starts stay cheap.
//
// Exits: bank 85% at 1.70x cost and 60% of the remainder at 2.40x, a 44%
// trailing stop on the position multiple, a hard stop at 0.80x cost, and a
// 1000-slot time limit. Sells are chunked under the real reserve. An equity
// breaker at 7.5 SOL halts entries and closes open positions, which kept
// the dev score intact while roughly halving stress-window losses.
// At most 2 entries per coin.
//
// Deterministic by construction: no clock, no randomness, no network, and
// iteration only over insertion-ordered maps fed by the batch stream.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  minRq: number; maxRq: number;
  dipMin: number; dipMax: number; peakWindow: number;
  flowWindow: number; minBuys: number; minBuySol: number; minNetSol: number;
  minMom: number; maxBuyerShare: number; minBuyers: number;
  initial: number; stake: number; addSpacing: number; addMinMult: number;
  boostMult: number; boostStakeMult: number; boostSpacing: number;
  bank1Mult: number; bank1Frac: number; bank2Mult: number; bank2Frac: number;
  trail: number; stopMult: number; maxHold: number;
  equityBreaker: number; maxEntries: number; buySlipBps: number; minBuy: number;
}

export const PARAMS: Params = {
  minRq: 18, maxRq: 90,
  dipMin: 0.10, dipMax: 0.32, peakWindow: 200,
  flowWindow: 100, minBuys: 55, minBuySol: 20, minNetSol: 13,
  minMom: 0.08, maxBuyerShare: 0.41, minBuyers: 40,
  initial: 0.5, stake: 2.5, addSpacing: 10, addMinMult: 1.05,
  boostMult: 1.20, boostStakeMult: 2.20, boostSpacing: 2,
  bank1Mult: 1.70, bank1Frac: 0.85, bank2Mult: 2.40, bank2Frac: 0.60,
  trail: 0.44, stopMult: 0.80, maxHold: 1000,
  equityBreaker: 7.5, maxEntries: 2, buySlipBps: 1000, minBuy: 0.01,
};

const LAMPORTS = 1e9;
const FEE = 0.0125;

interface Trade { slot: number; buy: boolean; sol: number; user: string; price: number }
interface Tape { created: number | null; trades: Trade[]; entries: number }
interface Held {
  opened: number; invested: number; lastAddSlot: number;
  peakMult: number; banked1: boolean; banked2: boolean;
  exiting: boolean; filled: boolean; lastValue: number;
}

export function createStrategy(p: Params = PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const keep = Math.max(p.peakWindow, p.flowWindow) + 50;
  let equityHalted = false;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (!t) { t = { created: null, trades: [], entries: 0 }; tapes.set(mint, t); }
    return t;
  };

  function signal(t: Tape, now: number, rq: number, price: number): boolean {
    if (rq < p.minRq || rq > p.maxRq) return false;
    let peak = 0;
    let startPrice = -1;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    const byUser = new Map<string, number>();
    const flowFrom = now - p.flowWindow;
    const peakFrom = now - p.peakWindow;
    for (const tr of t.trades) {
      if (tr.slot > peakFrom && tr.price > peak) peak = tr.price;
      if (tr.slot <= flowFrom) { startPrice = tr.price; continue; }
      if (startPrice < 0) startPrice = tr.price;
      if (tr.buy) {
        buySol += tr.sol;
        buys++;
        byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
      } else {
        sellSol += tr.sol;
      }
    }
    if (peak <= 0 || startPrice <= 0) return false;
    const dip = 1 - price / peak;
    if (dip < p.dipMin || dip > p.dipMax) return false;
    if (buys < p.minBuys || buySol < p.minBuySol) return false;
    if (buySol - sellSol < p.minNetSol) return false;
    if (price / startPrice - 1 < p.minMom) return false;
    if (byUser.size < p.minBuyers) return false;
    let top = 0;
    for (const v of byUser.values()) if (v > top) top = v;
    if (buySol > 0 && top > p.maxBuyerShare * buySol) return false;
    return true;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          tapeOf(e.mint).created = e.slot;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          t.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol: Number(e.sol_amount) / LAMPORTS,
            user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          });
          traded.add(e.mint);
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pending = new Map<Pubkey, { buy: boolean; sell: boolean }>();
      for (const po of state.pending.values()) {
        const cur = pending.get(po.order.mint) ?? { buy: false, sell: false };
        if (po.order.side === 'buy') cur.buy = true;
        else cur.sell = true;
        pending.set(po.order.mint, cur);
      }
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      let equity = Number(state.freeCashLamports()) / LAMPORTS;
      for (const h of held.values()) equity += h.lastValue;
      if (equity < p.equityBreaker && held.size > 0) {
        // Breaker tripped: stop entering and close what is open, so a bad
        // window cannot keep compounding losses through fresh tickets.
        equityHalted = true;
        for (const h of held.values()) h.exiting = true;
      }

      // Exits and banks first, so a closing coin frees its slot this batch.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (!pos) {
          if (!pending.has(mint)) {
            held.delete(mint);
            if (!h.filled) {
              const t = tapeOf(mint);
              t.entries = Math.max(0, t.entries - 1);
            }
          }
          continue;
        }
        h.filled = true;
        if (!curve || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const rq = (mk ? Number(mk.real_quote_reserves) : Number(curve.real_quote_reserves)) / LAMPORTS;
        const tokens = Number(pos.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - FEE) - tx;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        h.lastValue = value;
        const mult = cost > 0 ? value / cost : 0;
        if (mult > h.peakMult) h.peakMult = mult;

        let sellFrac = 0;
        if (h.exiting) sellFrac = 1;
        else if (mult <= p.stopMult) { h.exiting = true; sellFrac = 1; }
        else if (h.peakMult >= 1 && mult < h.peakMult * (1 - p.trail)) { h.exiting = true; sellFrac = 1; }
        else if (now - h.opened > p.maxHold) { h.exiting = true; sellFrac = 1; }
        else if (!h.banked1 && mult >= p.bank1Mult) { h.banked1 = true; sellFrac = p.bank1Frac; }
        else if (!h.banked2 && mult >= p.bank2Mult) { h.banked2 = true; sellFrac = p.bank2Frac; }
        if (sellFrac <= 0) continue;
        if (pending.get(mint)?.sell) continue;
        if (orders.length >= cap) break;
        // Chunk the sell so one order's gross value stays under the reserve.
        let frac = sellFrac;
        const gross = value + tx;
        const maxGross = Math.max(0.02, rq);
        if (gross * frac > maxGross) frac = Math.max(0.01, maxGross / gross);
        const sellTokens = frac >= 0.999 ? pos.token_amount : BigInt(Math.floor(tokens * frac));
        if (sellTokens <= 0n) continue;
        orders.push({ side: 'sell', mint, token_amount: sellTokens, max_slippage_bps: 10000 });
      }

      // Entries and profit-only adds.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        if (pending.has(mint)) continue;
        const t = tapes.get(mint)!;
        const h = held.get(mint);
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const rq = Number(curve.real_quote_reserves) / LAMPORTS;
        const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        let want: number;
        if (!h) {
          if (equityHalted) continue;
          if (slotsLeft <= 0) continue;
          if (t.entries >= p.maxEntries) continue;
          if (!signal(t, now, rq, price)) continue;
          want = Math.min(p.stake, p.initial);
        } else {
          if (h.exiting || !h.filled) continue;
          const pos = state.positions.get(mint);
          if (!pos) continue;
          const cost = Number(pos.cost_lamports) / LAMPORTS;
          const mult = cost > 0 ? h.lastValue / cost : 0;
          const boosted = mult >= p.boostMult;
          const stakeCap = p.stake * (boosted ? p.boostStakeMult : 1);
          if (h.invested >= stakeCap - p.minBuy) continue;
          if (now - h.lastAddSlot < (boosted ? p.boostSpacing : p.addSpacing)) continue;
          if (mult < p.addMinMult) continue;
          if (rq > p.maxRq * 1.5) continue;
          want = stakeCap - h.invested;
        }
        let amount = Math.min(capSol, want);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuy) continue;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
          max_slippage_bps: p.buySlipBps,
        });
        free -= amount + tx;
        if (!h) {
          held.set(mint, {
            opened: now, invested: amount, lastAddSlot: now,
            peakMult: 0, banked1: false, banked2: false,
            exiting: false, filled: false, lastValue: amount,
          });
          t.entries++;
          slotsLeft--;
        } else {
          h.invested += amount;
          h.lastAddSlot = now;
        }
      }
      return orders;
    },
  };
}
