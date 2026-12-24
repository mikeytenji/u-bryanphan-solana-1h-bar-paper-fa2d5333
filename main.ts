// Solana 1H washout buyer — deterministic paper bot for the make.fun
// solana-bars-1h template (bars-forward-72h, ranked by net PnL).
//
// Idea in one breath: hourly crypto bars overreact. When a symbol has
// fallen far enough below its recent 30-bar high, the 12-bar trend is
// still down, but the last 3 bars have stopped bleeding, we step in with
// a volatility-sized first tranche. One deeper add is allowed if the
// washout extends. Exits are mechanical: bank a solid gain, cut a real
// loss, take profit when price claws back near the high, trail a winner
// that rolls over, or leave after a day either way. A quiet spell after
// every exit keeps us from re-entering the same chop, and a small
// momentum "trade floor" guarantees the minimum-trades guardrail even
// in a window where no washout ever prints.
//
// Everything here is a pure function of the bars the harness sends:
// no network, no clock, no randomness, no wallet, no real funds.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, OrderInput } from './vendor/makefun-bars.ts';

// --- tuning constants (fractions, not percents) ---------------------------
const DIP = -0.075; // drawdown from the 30-bar high that counts as washed out
const TREND_12 = -0.01; // 12-bar return must still be at most this
const BLEED_3 = -0.03; // 3-bar return must have stabilised above this
const BASE_WEIGHT = 0.11; // first-tranche weight before volatility scaling
const VOL_TARGET = 0.018; // hourly log-return stdev we size against
const VOL_SCALE_MIN = 0.5;
const VOL_SCALE_MAX = 1.8;
const FIRST_CAP = 0.24; // first tranche never exceeds this weight
const DEEPEST_BOOST = 1.2; // extra size for the single deepest fresh dip
const ADD_STEP = 0.0175; // second tranche needs this much more drawdown
const ADD_SCALE = 1.3; // the deeper add is sized above the base weight
const ADD_CAP = 0.25; // adds stop once current weight reaches FIRST_CAP
const MAX_NEW_BUYS = 3; // at most this many buys staged per bar, deepest first
const MAX_TRANCHES = 2;
const EXPOSURE_CAP = 0.9; // stop scanning once this much equity is deployed
const TAKE_PROFIT = 0.09;
const STOP_LOSS = -0.08;
const RETRACE_BAND = -0.015; // profitable and back within this of the high: bank it
const TRAIL_ARM = 0.03; // trailing exit only arms above this gain
const TRAIL_DROP = -0.0125; // ...and fires on this fall from the peak
const MAX_HOLD_BARS = 24;
const COOLDOWN_BARS = 5;
const SLIPPAGE_BPS = 120;
const CASH_KEEP = 0.995; // never commit the last half percent of cash
const DUST_USDC = 5; // buys smaller than this are not worth the fee
const FLOOR_WEIGHT = 0.02; // momentum trade-floor size
const FLOOR_EARLY_BAR = 44; // by here we want at least 8 fills
const FLOOR_EARLY_FILLS = 8;
const FLOOR_LATE_BAR = 52; // by here we want at least 12 fills
const FLOOR_LATE_FILLS = 12;
const FIRST_SIGNAL_BAR = 12; // need a 13-close window before judging anything

// --- per-symbol memory -----------------------------------------------------
interface Track {
  closes: number[]; // decoded close prices, oldest first
  openedAt: number | null; // scored-bar index the position fills on
  tranches: number; // buys staged for the current position
  peak: number | null; // highest close seen since the position opened
  restUntil: number; // fresh entries blocked while seq <= this
}

const tracks = new Map<string, Track>();
let fillCount = 0;
let waitingBuys: StagedBuy[] = []; // buys held back one bar behind a sell

interface StagedBuy {
  symbol: string;
  notional: bigint;
}

function trackFor(symbol: string): Track {
  let t = tracks.get(symbol);
  if (t === undefined) {
    t = { closes: [], openedAt: null, tranches: 0, peak: null, restUntil: -1 };
    tracks.set(symbol, t);
  }
  return t;
}

// --- reading one symbol's recent bars --------------------------------------
interface Reading {
  last: number;
  drawdown: number; // last vs highest of the last 30 closes, minus one
  ret12: number; // last vs the close 13 bars back
  ret3: number; // last vs the close 4 bars back
  vol: number; // stdev of the last 24 hourly log returns, 0 if too short
}

function readSymbol(t: Track): Reading | null {
  const c = t.closes;
  if (c.length < 13) return null;
  const last = c[c.length - 1] as number;
  let high = last;
  for (let i = Math.max(0, c.length - 30); i < c.length; i++) {
    if ((c[i] as number) > high) high = c[i] as number;
  }
  let vol = 0;
  if (c.length >= 25) {
    const rets: number[] = [];
    for (let i = c.length - 24; i < c.length; i++) {
      rets.push(Math.log((c[i] as number) / (c[i - 1] as number)));
    }
    const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
    const variance = rets.reduce((a, b) => a + (b - mean) * (b - mean), 0) / rets.length;
    vol = Math.sqrt(variance);
  }
  return {
    last,
    drawdown: last / high - 1,
    ret12: last / (c[c.length - 13] as number) - 1,
    ret3: last / (c[c.length - 4] as number) - 1,
    vol,
  };
}

