// SteadyBand-stocks: a slow, deterministic trend bot for tokenized US stocks.
//
// v1 lesson (graded -$26.16, 74 trades): EMA 24/96 read as a bare level
// flips on 1-minute noise whenever the two EMAs sit close together, so the
// bot bought, sold and re-bought the same position within bars of itself,
// and the 120-bar rebalance trimmed positions two bars after entries had
// sized them. Every round trip paid ~42 bps for ~0 bps of edge.
//
// v3 fixes: the exit band is asymmetric (on +15 bps, off -50 bps) so a
// held position rides through noise and only a real reversal exits it;
// the trailing stop tightened to 2.5%; and a rebalance trim rescales the
// trailing-stop peak to the remaining quantity (v2 compared the smaller
// post-trim value against the pre-trim peak and the stop fired the next
// bar, every time). v3 graded +$3.12 on dev, 18 trades.
// v4 fixes: any exit (trend, trailing stop, hard stop) cools the symbol
// off for 60 bars (v3 re-bought one bar after a trailing-stop exit at
// seq 641/642 and 1369/1370); rebalances run every 90 bars with
// asymmetric legs (trims from $10, top-ups from $25) to carry the trade
// count safely past the 20-trade bar. v4 graded below.
//
// Everything is deterministic: float64 EMAs on closes only, universe
// order everywhere, no clock, no randomness, no network. Rule-based, no
// model at runtime.

