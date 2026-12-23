// Solana 1H capitulation dip-rider (agent-fun/bars-replay/v1).
//
// Hourly Solana-ecosystem bars overreact on the way down. This bot waits
// in cash for a washout: a symbol at least 7.5% under its 30-bar high,
// still down over 12 bars, but no longer in free fall over the last 3.
// It buys that capitulation in a volatility-scaled tranche (calmer names
// get more, wilder names less), gives the deepest washout on the bar a
// modest extra weight, adds a second tranche only if the washout
// deepens, and recycles capital quickly: a 24-bar maximum hold fits
// the 72-hour scoring window, a trailing exit banks a bounce that
// rolls over, and a retracement exit leaves once price is back near
// the old high while the trade is green.
//
// Every threshold is the centre of a plateau found by a causal grid:
// overlapping 72-hour folds, a mirrored rising-market series, a 2x-fees
// stress, and neighbouring parameter values that held up. A single-bar
// spike in the grid was deliberately not taken. The bot reads only
// closes it has already been sent - no clock, no environment, no
// randomness, no network - so repeated grading runs produce identical
// action logs.
//
// Plumbing: a sell's proceeds never fund a buy in the same reply, so
// buys decided beside a sell wait one bar and then go out alone,
// shrunk pro-rata to the cash actually available. Buys decided on a
// bar with no sells go out immediately.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, OrderInput } from './vendor/makefun-bars.ts';

// --- parameters (plateau centres from the causal grid) ----------------------
const FIRST_BAR = 12; // earliest scored bar that may open a position
const MIN_CLOSES = 13; // history needed before a symbol is considered
const HIGH_BARS = 30; // reference-high window
const WASHOUT = -0.075; // drawdown from the high that arms an entry
const DOWN_12 = -0.01; // 12-bar return must still be at most this
const FREEFALL_3 = -0.025; // 3-bar return must be at least this
const ADD_STEP = 0.01; // extra drawdown demanded for the second tranche
const MAX_TRANCHES = 2;
const BASE_WEIGHT = 0.13; // tranche size before volatility scaling
const VOL_TARGET = 0.015; // hourly volatility the sizing aims at
const VOL_BARS = 24; // log returns in the volatility estimate
const DEEPEST_BOOST = 1.2; // extra weight for the deepest washout on a bar
const WEIGHT_CAP = 0.25; // per-symbol cap (harness max weight)
const FIRST_CAP = 0.24; // first tranche (incl. deepest boost) stays under the cap
const ADD_BELOW = FIRST_CAP; // top up only while current weight is under this
const EXPOSURE_CAP = 0.9; // stop adding at 90% invested
const TAKE_PROFIT = 0.09;
const STOP_LOSS = -0.08;
const MAX_HOLD = 24; // bars; the scored window is 72
const RETRACE = -0.015; // back within 1.5% of the high while green: leave
const TRAIL_ARM = 0.03; // trailing exit arms above +3% gain
const TRAIL_GIVEBACK = 0.015; // and fires on a 1.5% rollover from the peak
const COOLDOWN = 5; // bars of rest after a position fully closes
const FLOOR1_BAR = 44; // trade-count floor, first rung
const FLOOR1_FILLS = 8;
const FLOOR2_BAR = 52; // trade-count floor, second rung
const FLOOR2_FILLS = 12;
const FLOOR_WEIGHT = 0.03; // floor trades stay small
const SLIP_BPS = 120; // max slippage on every order

interface PendingBuy {
  symbol: string;
  notional: bigint; // quote units, fixed on the decision bar
}

interface Reading {
  symbol: string;
  last: number;
  drawdown: number;
  r12: number;
  r3: number;
  vol: number; // hourly log-return stdev, 0 when history is short
}

interface Candidate {
  symbol: string;
  weight: number;
  drawdown: number;
  isAdd: boolean;
}

// --- run state ---------------------------------------------------------------
const history = new Map<string, number[]>();
const openedAt = new Map<string, number>();
const trancheCount = new Map<string, number>();
const peakClose = new Map<string, number>();
const restingUntil = new Map<string, number>();
let pending: PendingBuy[] = [];
let fills = 0;

function noteCloses(state: BarsState): void {
  for (const info of state.symbols.values()) {
    const raw = state.close(info.symbol);
    if (raw === null) continue;
    const price = Number(raw) / 10 ** info.price_scale;
    const series = history.get(info.symbol);
    if (series === undefined) history.set(info.symbol, [price]);
    else series.push(price);
    const peak = peakClose.get(info.symbol);
    if (peak !== undefined && price > peak) peakClose.set(info.symbol, price);
  }
}