// --- account helpers ---------------------------------------------------------
function weightOf(state: BarsState, symbol: string): number {
  const pos = state.positions.get(symbol);
  if (pos === undefined || state.equity === 0n) return 0;
  return Number(state.value(symbol, pos.qty)) / Number(state.equity);
}

function investedShare(state: BarsState): number {
  if (state.equity === 0n) return 0;
  return Number(state.equity - state.cash) / Number(state.equity);
}

function clamp(x: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, x));
}

// Record a buy decision: size it off equity, stamp the bookkeeping that
// the exit rules will need, and hand back the notional to dispatch.
function stageBuy(state: BarsState, symbol: string, weight: number, seq: number): StagedBuy {
  const t = trackFor(symbol);
  const notional = BigInt(Math.floor(Number(state.equity) * weight));
  if (t.openedAt === null) {
    // Orders decided on this bar fill on the next one (1-bar latency).
    t.openedAt = seq + 1;
    const r = readSymbol(t);
    t.peak = r === null ? null : r.last;
  }
  t.tranches += 1;
  return { symbol, notional };
}

// Turn staged buys into wire orders: respect the cash budget (shrinking
// pro-rata when the wish list is too big), the per-symbol weight room,
// and drop dust that would only feed the fee schedule.
function dispatchBuys(state: BarsState, staged: StagedBuy[]): OrderInput[] {
  if (staged.length === 0) return [];
  const budget = (state.cash * BigInt(Math.round(CASH_KEEP * 1000))) / 1000n;
  const wanted = staged.reduce((a, b) => a + b.notional, 0n);
  const dustFloor = BigInt(DUST_USDC) * 10n ** BigInt(state.hello.capital.quote_scale);
  const orders: OrderInput[] = [];
  for (const b of staged) {
    let amount = b.notional;
    if (wanted > budget && wanted > 0n) amount = (amount * budget) / wanted;
    const room = state.weightRoom(b.symbol);
    if (amount > room) amount = room;
    if (amount < dustFloor) continue;
    orders.push({
      side: 'buy',
      symbol: b.symbol,
      notional_quote_units: amount,
      max_slippage_bps: SLIPPAGE_BPS,
    });
  }
  return orders;
}

function sellAll(state: BarsState, symbol: string): OrderInput | null {
  const pos = state.positions.get(symbol);
  if (pos === undefined || pos.qty === 0n) return null;
  return { side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS };
}

// Strongest 12-bar momentum among symbols we do not hold — the trade
// floor's fallback when no washout entry has shown up.
function strongestMomentum(state: BarsState): string | null {
  let best: string | null = null;
  let bestRet = -Infinity;
  for (const symbol of state.symbols.keys()) {
    if (state.positions.has(symbol)) continue;
    const r = readSymbol(trackFor(symbol));
    if (r === null) continue;
    if (r.ret12 > bestRet) {
      bestRet = r.ret12;
      best = symbol;
    }
  }
  return best;
}

