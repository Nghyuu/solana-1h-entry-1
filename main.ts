// Solana 1H Bars Sprint — adaptive momentum tilt bot (bars-replay/v1)
//
// Strategy, in my own words:
// The scored window is only 72 hourly bars and may start with no warm-up,
// so waiting for a long lookback would forfeit most of the window to the
// buy-and-hold baseline. Instead this bot starts diversified (near equal
// weight, like buy-and-hold) on the first tradable bar, then rebalances
// every 12 hours toward whatever is actually trending:
//
//  - Score: multi-horizon log momentum (3/6/12/24/48h, whichever history
//    exists), each horizon scaled by sqrt(hours) and normalised by the
//    symbol's own hourly volatility, so a wild memecoin and a calm major
//    are compared on risk-adjusted trend, not raw percent. A fast/slow
//    EMA trend filter adds a bonus/penalty, and price below the slow EMA
//    is penalised further.
//  - Weights: softmax tilt around equal weight, capped at 24% per symbol
//    (under the 25% cap). Clearly negative-trend symbols are dropped to
//    zero (long/flat only, no shorts); mildly negative ones are halved.
//  - Exposure: total invested fraction follows market breadth (share of
//    symbols with positive score / above slow EMA): full in a broad
//    uptrend, ~60% when breadth is poor, so cash cushions a falling
//    market that buy-and-hold rides all the way down. A drawdown brake
//    cuts exposure further if equity falls 5%/10% from its peak.
//  - Turnover control: rebalance only every 12 bars (plus a follow-up bar
//    to spend cash freed by sells, since sell proceeds cannot fund buys
//    in the same reply), and only trade weight differences above a band,
//    keeping the 10bps fee drag small. Generous max_slippage_bps avoids
//    rejected fills on a jumpy hour; the modelled cost itself is small.
//
// Deterministic: no clock, no randomness, no environment reads.

import { runBars } from "./vendor/makefun-bars.ts";
import type { BarsState, Batch, OrderInput } from "./vendor/makefun-bars.ts";

const MAX_WEIGHT = 0.24;
const REBALANCE_EVERY = 12;
const BAND = 0.04; // ignore weight diffs below 4% of equity
const ADJUST = 0.4; // move only partway to target each rebalance (fee control)
const SLIPPAGE_BPS = 500;

class Series {
  closes: number[] = [];
  emaFast = 0;
  emaSlow = 0;
  push(close: number) {
    this.closes.push(close);
    if (this.closes.length > 300) this.closes.shift();
    const kf = 2 / (6 + 1);
    const ks = 2 / (24 + 1);
    if (this.closes.length === 1) {
      this.emaFast = close;
      this.emaSlow = close;
    } else {
      this.emaFast += kf * (close - this.emaFast);
      this.emaSlow += ks * (close - this.emaSlow);
    }
  }
  mom(hours: number): number | null {
    const c = this.closes;
    if (c.length <= hours) return null;
    return Math.log(c[c.length - 1] / c[c.length - 1 - hours]);
  }
  vol(): number {
    const c = this.closes;
    if (c.length < 8) return 0.01;
    const rets: number[] = [];
    for (let i = Math.max(1, c.length - 48); i < c.length; i++) {
      rets.push(Math.log(c[i] / c[i - 1]));
    }
    const m = rets.reduce((a, b) => a + b, 0) / rets.length;
    const v = rets.reduce((a, b) => a + (b - m) * (b - m), 0) / rets.length;
    return Math.min(0.08, Math.max(0.002, Math.sqrt(v)));
  }
  score(): number {
    const horizons: Array<[number, number]> = [
      [3, 0.25],
      [6, 0.3],
      [12, 0.25],
      [24, 0.15],
      [48, 0.05],
    ];
    const v = this.vol();
    let num = 0;
    let den = 0;
    for (const [h, w] of horizons) {
      const m = this.mom(h);
      if (m === null) continue;
      num += w * (m / Math.sqrt(h) / v);
      den += w;
    }
    if (den === 0) return 0;
    let s = num / den;
    const last = this.closes[this.closes.length - 1];
    if (this.closes.length >= 12) {
      if (last < this.emaSlow) s -= 0.35;
      s += this.emaFast > this.emaSlow ? 0.12 : -0.12;
    }
    return s;
  }
}

const series = new Map<string, Series>();
let peakEquity = 0;
let lastRebalanceSeq = -100;
let pendingDeploy = false;

