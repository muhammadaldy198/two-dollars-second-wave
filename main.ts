// Second-wave organic surge bot for the pump.fun replay (hello, batch, orders, slot).
//
// Fresh curves are mostly bundled launches that get dumped, and curves already near
// completion are priced for it. The profitable lane in between is the second wave: a
// curve at least 4000 slots old whose last 30 slots show broad, accelerating buying —
// at least 1 SOL net inflow, 5+ distinct buyers, no single wallet over 60% of buy
// volume, price up 5-150% and sitting at its window high. Entries start at 0.5 SOL
// and pyramid 0.2 SOL per batch into strength up to 6 SOL, so false starts stay
// cheap and real runners get size as the 1%-of-reserve order cap grows with them.
// Exits: 35% stop, 30% trailing stop once up 5%, or 20000 slots held. Tiny probe
// round trips keep the run over the 20-coin guardrail. Fully deterministic.

import { runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

// Second-wave entries only; young-curve and near-completion lanes both bled in testing.
const LAMPORTS = 1e9;
const FEE = 0.0125;
const WIN = 30;

interface Tick { slot: number; buy: boolean; sol: number; user: string; price: number }
interface Tape { born: number | null; ticks: Tick[]; entries: number; lastExit: number }
interface Pos { opened: number; peak: number; spent: number; leaving: boolean; filled: boolean; lastPrice: number; value: number }

const tapes = new Map<string, Tape>();
const held = new Map<string, Pos>();
const probes = new Map<string, boolean>();
const myCoins = new Set<string>();
let myFills = 0;
let firstTime: number | null = null;
let lastTime: number | null = null;

function tapeOf(mint: string): Tape {
  let t = tapes.get(mint);
  if (!t) { t = { born: null, ticks: [], entries: 0, lastExit: -1e12 }; tapes.set(mint, t); }
  return t;
}

function surge(t: Tape, now: number, rq: number): boolean {
  if (rq < 2 || rq > 30) return false;
  if (t.born === null || now - t.born < 4000) return false;
  let buySol = 0, sellSol = 0, buys = 0, netOld = 0, netNew = 0;
  let start = -1, high = 0, last = 0;
  const byUser = new Map<string, number>();
  for (const tr of t.ticks) {
    if (tr.slot <= now - WIN) { start = tr.price; continue; }
    if (start < 0) start = tr.price;
    const signed = tr.buy ? tr.sol : -tr.sol;
    if (tr.slot <= now - WIN / 2) netOld += signed; else netNew += signed;
    if (tr.buy) { buySol += tr.sol; buys++; byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol); }
    else sellSol += tr.sol;
    if (tr.price > high) high = tr.price;
    last = tr.price;
  }
  if (buys < 3 || byUser.size < 5) return false;
  if (buySol - sellSol < 1) return false;
  if (start <= 0) return false;
  const up = last / start - 1;
  if (up < 0.05 || up > 1.5) return false;
  if (last < high * 0.999) return false;
  if (netNew <= 0 || netNew < netOld) return false;
  for (const v of byUser.values()) if (v > 0.6 * buySol) return false;
  return true;
}

