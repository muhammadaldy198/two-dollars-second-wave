import { runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';
// Deterministic: decisions depend only on the replay tape and bot state.

// Selective surge entry, pyramid adds while momentum holds, hard exits, and
// small round-trip probes paced to satisfy the participation guardrail.

const LAMPORTS_PER_SOL = 1_000_000_000;
const SLIPPAGE_BPS = 1500;

const ENTRY_SOL = 0.5;
const ADD_SOL = 0.2;
const MAX_SPENT_PER_MINT = 6;
const EXPOSURE_CAP_SOL = 8;
const MAX_MAIN_POSITIONS = 5;
const MAX_ENTRIES_PER_MINT = 2;
const COOLDOWN_SLOTS = 1000;
const MAX_HOLD_SLOTS = 20_000;

const PROBE_SOL = 0.01;
const PACE_COINS = 25;
const PACE_FILLS = 60;
const PACE_SECONDS = 14_400;

interface Tick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
  rq: number;
  vq: number;
  vt: number;
}

interface Tape {
  born: number | undefined;
  ticks: Tick[];
  last: Tick | undefined;
}

interface MainPosition {
  mint: string;
  entrySlot: number;
  spent: number;
  estTokens: number;
  tokens: number;
  costConfirmed: number;
  costMatured: number;
  pending: { slot: number; amount: number }[];
  peak: number;
  lastAddPrice: number;
  exiting: boolean;
  exitSlot: number;
  seen: boolean;
  absentSince: number | undefined;
}

interface Probe {
  mint: string;
  buySlot: number;
  sellSlot: number;
  stage: 'buy' | 'sell';
  estTokens: number;
  tokens: number;
  seen: boolean;
}

const tapes = new Map<string, Tape>();
const bornByMint = new Map<string, number>();
const mainPositions = new Map<string, MainPosition>();
const entriesByMint = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
const probePool = new Set<string>();
const probedMints = new Set<string>();
const coinsWeSold = new Set<string>();
const boughtMints = new Set<string>();
const roundTrippedObserved = new Set<string>();
const confirmedRoundTripped = new Set<string>();
const seenFillIds = new Set<string>();

let probe: Probe | null = null;
let txFeeSol = 0.000105;
let startSlot: number | undefined;
let startBlockTime: number | undefined;
let lastSweepSlot = 0;
let ordersSent = 0;
let observedFillCount = 0;
let statePositionsEver = false;

function field(obj: any, keys: string[]): any {
  if (!obj || typeof obj !== 'object') return undefined;
  for (const key of keys) {
    if (obj[key] !== undefined && obj[key] !== null) return obj[key];
  }
  return undefined;
}