function targetWeights(state: BarsState): Map<string, number> {
  const symbols = [...state.symbols.keys()].filter((s) => state.latest.has(s));
  const w = new Map<string, number>();
  if (symbols.length === 0) return w;

  const scored = symbols.map((sym) => {
    const ser = series.get(sym)!;
    return { sym, score: ser.score(), n: ser.closes.length, last: ser.closes[ser.closes.length - 1], emaSlow: ser.emaSlow };
  });

  // Not enough history to judge trend: diversified, like buy-and-hold.
  if (Math.max(...scored.map((x) => x.n)) < 6) {
    for (const x of scored) w.set(x.sym, Math.min(MAX_WEIGHT, 0.97 / scored.length));
    return w;
  }

  const breadth =
    scored.filter((x) => x.score > 0 && x.last >= x.emaSlow).length / scored.length;
  let exposure = 0.6 + 0.38 * breadth;
  const equity = Number(state.equity);
  if (peakEquity > 0 && equity > 0) {
    const dd = 1 - equity / peakEquity;
    if (dd > 0.1) exposure *= 0.55;
    else if (dd > 0.05) exposure *= 0.75;
  }

  let total = 0;
  const raw = scored.map((x) => {
    let r = Math.exp(0.8 * Math.max(-1.5, Math.min(1.5, x.score)));
    if (x.score < -0.55) r = 0;
    else if (x.score < -0.15) r *= 0.45;
    total += r;
    return { sym: x.sym, r };
  });
  if (total === 0) return w; // everything in a clear downtrend: hold cash
  for (const { sym, r } of raw) {
    w.set(sym, Math.min(MAX_WEIGHT, (r / total) * exposure));
  }
  return w;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // hello / batch / orders: record this bar's closes first.
    for (const bar of batch.bars) {
      const info = state.symbols.get(bar.symbol);
      if (!info) continue;
      const close = Number(bar.c) / 10 ** info.price_scale;
      if (!(close > 0)) continue;
      if (!series.has(bar.symbol)) series.set(bar.symbol, new Series());
      series.get(bar.symbol)!.push(close);
    }
    const equityNum = Number(state.equity);
    if (equityNum > peakEquity) peakEquity = equityNum;
    if (state.warmingUp) return [];

    const target = targetWeights(state);
    const equity = state.equity;
    if (equity === 0n) return [];

    // Current weights and drift vs target.
    const currentValue = new Map<string, bigint>();
    let drift = 0;
    const all = new Set([...target.keys(), ...state.positions.keys()]);
    for (const sym of all) {
      const qty = state.positions.get(sym)?.qty ?? 0n;
      const val = state.value(sym, qty);
      currentValue.set(sym, val);
      drift += Math.abs((target.get(sym) ?? 0) - Number(val) / Number(equity));
    }

    const scheduled = state.seq - lastRebalanceSeq >= REBALANCE_EVERY;
    // Off-schedule only once, the bar after a scheduled rebalance, to
    // deploy cash freed by sells (sell proceeds cannot fund same-reply
    // buys), or to exit a position whose target collapsed to zero.
    const urgent = [...all].some(
      (sym) => (target.get(sym) ?? 0) === 0 && Number(currentValue.get(sym) ?? 0n) / Number(equity) > 0.06,
    );
    if (!scheduled && !pendingDeploy && !urgent) return [];
    if (scheduled) lastRebalanceSeq = state.seq;
    const wasDeploy = pendingDeploy && !scheduled;
    pendingDeploy = false;

    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const orders: OrderInput[] = [];

    // Sells first (their proceeds fund buys on a later bar, not this one).
    for (const sym of all) {
      const cur = currentValue.get(sym) ?? 0n;
      const targetVal = (target.get(sym) ?? 0) * Number(equity);
      const want = BigInt(Math.floor(Number(cur) + ADJUST * (targetVal - Number(cur))));
      if (cur <= want) continue;
      const excess = cur - want;
      if (Number(excess) / Number(equity) < BAND && (target.get(sym) ?? 0) > 0) continue;
      const qtyHeld = state.positions.get(sym)?.qty ?? 0n;
      if (qtyHeld === 0n || cur === 0n) continue;
      const sellQty = (target.get(sym) ?? 0) === 0 ? qtyHeld : (qtyHeld * excess) / cur;
      if (sellQty > 0n) {
        orders.push({ side: "sell", symbol: sym, qty: sellQty, max_slippage_bps: SLIPPAGE_BPS });
      }
    }

    // Buys, limited to cash on hand and the per-symbol weight cap.
    let cashLeft = (state.cash * 99n) / 100n;
    const buys = [...all]
      .map((sym) => {
        const cur = currentValue.get(sym) ?? 0n;
        const targetVal = (target.get(sym) ?? 0) * Number(equity);
        const want = BigInt(Math.floor(Number(cur) + ADJUST * (targetVal - Number(cur))));
        return { sym, deficit: want - cur };
      })
      .filter((b) => b.deficit > 0n && Number(b.deficit) / Number(equity) >= BAND)
      .sort((a, b) => (b.deficit > a.deficit ? 1 : -1));
    for (const b of buys) {
      if (cashLeft < minNotional) break;
      let amount = b.deficit < cashLeft ? b.deficit : cashLeft;
      const room = state.weightRoom(b.sym);
      if (amount > room) amount = room;
      if (amount < minNotional) continue;
      orders.push({ side: "buy", symbol: b.sym, notional_quote_units: amount, max_slippage_bps: SLIPPAGE_BPS });
      cashLeft -= amount;
    }

    if (!wasDeploy && orders.some((o) => o.side === "sell")) pendingDeploy = true;
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