await runBars({
  onBatch(state, batch) {
    // 1. Remember every close, and keep each open position's peak honest.
    for (const bar of batch.bars) {
      const meta = state.symbols.get(bar.symbol);
      if (meta === undefined) continue;
      const price = Number(bar.c) / 10 ** meta.price_scale;
      const t = trackFor(bar.symbol);
      t.closes.push(price);
      if (t.openedAt !== null && (t.peak === null || price > t.peak)) t.peak = price;
    }
    for (const fill of batch.fills) {
      if (fill.status === 'filled') fillCount += 1;
    }

    if (state.warmingUp) return [];
    const seq = batch.seq - state.warmupBars;

    // 2. Buys that waited behind yesterday's sell go out on their own,
    //    now that the sale proceeds are actually in the account.
    if (waitingBuys.length > 0) {
      const flush = waitingBuys;
      waitingBuys = [];
      return dispatchBuys(state, flush);
    }

    if (seq < FIRST_SIGNAL_BAR) return [];

    // 3. Positions that have disappeared since last bar are settled:
    //    clear their bookkeeping and start the cooldown clock.
    for (const [symbol, t] of tracks) {
      if (t.openedAt !== null && !state.positions.has(symbol)) {
        t.openedAt = null;
        t.tranches = 0;
        t.peak = null;
        t.restUntil = seq + COOLDOWN_BARS - 1;
      }
    }

    // 4. Exits first — freeing cash and attention before any new risk.
    const sells: OrderInput[] = [];
    const soldNow = new Set<string>();
    for (const [symbol, pos] of state.positions) {
      const t = trackFor(symbol);
      const r = readSymbol(t);
      if (r === null || pos.cost === 0n) continue;
      const gain = Number(state.value(symbol, pos.qty)) / Number(pos.cost) - 1;
      const age = t.openedAt === null ? 0 : seq - t.openedAt;
      const impliedCost = r.last / (1 + gain);
      const peak = Math.max(t.peak ?? r.last, impliedCost);
      const banked = gain > 0 && r.drawdown >= RETRACE_BAND;
      const trailed = gain > TRAIL_ARM && r.last / peak - 1 <= TRAIL_DROP;
      if (gain >= TAKE_PROFIT || gain <= STOP_LOSS || age >= MAX_HOLD_BARS || banked || trailed) {
        const order = sellAll(state, symbol);
        if (order !== null) {
          sells.push(order);
          soldNow.add(symbol);
        }
      }
    }

    // 5. Entry scan. Fresh washouts are collected first so the deepest
    //    one can be sized up; adds to existing positions ride along.
    interface Candidate {
      symbol: string;
      weight: number;
      fresh: boolean;
      drawdown: number;
    }
    const candidates: Candidate[] = [];
    for (const symbol of state.symbols.keys()) {
      if (soldNow.has(symbol)) continue;
      const t = trackFor(symbol);
      const r = readSymbol(t);
      if (r === null) continue;
      const held = state.positions.has(symbol);
      if (!held) {
        if (seq <= t.restUntil) continue;
        if (r.drawdown <= DIP && r.ret12 <= TREND_12 && r.ret3 >= BLEED_3) {
          let weight = BASE_WEIGHT;
          if (r.vol > 0) {
            weight *= clamp(VOL_TARGET / r.vol, VOL_SCALE_MIN, VOL_SCALE_MAX);
          }
          candidates.push({
            symbol,
            weight: Math.min(weight, FIRST_CAP),
            fresh: true,
            drawdown: r.drawdown,
          });
        }
      } else if (t.tranches < MAX_TRANCHES && t.tranches > 0) {
        const deeper = DIP - ADD_STEP * t.tranches;
        const current = weightOf(state, symbol);
        if (r.drawdown <= deeper && current < FIRST_CAP) {
          candidates.push({
            symbol,
            weight: Math.min(BASE_WEIGHT * ADD_SCALE, ADD_CAP - current),
            fresh: false,
            drawdown: r.drawdown,
          });
        }
      }
    }

    // The single deepest fresh washout earns the boost.
    let deepest: Candidate | null = null;
    for (const c of candidates) {
      if (c.fresh && (deepest === null || c.drawdown < deepest.drawdown)) deepest = c;
    }
    if (deepest !== null) {
      deepest.weight = Math.min(deepest.weight * DEEPEST_BOOST, FIRST_CAP);
    }

    // Concentration beats spraying: only the deepest few buys go out.
    candidates.sort((a, b) => a.drawdown - b.drawdown);
    const staged: StagedBuy[] = [];
    let deployed = investedShare(state);
    for (const c of candidates.slice(0, MAX_NEW_BUYS)) {
      if (deployed >= EXPOSURE_CAP) break;
      staged.push(stageBuy(state, c.symbol, c.weight, seq));
      deployed += c.weight;
    }

    // 6. Trade floor: only on a bar where nothing else happened, and
    //    only while the fill count is behind schedule.
    if (sells.length === 0 && staged.length === 0) {
      if (seq >= FLOOR_LATE_BAR && fillCount < FLOOR_LATE_FILLS) {
        // Trim half of the biggest holding; with no holding at all,
        // open a small momentum position instead.
        let biggest: string | null = null;
        let biggestValue = 0n;
        for (const [symbol, pos] of state.positions) {
          const v = state.value(symbol, pos.qty);
          if (v > biggestValue) {
            biggestValue = v;
            biggest = symbol;
          }
        }
        if (biggest !== null) {
          const pos = state.positions.get(biggest);
          if (pos !== undefined && pos.qty > 1n) {
            sells.push({
              side: 'sell',
              symbol: biggest,
              qty: pos.qty / 2n,
              max_slippage_bps: SLIPPAGE_BPS,
            });
          }
        } else {
          const pick = strongestMomentum(state);
          if (pick !== null) staged.push(stageBuy(state, pick, FLOOR_WEIGHT, seq));
        }
      } else if (seq >= FLOOR_EARLY_BAR && fillCount < FLOOR_EARLY_FILLS) {
        const pick = strongestMomentum(state);
        if (pick !== null) staged.push(stageBuy(state, pick, FLOOR_WEIGHT, seq));
      }
    }

    // 7. Buys travel alone today, or wait a bar if a sell is leaving —
    //    the harness would judge them against pre-sale cash otherwise.
    if (staged.length === 0) return sells;
    if (sells.length > 0) {
      waitingBuys = staged;
      return sells;
    }
    return dispatchBuys(state, staged);
  },
});