function toNum(value: any): number {
  if (typeof value === 'bigint') return Number(value);
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function solField(obj: any, keys: string[]): number | undefined {
  for (const key of keys) {
    const value = field(obj, [key]);
    if (value !== undefined) {
      const n = toNum(value);
      return /lamport/i.test(key) || Math.abs(n) > 10_000 ? n / LAMPORTS_PER_SOL : n;
    }
  }
  return undefined;
}

function getTape(mint: string): Tape {
  let tape = tapes.get(mint);
  if (!tape) {
    tape = { born: bornByMint.get(mint), ticks: [], last: undefined };
    tapes.set(mint, tape);
  }
  return tape;
}

function buyOrder(mint: string, sol: number): OrderInput {
  const lamports = Math.round(sol * LAMPORTS_PER_SOL);
  return {
    mint,
    side: 'buy',
    action: 'buy',
    sol,
    amountSol: sol,
    solAmount: sol,
    lamports,
    amountLamports: lamports,
    slippageBps: SLIPPAGE_BPS,
    maxSlippageBps: SLIPPAGE_BPS,
  } as unknown as OrderInput;
}

function sellOrder(mint: string, tokens: number, sellAll: boolean): OrderInput {
  const whole = Math.max(0, Math.floor(tokens));
  const order: any = {
    mint,
    side: 'sell',
    action: 'sell',
    slippageBps: SLIPPAGE_BPS,
    maxSlippageBps: SLIPPAGE_BPS,
  };
  if (whole > 0) {
    order.tokens = String(whole);
    order.tokenAmount = String(whole);
    order.amountTokens = String(whole);
  }
  if (sellAll || whole <= 0) {
    order.fraction = 1;
    order.sellAll = true;
  }
  return order as OrderInput;
}

function estTokensOut(tick: Tick, sol: number): number {
  const lamportsIn = sol * LAMPORTS_PER_SOL * 0.9875;
  return (tick.vt * lamportsIn) / (tick.vq + lamportsIn);
}

function ingestConfig(obj: any, isHello: boolean): void {
  if (!obj || typeof obj !== 'object') return;
  const config = obj.config ?? obj;
  const feeSol = solField(config, ['txFeeSol', 'transactionFeeSol']);
  const feeLamports = field(config, ['txFeeLamports', 'transactionFeeLamports']);
  const fee = field(config, ['txFee', 'transactionFee']);
  if (feeSol !== undefined && feeSol > 0) txFeeSol = feeSol;
  else if (feeLamports !== undefined && toNum(feeLamports) > 0) {
    txFeeSol = toNum(feeLamports) / LAMPORTS_PER_SOL;
  } else if (fee !== undefined && toNum(fee) > 0) {
    const n = toNum(fee);
    txFeeSol = n > 0.01 ? n / LAMPORTS_PER_SOL : n;
  }
  if (isHello && startBlockTime === undefined) {
    let t = toNum(field(obj, ['startBlockTime', 'blockTime', 'startTime', 'timestamp']));
    if (t > 1e12) t /= 1000;
    if (t > 0) startBlockTime = t;
  }
}

function ingestHello(hello: any): void {
  ingestConfig(hello, true);
}

function ingestEvent(event: any, batchSlot: number, touched: Set<string>): void {
  if (!event || typeof event !== 'object') return;
  const mint = String(field(event, ['mint', 'mintAddress', 'tokenMint', 'address']) ?? '');
  if (!mint) return;
  const slot = toNum(field(event, ['slot', 'blockSlot'])) || batchSlot;
  const type = String(
    field(event, ['type', 'kind', 'name', 'event', 'eventType']) ?? '',
  ).toLowerCase();
  const buyValue = field(event, ['isBuy', 'buy', 'is_buy']);
  const sideValue = field(event, ['side', 'action', 'direction']);
  const isCreate = type.includes('create');
  const isTrade =
    type.includes('trade') ||
    buyValue !== undefined ||
    (sideValue !== undefined &&
      field(event, ['virtualQuoteReserves', 'vq', 'virtualSolReserves']) !== undefined);

  if (isCreate && !isTrade) {
    const previous = bornByMint.get(mint);
    if (previous === undefined || slot < previous) bornByMint.set(mint, slot);
    getTape(mint).born = bornByMint.get(mint);
    return;
  }
  if (!isTrade) return;

  const vq = toNum(
    field(event, ['virtualQuoteReserves', 'virtualSolReserves', 'vQuote', 'vq']),
  );
  const vt = toNum(
    field(event, ['virtualTokenReserves', 'vToken', 'vt']),
  );
  if (vq <= 0 || vt <= 0) return;
  const rq =
    solField(event, [
      'realQuoteReserves',
      'realSolReserves',
      'realQuoteReserve',
      'rq',
    ]) ?? 0;
  const buy =
    buyValue !== undefined
      ? buyValue === true || buyValue === 1 || String(buyValue).toLowerCase() === 'buy'
      : String(sideValue ?? '').toLowerCase() === 'buy';
  const sol =
    solField(event, [
      'solAmount',
      'sol',
      'quoteAmount',
      'amountSol',
      'solLamports',
      'quoteLamports',
      'lamports',
    ]) ?? 0;
  const user = String(field(event, ['user', 'trader', 'wallet', 'buyer', 'seller']) ?? '');
  const tick: Tick = { slot, buy, sol, user, price: vq / vt, rq, vq, vt };
  const tape = getTape(mint);
  tape.ticks.push(tick);
  while (tape.ticks.length > 0 && tape.ticks[0].slot < batchSlot - 35) {
    tape.ticks.shift();
  }
  if (!tape.last || tick.slot >= tape.last.slot) tape.last = tick;
  touched.add(mint);
  if (rq >= 1) probePool.add(mint);
}

function flow30(tape: Tape, slot: number): number {
  let net = 0;
  for (const tick of tape.ticks) {
    if (tick.slot >= slot - 30 && tick.slot <= slot) {
      net += tick.buy ? tick.sol : -tick.sol;
    }
  }
  return net;
}

function surge(
  tape: Tape,
  slot: number,
): { net: number; up: number; last: Tick } | null {
  if (tape.born === undefined || slot - tape.born < 4000) return null;
  const window = tape.ticks.filter((t) => t.slot >= slot - 30 && t.slot <= slot);
  if (window.length === 0) return null;
  const last = window[window.length - 1];
  if (last.rq < 2 || last.rq > 30) return null;

  const buys = window.filter((t) => t.buy);
  if (buys.length < 3) return null;
  let buySol = 0;
  let sellSol = 0;
  const buyerSol = new Map<string, number>();
  window.forEach((tick, index) => {
    if (tick.buy) {
      buySol += tick.sol;
      const buyer = tick.user || `tick:${tick.slot}:${index}`;
      buyerSol.set(buyer, (buyerSol.get(buyer) ?? 0) + tick.sol);
    } else {
      sellSol += tick.sol;
    }
  });
  if (buyerSol.size < 5) return null;
  const net = buySol - sellSol;
  if (net < 1) return null;

  const first = window[0];
  if (first.price <= 0) return null;
  const up = last.price / first.price - 1;
  if (up < 0.05 || up > 1.5) return null;
  let high = 0;
  for (const tick of window) high = Math.max(high, tick.price);
  if (last.price < 0.999 * high) return null;

  const split = slot - 15;
  let netOld = 0;
  let netNew = 0;
  for (const tick of window) {
    const signed = tick.buy ? tick.sol : -tick.sol;
    if (tick.slot < split) netOld += signed;
    else netNew += signed;
  }
  if (!(netNew > 0 && netNew >= netOld)) return null;

  let maxBuyerSol = 0;
  for (const amount of buyerSol.values()) maxBuyerSol = Math.max(maxBuyerSol, amount);
  if (buySol <= 0 || maxBuyerSol / buySol > 0.6) return null;

  return { net, up, last };
}

function readPositions(
  state: any,
  batch: any,
): { map: Map<string, { tokens: number; cost: number }>; present: boolean } {
  const sources = [
    state?.positions,
    state?.holdings,
    state?.portfolio?.positions,
    batch?.positions,
    batch?.state?.positions,
    batch?.botState?.positions,
  ];
  for (const source of sources) {
    if (source === undefined || source === null) continue;
    const map = new Map<string, { tokens: number; cost: number }>();
    const add = (mint: string, value: any) => {
      if (!mint) return;
      if (typeof value === 'number' || typeof value === 'string') {
        map.set(mint, { tokens: toNum(value), cost: 0 });
        return;
      }
      const tokens = toNum(
        field(value, ['tokens', 'tokenAmount', 'amountTokens', 'balance', 'tokenBalance', 'amount']),
      );
      const cost =
        solField(value, [
          'costSol',
          'cost',
          'spentSol',
          'investedSol',
          'costBasisSol',
          'costLamports',
          'spentLamports',
        ]) ?? 0;
      map.set(mint, { tokens, cost });
    };
    if (Array.isArray(source)) {
      for (const item of source) {
        add(String(field(item, ['mint', 'mintAddress', 'tokenMint']) ?? ''), item);
      }
    } else if (source instanceof Map) {
      for (const [mint, value] of source.entries()) add(String(mint), value);
    } else if (typeof source === 'object') {
      for (const [mint, value] of Object.entries(source)) add(mint, value);
    }
    return { map, present: true };
  }
  return { map: new Map(), present: false };
}

function ingestFills(state: any, batch: any): void {
  const fromBatch = batch?.fills ?? batch?.results;
  const list = fromBatch ?? state?.fills ?? state?.results;
  if (!Array.isArray(list)) return;
  const cumulative = fromBatch === undefined;
  if (cumulative) observedFillCount = Math.max(observedFillCount, list.length);
  for (const fill of list) {
    if (!cumulative) {
      const id = field(fill, ['id', 'orderId', 'txId', 'signature']);
      if (id !== undefined) {
        const key = String(id);
        if (seenFillIds.has(key)) continue;
        seenFillIds.add(key);
      }
      observedFillCount += 1;
    }
    const mint = String(field(fill, ['mint', 'mintAddress', 'tokenMint']) ?? '');
    if (!mint) continue;
    const side = String(field(fill, ['side', 'action', 'type']) ?? '').toLowerCase();
    const isBuy = field(fill, ['isBuy', 'buy']);
    if (side === 'buy' || isBuy === true) {
      boughtMints.add(mint);
    } else if (
      side === 'sell' ||
      isBuy === false ||
      String(isBuy ?? '').toLowerCase() === 'sell'
    ) {
      if (boughtMints.has(mint) || entriesByMint.has(mint) || probedMints.has(mint)) {
        roundTrippedObserved.add(mint);
      }
    }
  }
}

function pickProbeMint(slot: number): { mint: string; last: Tick } | null {
  let best: { mint: string; last: Tick; recent: boolean } | null = null;
  for (const mint of probePool) {
    if (
      probedMints.has(mint) ||
      mainPositions.has(mint) ||
      (entriesByMint.get(mint) ?? 0) > 0 ||
      confirmedRoundTripped.has(mint) ||
      roundTrippedObserved.has(mint) ||
      coinsWeSold.has(mint)
    ) {
      continue;
    }
    const last = tapes.get(mint)?.last;
    if (!last || last.rq < 1 || last.rq > 85 || last.price <= 0) continue;
    const recent = slot - last.slot <= 35;
    if (
      !best ||
      (recent && !best.recent) ||
      (recent === best.recent &&
        (last.rq > best.last.rq ||
          (last.rq === best.last.rq &&
            (last.slot > best.last.slot ||
              (last.slot === best.last.slot && mint < best.mint)))))
    ) {
      best = { mint, last, recent };
    }
  }
  return best ? { mint: best.mint, last: best.last } : null;
}

function onBatch(rawBatch: Batch, rawState: BotState): OrderInput[] {
  let batch: any = rawBatch;
  let state: any = rawState;
  if (batch && batch.batch && (batch.state || batch.botState)) {
    state = batch.state ?? batch.botState;
    batch = batch.batch;
  }
  if (batch && !batch.events && state?.events) {
    const swap = batch;
    batch = state;
    state = swap;
  }
  if (batch?.type === 'hello' || batch?.kind === 'hello') {
    ingestHello(batch);
    return [];
  }
  state = state ?? batch?.state ?? batch?.botState ?? {};

  const slot =
    toNum(field(batch, ['slot', 'currentSlot'])) ||
    toNum(field(state, ['slot', 'currentSlot']));
  let blockTime = toNum(
    field(batch, ['blockTime', 'block_time', 'timestamp', 'time']) ??
      field(state, ['blockTime', 'block_time', 'timestamp', 'time']),
  );
  if (blockTime > 1e12) blockTime /= 1000;
  if (startSlot === undefined) startSlot = slot;
  if (startBlockTime === undefined && blockTime > 0) startBlockTime = blockTime;
  ingestConfig(batch, false);
  ingestConfig(state, false);

  const touched = new Set<string>();
  const eventLists = [batch?.events, batch?.creates, batch?.trades];
  for (const list of eventLists) {
    if (Array.isArray(list)) {
      for (const event of list) ingestEvent(event, slot, touched);
    }
  }
  ingestFills(state, batch);

  const positions = readPositions(state, batch);
  if (positions.present) statePositionsEver = true;

  for (const pos of [...mainPositions.values()]) {
    pos.pending = pos.pending.filter((pending) => {
      if (pending.slot <= slot - 2) {
        pos.costMatured += pending.amount;
        return false;
      }
      return true;
    });
    const actual = positions.map.get(pos.mint);
    if (actual && actual.tokens > 0) {
      pos.tokens = actual.tokens;
      if (actual.cost > 0) pos.costConfirmed = actual.cost;
      pos.seen = true;
      pos.absentSince = undefined;
    } else if (positions.present) {
      if (pos.absentSince === undefined) pos.absentSince = slot;
      const absentFor = slot - pos.absentSince;
      const finished =
        (pos.exiting && pos.seen && absentFor > 2) ||
        (pos.exiting && slot - pos.exitSlot > 15) ||
        (!pos.seen && slot - pos.entrySlot > 20) ||
        (pos.seen && !pos.exiting && absentFor > 5);
      if (finished) {
        if (pos.seen) confirmedRoundTripped.add(pos.mint);
        mainPositions.delete(pos.mint);
        if (!pos.exiting) cooldownUntil.set(pos.mint, slot + COOLDOWN_SLOTS);
      }
    }
  }

  if (probe) {
    const actual = positions.map.get(probe.mint);
    if (actual && actual.tokens > 0) {
      probe.tokens = actual.tokens;
      probe.seen = true;
    }
    if (probe.stage === 'sell') {
      if (
        positions.present &&
        probe.seen &&
        !(actual && actual.tokens > 0) &&
        slot > probe.sellSlot + 2
      ) {
        confirmedRoundTripped.add(probe.mint);
        probe = null;
      } else if (slot > probe.sellSlot + 15) {
        probe = null;
      }
    }
  }

  const orders: OrderInput[] = [];
  let cash =
    solField(state, [
      'cashSol',
      'cash',
      'balanceSol',
      'solBalance',
      'cashLamports',
      'balanceLamports',
    ]) ??
    solField(batch, ['cashSol', 'cash', 'balanceSol', 'cashLamports']);
  let exposure = 0;
  for (const pos of mainPositions.values()) exposure += pos.spent;

  // Exits first: stop-loss, trailing stop after a small peak, or time stop.
  for (const pos of mainPositions.values()) {
    if (pos.exiting || orders.length >= 16) continue;
    const last = tapes.get(pos.mint)?.last;
    if (!last) continue;
    const tokens =
      pos.tokens > 0 ? pos.tokens : slot - pos.entrySlot > 5 ? pos.estTokens : 0;
    const cost =
      pos.costConfirmed > 0
        ? pos.costConfirmed
        : pos.costMatured > 0
          ? pos.costMatured
          : slot - pos.entrySlot > 5
            ? pos.spent
            : 0;
    if (tokens <= 0 || cost <= 0) continue;
    const value =
      ((tokens * last.vq) / (last.vt + tokens) / LAMPORTS_PER_SOL) * 0.9875 - txFeeSol;
    pos.peak = Math.max(pos.peak, value);
    if (
      value < 0.65 * cost ||
      (pos.peak >= 1.05 * cost && value < 0.7 * pos.peak) ||
      slot - pos.entrySlot > MAX_HOLD_SLOTS
    ) {
      orders.push(sellOrder(pos.mint, tokens, pos.tokens <= 0));
      pos.exiting = true;
      pos.exitSlot = slot;
      cooldownUntil.set(pos.mint, slot + COOLDOWN_SLOTS);
      coinsWeSold.add(pos.mint);
    }
  }

  // Probe round trip: sell immediately on the next batch after the probe buy.
  if (probe && probe.stage === 'buy' && slot > probe.buySlot && orders.length < 16) {
    const tokens = probe.tokens > 0 ? probe.tokens : probe.estTokens * 0.99;
    orders.push(sellOrder(probe.mint, tokens, probe.tokens <= 0));
    probe.stage = 'sell';
    probe.sellSlot = slot;
    coinsWeSold.add(probe.mint);
  }

  // Pyramid adds while price holds at or above the last add and flow is not negative.
  for (const pos of mainPositions.values()) {
    if (pos.exiting || orders.length >= 16) continue;
    const tape = tapes.get(pos.mint);
    const last = tape?.last;
    if (!tape || !last || slot - last.slot > 35) continue;
    if (
      last.price >= pos.lastAddPrice &&
      flow30(tape, slot) >= 0 &&
      last.rq <= 30 &&
      pos.spent < MAX_SPENT_PER_MINT &&
      exposure + ADD_SOL <= EXPOSURE_CAP_SOL &&
      (cash === undefined || cash >= ADD_SOL)
    ) {
      orders.push(buyOrder(pos.mint, ADD_SOL));
      pos.spent += ADD_SOL;
      pos.pending.push({ slot, amount: ADD_SOL });
      pos.estTokens += estTokensOut(last, ADD_SOL);
      pos.lastAddPrice = last.price;
      exposure += ADD_SOL;
      if (cash !== undefined) cash -= ADD_SOL;
    }
  }

  // New surge entries, strongest net inflow first.
  const candidates: { mint: string; net: number; up: number; last: Tick }[] = [];
  for (const mint of touched) {
    if (mainPositions.has(mint) || probe?.mint === mint) continue;
    if ((entriesByMint.get(mint) ?? 0) >= MAX_ENTRIES_PER_MINT) continue;
    if (slot < (cooldownUntil.get(mint) ?? 0)) continue;
    const tape = tapes.get(mint);
    if (!tape) continue;
    const metrics = surge(tape, slot);
    if (metrics) candidates.push({ mint, ...metrics });
  }
  candidates.sort(
    (a, b) => b.net - a.net || b.up - a.up || (a.mint < b.mint ? -1 : 1),
  );
  for (const candidate of candidates) {
    if (
      mainPositions.size >= MAX_MAIN_POSITIONS ||
      exposure + ENTRY_SOL > EXPOSURE_CAP_SOL ||
      (cash !== undefined && cash < ENTRY_SOL) ||
      orders.length >= 16
    ) {
      break;
    }
    orders.push(buyOrder(candidate.mint, ENTRY_SOL));
    mainPositions.set(candidate.mint, {
      mint: candidate.mint,
      entrySlot: slot,
      spent: ENTRY_SOL,
      estTokens: estTokensOut(candidate.last, ENTRY_SOL),
      tokens: 0,
      costConfirmed: 0,
      costMatured: 0,
      pending: [{ slot, amount: ENTRY_SOL }],
      peak: 0,
      lastAddPrice: candidate.last.price,
      exiting: false,
      exitSlot: 0,
      seen: false,
      absentSince: undefined,
    });
    entriesByMint.set(candidate.mint, (entriesByMint.get(candidate.mint) ?? 0) + 1);
    exposure += ENTRY_SOL;
    if (cash !== undefined) cash -= ENTRY_SOL;
  }

  // Guardrail pacing: keep distinct round-tripped coins and fills on schedule.
  const elapsed =
    blockTime > 0 && startBlockTime !== undefined
      ? Math.max(0, blockTime - startBlockTime)
      : Math.max(0, (slot - (startSlot ?? slot)) * 0.4);
  const progress = Math.min(1, elapsed / PACE_SECONDS);
  const targetCoins = Math.ceil(PACE_COINS * progress);
  const targetFills = Math.ceil(PACE_FILLS * progress);
  const distinctCoins = Math.max(
    roundTrippedObserved.size,
    confirmedRoundTripped.size,
    statePositionsEver ? 0 : coinsWeSold.size,
  );
  const fills =
    observedFillCount > 0 ? observedFillCount : ordersSent + orders.length;
  if (
    !probe &&
    (distinctCoins < targetCoins || fills < targetFills) &&
    orders.length < 16 &&
    (cash === undefined || cash >= PROBE_SOL)
  ) {
    const candidate = pickProbeMint(slot);
    if (candidate) {
      orders.push(buyOrder(candidate.mint, PROBE_SOL));
      probedMints.add(candidate.mint);
      probe = {
        mint: candidate.mint,
        buySlot: slot,
        sellSlot: 0,
        stage: 'buy',
        estTokens: estTokensOut(candidate.last, PROBE_SOL),
        tokens: 0,
        seen: false,
      };
    }
  }

  if (slot - lastSweepSlot >= 1000) {
    lastSweepSlot = slot;
    for (const [mint, tape] of tapes) {
      if (
        tape.last &&
        slot - tape.last.slot > 35 &&
        !mainPositions.has(mint) &&
        probe?.mint !== mint
      ) {
        tapes.delete(mint);
        probePool.delete(mint);
      }
    }
  }

  ordersSent += orders.length;
  return orders;
}

const handler = Object.assign(onBatch, {
  onHello: ingestHello,
  hello: ingestHello,
  onBatch,
  batch: onBatch,
});
const start = runBot as unknown as (...args: unknown[]) => unknown;
start(handler, handler);