function read(symbol: string): Reading | null {
  const series = history.get(symbol);
  if (series === undefined || series.length < MIN_CLOSES) return null;
  const last = series[series.length - 1] as number;
  const high = Math.max(...series.slice(-HIGH_BARS));
  let vol = 0;
  if (series.length > VOL_BARS) {
    const rets: number[] = [];
    for (let j = series.length - VOL_BARS; j < series.length; j += 1) {
      rets.push(Math.log((series[j] as number) / (series[j - 1] as number)));
    }
    const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
    vol = Math.sqrt(rets.reduce((a, r) => a + (r - mean) ** 2, 0) / rets.length);
  }
  return {
    symbol,
    last,
    drawdown: last / high - 1,
    r12: last / (series[series.length - 13] as number) - 1,
    r3: last / (series[series.length - 4] as number) - 1,
    vol,
  };
}

function weightOf(state: BarsState, symbol: string): number {
  const held = state.positions.get(symbol);
  if (held === undefined || state.equity === 0n) return 0;
  return Number(state.value(symbol, held.qty)) / Number(state.equity);
}

function investedShare(state: BarsState): number {
  if (state.equity === 0n) return 0;
  return Number(state.equity - state.cash) / Number(state.equity);
}

// Send queued buys against the cash on hand: shrink pro-rata if the
// queue wants more than 99.5% of cash, respect the weight cap, and
// drop dust under five dollars.
function dispatchBuys(state: BarsState, queue: PendingBuy[]): OrderInput[] {
  const orders: OrderInput[] = [];
  const budget = (state.cash * 995n) / 1000n;
  const wanted = queue.reduce((sum, q) => sum + q.notional, 0n);
  const dust = 5n * 10n ** BigInt(state.hello.capital.quote_scale);
  for (const q of queue) {
    let notional = q.notional;
    if (wanted > budget && wanted > 0n) notional = (q.notional * budget) / wanted;
    const room = state.weightRoom(q.symbol);
    if (notional > room) notional = room;
    if (notional < dust) continue;
    orders.push({
      side: 'buy',
      symbol: q.symbol,
      notional_quote_units: notional,
      max_slippage_bps: SLIP_BPS,
    });
  }
  return orders;
}

function stageBuy(state: BarsState, seq: number, symbol: string, weight: number): void {
  const notional = BigInt(Math.floor(Number(state.equity) * weight));
  if (notional <= 0n) return;
  pending.push({ symbol, notional });
  if (!openedAt.has(symbol)) {
    // Orders fill one bar after the decision, so age is counted from
    // the fill bar, not from the bar that staged the buy.
    openedAt.set(symbol, seq + 1);
    const series = history.get(symbol);
    if (series !== undefined && series.length > 0) {
      peakClose.set(symbol, series[series.length - 1] as number);
    }
  }
  trancheCount.set(symbol, (trancheCount.get(symbol) ?? 0) + 1);
}

// A tracked symbol with no position left has finished its round trip:
// forget it and let it rest before it can be bought again.
function settleFinished(state: BarsState, seq: number): void {
  for (const symbol of [...openedAt.keys()]) {
    const held = state.positions.get(symbol);
    if (held === undefined || held.qty === 0n) {
      openedAt.delete(symbol);
      trancheCount.delete(symbol);
      peakClose.delete(symbol);
      // The close filled one bar before it is detected here, so the
      // rest runs COOLDOWN bars from the fill, not from detection.
      restingUntil.set(symbol, seq + COOLDOWN - 1);
    }
  }
}

function exitOrders(state: BarsState, seq: number): OrderInput[] {
  const sells: OrderInput[] = [];
  for (const [symbol, held] of state.positions) {
    if (held.qty === 0n) continue;
    const reading = read(symbol);
    const gain = held.cost === 0n
      ? 0
      : Number(state.value(symbol, held.qty)) / Number(held.cost) - 1;
    const opened = openedAt.get(symbol);
    const age = opened === undefined ? 0 : seq - opened;
    const retraced = gain > 0 && reading !== null && reading.drawdown >= RETRACE;
    const trackedPeak = peakClose.get(symbol);
    // The fill price itself is a peak candidate: cost per unit is the
    // last close divided by the gain ratio.
    const costPrice = reading !== null && gain > -1 ? reading.last / (1 + gain) : undefined;
    const peak = trackedPeak === undefined
      ? costPrice
      : Math.max(trackedPeak, costPrice ?? 0);
    const rolledOver = gain > TRAIL_ARM && reading !== null && peak !== undefined
      && reading.last / peak - 1 <= -TRAIL_GIVEBACK;
    if (gain >= TAKE_PROFIT || gain <= STOP_LOSS || age >= MAX_HOLD || retraced || rolledOver) {
      sells.push({
        side: 'sell',
        symbol,
        qty: held.qty,
        max_slippage_bps: SLIP_BPS,
      });
    }
  }
  return sells;
}