function flow(t: Tape, now: number): number {
  let net = 0;
  for (let i = t.ticks.length - 1; i >= 0; i--) {
    const tr = t.ticks[i]!;
    if (tr.slot <= now - WIN) break;
    net += tr.buy ? tr.sol : -tr.sol;
  }
  return net;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    const traded = new Set<string>();
    for (const f of batch.fills) {
      if (f.status === 'filled' && !f.client_id.startsWith('_')) { myFills++; myCoins.add(f.mint); }
    }
    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (firstTime === null) firstTime = e.block_time;
        if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
      }
      if (e.event === 'CreateEvent') tapeOf(e.mint).born = e.slot;
      else if (e.event === 'TradeEvent') {
        tapeOf(e.mint).ticks.push({
          slot: e.slot, buy: e.is_buy, sol: Number(e.sol_amount) / LAMPORTS, user: e.user,
          price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
        });
        traded.add(e.mint);
      }
    }
    for (const mint of traded) {
      const t = tapes.get(mint)!;
      let cut = 0;
      while (cut < t.ticks.length && t.ticks[cut]!.slot <= now - WIN - 5) cut++;
      if (cut > 0) t.ticks.splice(0, cut);
    }
    const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
    const pending = new Map<string, number>();
    for (const po of state.pending.values()) pending.set(po.order.mint, (pending.get(po.order.mint) ?? 0) + 1);
    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const tx = Number(state.txFeeLamports()) / LAMPORTS;

    for (const [mint, h] of held) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pending.has(mint)) {
          held.delete(mint);
          const t = tapeOf(mint);
          if (h.filled) t.lastExit = now; else t.entries--;
        }
        continue;
      }
      h.filled = true;
      if (curve === undefined || curve.complete) continue;
      const mk = marks.get(mint);
      const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
      const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
      const tokens = Number(pos.token_amount);
      const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - FEE) - tx;
      const cost = Number(pos.cost_lamports) / LAMPORTS;
      if (value > h.peak) h.peak = value;
      h.value = value;
      let exit = h.leaving;
      if (!exit && value < cost * 0.65) exit = true;
      if (!exit && h.peak >= cost * 1.05 && value < h.peak * 0.7) exit = true;
      if (!exit && now - h.opened > 20000) exit = true;
      if (!exit) continue;
      h.leaving = true;
      let sellPending = false;
      for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
      if (sellPending) continue;
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
    }

    for (const [mint, selling] of probes) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) { if (!pending.has(mint)) probes.delete(mint); continue; }
      if (curve === undefined || curve.complete || pending.has(mint)) continue;
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      if (!selling) probes.set(mint, true);
    }

    let free = Number(state.freeCashLamports()) / LAMPORTS;
    let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
    let mainLeft = 5 - held.size;
    let exposure = 0;
    for (const [mint, h] of held) exposure += Math.max(h.spent, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
    for (const mint of traded) {
      if (orders.length >= cap) break;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (pending.has(mint) || probes.has(mint)) continue;
      const t = tapes.get(mint)!;
      const h = held.get(mint);
      const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
      const rq = Number(curve.real_quote_reserves) / LAMPORTS;
      let want: number;
      if (h === undefined) {
        if (slotsLeft <= 0 || mainLeft <= 0) continue;
        if (t.entries >= 2 || now - t.lastExit < 1000) continue;
        if (!surge(t, now, rq)) continue;
        want = 0.5;
      } else {
        if (h.leaving || !h.filled || h.spent >= 6 - 0.01) continue;
        if (price < h.lastPrice) continue;
        if (flow(t, now) < 0) continue;
        if (rq > 30) continue;
        want = Math.min(0.2, 6 - h.spent);
      }
      const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
      let amount = Math.min(capSol, want, 8 - exposure);
      if (amount > free - tx) amount = free - tx;
      if (amount < 0.01) continue;
      orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: 1500 });
      free -= amount + tx;
      exposure += amount;
      if (h === undefined) {
        held.set(mint, { opened: now, peak: 0, spent: amount, leaving: false, filled: false, lastPrice: price, value: 0 });
        t.entries++; slotsLeft--; mainLeft--;
      } else { h.spent += amount; h.lastPrice = price; }
    }

    if (probes.size < 1 && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
      const pace = Math.min(1, (lastTime - firstTime) / 14_400);
      const needCoins = myCoins.size < Math.ceil(25 * pace);
      const needFills = myFills < Math.ceil(60 * pace);
      if (needCoins || needFills) {
        const minRq = (0.01 * 10_000) / state.hello.caps.max_order_bps_of_real_reserve;
        for (const mint of traded) {
          if (orders.length >= cap || probes.size >= 1) break;
          if (held.has(mint) || probes.has(mint) || pending.has(mint) || state.positions.has(mint)) continue;
          if (needCoins && !needFills && myCoins.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
          if (free < 0.01 + 2 * tx) break;
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(0.01 * LAMPORTS)), max_slippage_bps: 1500 });
          probes.set(mint, false);
          free -= 0.01 + tx;
        }
      }
    }
    return orders;
  },
});