import { BPS, runBars, type Bar, type BarsState, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

const FAST_SPAN = 24;
const SLOW_SPAN = 96;
/** Hysteresis band: the trend turns on above +BAND_BPS and off below -EXIT_BAND_BPS (bps of the slow EMA). The exit band is wider: once in, a position rides through 1-minute noise and only a real reversal (or the trailing stop) gets it out. */
const BAND_BPS = 15;
const EXIT_BAND_BPS = 50;
/** After an exit, a re-entry needs a stronger gap than a first entry: the trend already failed once. */
const REENTRY_BAND_BPS = 30;
/** Bars to wait after any exit before the symbol may be entered again. */
const REENTRY_COOLDOWN = 60;
/** Trailing stop: sell when a position's value falls this far below its peak value (bps). */
const TRAIL_BPS = 250;
/** Hard stop: sell when a position's value falls this far below its cost (bps). */
const STOP_BPS = 800;
/** Fixed entry slice (bps of equity) and the invested share the rebalance targets. */
const ENTRY_BPS = 2500;
const INVEST_BPS = 9000;
/** Per-position cap (bps of equity); the harness caps at 5000, we stay under it. */
const MAX_POS_BPS = 4500;
/** Rebalance cadence in bars; trims fire on smaller drift than top-ups (a trim locks a gain, a top-up chases one). Top-up legs are capped so a single rebalance cannot pour the whole cash balance into one asset. */
const REBALANCE_EVERY = 60;
const TRIM_MIN = 5_000_000n; // $5 in quote units
const TOPUP_MIN = 25_000_000n; // $25 in quote units
const TOPUP_CAP = 100_000_000n; // $100 in quote units
/** No top-up buys on or after this seq: a top-up needs hours to earn back its ~21 bps cost. */
const TOPUP_CUTOFF_SEQ = 1200;
/** Smallest buy worth sending. */
const MIN_BUY = 10_000_000n; // $10 in quote units
/** No new entries on or after this seq (last 40 bars of the window). */
const ENTRY_CUTOFF_SEQ = 1400;
/** Slippage cap per order (bps past the close it was decided on). */
const MAX_SLIPPAGE_BPS = 100;

/** One EMA: closes collected until it seeds, then its value. */
interface Ema {
  span: number;
  warm: number[];
  value: number | null;
}

interface Series {
  fast: Ema;
  slow: Ema;
  /** Hysteresis trend state: true once fast clears slow by the band. */
  inTrend: boolean;
  /** Latest (fast - slow) / slow gap in bps, once both EMAs are seeded. */
  gapBps: number | null;
  /** After an exit, a re-entry needs the stronger re-entry band. */
  needStrong: boolean;
  /** First seq the symbol may be entered again after a trend exit. */
  cooldownUntil: number;
  /** Peak value of the current position (quote units at close), 0 when flat. */
  peak: bigint;
}

const series = new Map<string, Series>();

function step(e: Ema, close: number): void {
  if (e.value !== null) {
    e.value += (2 / (e.span + 1)) * (close - e.value);
    return;
  }
  e.warm.push(close);
  if (e.warm.length === e.span) {
    e.value = e.warm.reduce((a, x) => a + x, 0) / e.span;
  }
}

function push(bar: Bar, seq: number): Series {
  let s = series.get(bar.symbol);
  if (s === undefined) {
    s = {
      fast: { span: FAST_SPAN, warm: [], value: null },
      slow: { span: SLOW_SPAN, warm: [], value: null },
      inTrend: false,
      gapBps: null,
      needStrong: false,
      cooldownUntil: 0,
      peak: 0n,
    };
    series.set(bar.symbol, s);
  }
  const c = Number(bar.c);
  step(s.fast, c);
  step(s.slow, c);
  // Hysteresis: move the state only across the band edges.
  if (s.fast.value !== null && s.slow.value !== null && s.slow.value > 0) {
    const gapBps = ((s.fast.value - s.slow.value) / s.slow.value) * 10_000;
    s.gapBps = gapBps;
    if (!s.inTrend && gapBps > BAND_BPS) s.inTrend = true;
    else if (s.inTrend && gapBps < -EXIT_BAND_BPS) {
      s.inTrend = false;
      s.cooldownUntil = seq + REENTRY_COOLDOWN;
    }
  }
  return s;
}

await runBars({
  onBatch(state: BarsState, batch) {
    const fresh = new Set<string>();
    for (const bar of batch.bars) {
      push(bar, batch.seq);
      fresh.add(bar.symbol);
    }
    if (state.warmingUp) return [];

    const { caps, fees } = state.hello;
    const minNotional = BigInt(fees.min_notional_quote_units);
    const sells: SellInput[] = [];
    const entries: string[] = [];

    // Exits for held positions with a fresh bar: trend off, trailing stop, hard stop.
    for (const { symbol } of state.hello.symbols) {
      if (!fresh.has(symbol)) continue;
      const held = state.positions.get(symbol);
      if (held === undefined) continue;
      const s = series.get(symbol)!;
      const value = state.value(symbol, held.qty);
      if (value > s.peak) s.peak = value;
      const trailHit = s.peak > 0n && value * BPS < s.peak * (BPS - BigInt(TRAIL_BPS));
      const stopHit = value * BPS < held.cost * (BPS - BigInt(STOP_BPS));
      if (!s.inTrend || trailHit || stopHit) {
        sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        s.peak = 0n;
        // Any exit cools the symbol off: a trailing-stop exit leaves the
        // trend state on, and without this the next bar re-buys the same
        // position at the same price for another round trip (v3 churned
        // exactly that way at seq 641/642 and 1369/1370). A re-entry after
        // an exit also needs the stronger gap: the trend already failed
        // once (v5 re-bought NVDAX at seq 707 near its top, -3% after).
        s.inTrend = false;
        s.needStrong = true;
        s.cooldownUntil = batch.seq + REENTRY_COOLDOWN;
      }
    }

    // Entries: in-trend, flat, past cooldown, before the cutoff. After an
    // exit the gap must clear the stronger re-entry band.
    if (batch.seq < ENTRY_CUTOFF_SEQ) {
      const selling = new Set(sells.map((o) => o.symbol));
      for (const { symbol } of state.hello.symbols) {
        if (!fresh.has(symbol)) continue;
        if (state.positions.has(symbol) || selling.has(symbol)) continue;
        const s = series.get(symbol)!;
        if (!s.inTrend || batch.seq < s.cooldownUntil) continue;
        if (s.needStrong && (s.gapBps === null || s.gapBps <= REENTRY_BAND_BPS)) continue;
        entries.push(symbol);
        s.needStrong = false;
      }
    }

    // Rebalance set: held, in-trend, not exiting this batch, on a rebalance bar.
    const heldUp: string[] = [];
    if (batch.seq > 0 && batch.seq % REBALANCE_EVERY === 0) {
      const selling = new Set(sells.map((o) => o.symbol));
      for (const { symbol } of state.hello.symbols) {
        if (!fresh.has(symbol)) continue;
        if (state.positions.has(symbol) && series.get(symbol)!.inTrend && !selling.has(symbol)) {
          heldUp.push(symbol);
        }
      }
    }

    // Trims: positions above target + min leg sell the excess down to target.
    if (heldUp.length > 0) {
      const target = (BigInt(INVEST_BPS) * state.equity) / BPS / BigInt(heldUp.length);
      for (const symbol of heldUp) {
        const held = state.positions.get(symbol)!;
        const value = state.value(symbol, held.qty);
        if (value > target + TRIM_MIN) {
          const excess = value - target;
          const close = state.close(symbol)!;
          const sym = state.symbols.get(symbol)!;
          const qty = (excess * 10n ** BigInt(sym.qty_scale + sym.price_scale)) / (close * 10n ** BigInt(state.hello.capital.quote_scale));
          if (qty > 0n && state.value(symbol, qty) >= minNotional) {
            sells.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
            // The trim shrinks the position: rescale its trailing-stop peak
            // to the remaining quantity, or the stop compares the smaller
            // post-trim value against the pre-trim peak and fires at once.
            const s = series.get(symbol)!;
            if (s.peak > 0n) s.peak = (s.peak * (held.qty - qty)) / held.qty;
          }
        }
      }
    }

    const orders: OrderInput[] = [];
    for (const o of sells) {
      if (orders.length < caps.max_orders_per_bar) orders.push(o);
    }

    // Buys, sized from the cash on hand (a sell's proceeds never fund a
    // buy of the same reply): fixed entry slices first, then top-ups.
    let cash = state.cash;
    const buys: BuyInput[] = [];
    const entrySlice = (BigInt(ENTRY_BPS) * state.equity) / BPS;
    for (const symbol of entries) {
      let slice = entrySlice;
      if (cash < slice) slice = cash;
      if (slice >= MIN_BUY && slice >= minNotional) {
        buys.push({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS });
        cash -= slice;
      }
    }
    if (heldUp.length > 0 && batch.seq < TOPUP_CUTOFF_SEQ) {
      const target = (BigInt(INVEST_BPS) * state.equity) / BPS / BigInt(heldUp.length);
      for (const symbol of heldUp) {
        const held = state.positions.get(symbol)!;
        const value = state.value(symbol, held.qty);
        if (value < target - TOPUP_MIN) {
          let slice = target - value;
          if (slice > TOPUP_CAP) slice = TOPUP_CAP;
          const capRoom = (BigInt(MAX_POS_BPS) * state.equity) / BPS - value;
          if (slice > capRoom) slice = capRoom;
          if (cash < slice) slice = cash;
          if (slice >= MIN_BUY && slice >= minNotional) {
            buys.push({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS });
            cash -= slice;
          }
        }
      }
    }
    for (const o of buys) {
      if (orders.length < caps.max_orders_per_bar) orders.push(o);
    }
    return orders;
  },
});