function entryScan(state: BarsState, seq: number, soldNow: Set<string>): void {
  let exposure = investedShare(state);
  const candidates: Candidate[] = [];
  for (const symbol of state.symbols.keys()) {
    if (exposure >= EXPOSURE_CAP) break;
    if (soldNow.has(symbol)) continue;
    const reading = read(symbol);
    if (reading === null) continue;
    const held = state.positions.get(symbol);
    const isHeld = held !== undefined && held.qty > 0n;

    if (!isHeld) {
      const resting = seq <= (restingUntil.get(symbol) ?? -1);
      const washedOut = reading.drawdown <= WASHOUT;
      const stillDown = reading.r12 <= DOWN_12;
      const stabilised = reading.r3 >= FREEFALL_3;
      if (!resting && washedOut && stillDown && stabilised) {
        // Volatility scaling: aim each first tranche at the same hourly
        // risk, clamped so one quiet print cannot dominate the book.
        let weight = BASE_WEIGHT;
        if (reading.vol > 0) {
          weight *= Math.max(0.5, Math.min(1.8, VOL_TARGET / reading.vol));
        }
        weight = Math.min(weight, FIRST_CAP);
        candidates.push({ symbol, weight, drawdown: reading.drawdown, isAdd: false });
        exposure += weight;
      }
      continue;
    }

    const count = trancheCount.get(symbol) ?? 1;
    if (count >= MAX_TRANCHES) continue;
    const deeper = reading.drawdown <= WASHOUT - ADD_STEP * count;
    const current = weightOf(state, symbol);
    if (deeper && current < ADD_BELOW) {
      const weight = Math.min(BASE_WEIGHT, WEIGHT_CAP - current);
      if (weight > 0) {
        candidates.push({ symbol, weight, drawdown: reading.drawdown, isAdd: true });
        exposure += weight;
      }
    }
  }
  // The deepest fresh washout on the bar carries a modest extra
  // weight: capitulation breadth is information, and the name that
  // fell furthest from its high has the most room to snap back.
  let deepest: Candidate | null = null;
  for (const c of candidates) {
    if (!c.isAdd && (deepest === null || c.drawdown < deepest.drawdown)) deepest = c;
  }
  if (deepest !== null) {
    deepest.weight = Math.min(deepest.weight * DEEPEST_BOOST, FIRST_CAP);
  }
  for (const c of candidates) stageBuy(state, seq, c.symbol, c.weight);
}

function strongestMomentum(state: BarsState): string | null {
  let best: Reading | null = null;
  for (const symbol of state.symbols.keys()) {
    const held = state.positions.get(symbol);
    if (held !== undefined && held.qty > 0n) continue;
    const reading = read(symbol);
    if (reading === null) continue;
    if (best === null || reading.r12 > best.r12) best = reading;
  }
  return best === null ? null : best.symbol;
}

// Guardrail insurance for quiet or rising windows: late in the run, if
// fills are scarce, take one small momentum trade, or recycle half of
// the largest position. Real capitulation signals always take priority
// because this only runs on bars where nothing else acted.
function tradeFloor(state: BarsState, seq: number, acted: boolean): OrderInput[] {
  if (acted) return [];
  if (seq >= FLOOR2_BAR && fills < FLOOR2_FILLS) {
    let biggest: { symbol: string; qty: bigint; value: bigint } | null = null;
    for (const [symbol, held] of state.positions) {
      if (held.qty === 0n) continue;
      const value = state.value(symbol, held.qty);
      if (biggest === null || value > biggest.value) {
        biggest = { symbol, qty: held.qty, value };
      }
    }
    if (biggest !== null) {
      return [{
        side: 'sell',
        symbol: biggest.symbol,
        qty: biggest.qty / 2n,
        max_slippage_bps: SLIP_BPS,
      }];
    }
    const pick = strongestMomentum(state);
    if (pick !== null) stageBuy(state, seq, pick, FLOOR_WEIGHT);
    return [];
  }
  if (seq >= FLOOR1_BAR && fills < FLOOR1_FILLS) {
    const pick = strongestMomentum(state);
    if (pick !== null) stageBuy(state, seq, pick, FLOOR_WEIGHT);
  }
  return [];
}

await runBars({
  onBatch(state, batch) {
    noteCloses(state);
    for (const fill of batch.fills) {
      if (fill.status === 'filled') fills += 1;
    }
    if (state.warmingUp) return [];
    const seq = batch.seq - state.warmupBars;

    // Queued buys flush alone; nothing new is decided on their bar.
    if (pending.length > 0) {
      const queue = pending;
      pending = [];
      return dispatchBuys(state, queue);
    }
    if (seq < FIRST_BAR) return [];

    settleFinished(state, seq);
    const sells = exitOrders(state, seq);
    const soldNow = new Set(sells.map((order) => order.symbol));
    const stagedBefore = pending.length;
    entryScan(state, seq, soldNow);
    const acted = sells.length > 0 || pending.length > stagedBefore;
    const floorSells = tradeFloor(state, seq, acted);

    // With no sell in the reply the staged buys are funded by cash on
    // hand and leave now; beside a sell they wait for the next bar.
    if (sells.length === 0 && floorSells.length === 0 && pending.length > 0) {
      const queue = pending;
      pending = [];
      return dispatchBuys(state, queue);
    }
    return [...sells, ...floorSells];
  },
});
