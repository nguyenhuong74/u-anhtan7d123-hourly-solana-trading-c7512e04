// Hourly Solana Trading Bot Challenge (Dec 22) — original deterministic strategy.
//
// Idea, in one line: participate early with a small diversified seed, then every
// 12 hourly bars rotate into the strongest risk-adjusted trends and sit in cash
// when nothing is trending up, instead of holding every token through a drawdown.
//
// How each decision is made (hello -> batch -> orders, agent-fun/bars-replay/v1):
//   * History: every bar's close is stored as a log price per symbol, so returns
//     are simple differences and the per-symbol price scales cancel out.
//   * Seed: on the first tradable batch (after any warm-up bars) buy 5% of equity
//     in each symbol (35% total exposure). With no history yet this is the honest
//     prior: some participation if the window rips, most capital still in cash,
//     and it banks the first trades toward the 8-trade minimum.
//   * Score (every 12 bars): weighted multi-horizon momentum — log returns over
//     3/6/12/24 bars, each normalised by sqrt(horizon) so horizons are comparable,
//     longer horizons weighted more — divided by (0.004 + trailing 12-bar hourly
//     volatility). A wild memecoin therefore has to trend much harder than SOL or
//     WETH to earn the same weight: volatility-scaled conviction.
//   * Selection: only the top 3 symbols with a positive score are held. If none
//     is positive the target is 100% cash — the main edge over buy-and-hold in a
//     falling 3-day window is simply not being long.
//   * Exposure: total target exposure scales with market breadth (the fraction
//     of symbols scoring positive): 90% x (0.35 + 0.65 x breadth). One lonely
//     green token gets a small book; a broad rally gets a near-full book.
//     Weights inside the book are proportional to score, capped at 24% each
//     (under the 25% max-weight cap).
//   * Risk: exposure halves past 8% drawdown from peak equity and quarters past
//     15% (the guardrail is 25%), and any position 9% under its average cost is
//     sold whole at the next open, even between rotations.
//   * Execution: orders fill at the next bar's open and a sell's proceeds cannot
//     fund a buy in the same reply, so a rotation sends sells first and the buys
//     on the following batch. A 2.5%-of-equity no-trade band stops fee churn
//     (10 bps fee + 5 bps slippage per trade) from nibbling the book hourly.
//
// Deterministic: no clock, no randomness, no network, no environment reads —
// the same bars always produce the same orders, byte for byte.

import { BPS, runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const SEED_WEIGHT_BPS = 500; // 5% of equity per symbol on the first tradable bar
const REBALANCE_EVERY = 12; // bars between rotations: hourly checks whipsaw, 12h trends persist
const TOP_N = 3;
const MAX_WEIGHT = 0.24; // stay under the 2500 bps cap with headroom for price drift
const MAX_EXPOSURE = 0.9;
const NO_TRADE_BAND = 0.025; // ignore target-vs-current gaps under 2.5% of equity
const MAX_SLIPPAGE_BPS = 2_000; // fills are modelled at 5 bps + impact; this only bounds a gap
const STOP_LOSS = 0.09; // exit a position down 9% from its average cost, even mid-cycle
const HORIZONS: readonly (readonly [number, number])[] = [
  [3, 1],
  [6, 1.5],
  [12, 2],
  [24, 2],
];

/** Log close prices per symbol, one entry per batch (null before its first bar). */
const logHistory = new Map<string, (number | null)[]>();
/** Seq of the first batch we may trade on; -1 until seen. */
let firstTradableSeq = -1;
/** Target weights to buy on the next batch, after this batch's sells fill. */
let pendingBuys: Map<string, number> | null = null;
/** Seed attempts sent, so a rejected seed can be retried a couple of times. */
let seedAttempts = 0;
/** Highest equity seen on a tradable batch: the drawdown guard's reference. */
let peakEquity = 0;

/**
 * Drawdown guard: the guardrail is 25% max drawdown, so exposure is cut long
 * before it binds — halved past 8% drawdown, quartered past 15%. A bot that is
 * already losing does not get to keep betting full size on the same trends.
 */
function drawdownScale(state: BarsState): number {
  const equity = Number(state.equity);
  if (equity > peakEquity) peakEquity = equity;
  if (peakEquity <= 0) return 1;
  const drawdown = 1 - equity / peakEquity;
  if (drawdown > 0.15) return 0.25;
  if (drawdown > 0.08) return 0.5;
  return 1;
}

/** Risk-adjusted momentum score for one symbol at the latest bar; null without history. */
function score(symbol: string): number | null {
  const closes = logHistory.get(symbol);
  if (!closes || closes.length === 0) return null;
  const now = closes[closes.length - 1];
  if (now === null || now === undefined) return null;
  let weighted = 0;
  let weightSum = 0;
  for (const [horizon, weight] of HORIZONS) {
    const then = closes[closes.length - 1 - horizon];
    if (then === null || then === undefined) continue;
    weighted += (weight * (now - then)) / Math.sqrt(horizon);
    weightSum += weight;
  }
  if (weightSum === 0) return null;
  // Trailing hourly volatility over up to 12 one-bar log returns.
  let squares = 0;
  let count = 0;
  for (let i = Math.max(1, closes.length - 12); i < closes.length; i++) {
    const a = closes[i];
    const b = closes[i - 1];
    if (a === null || a === undefined || b === null || b === undefined) continue;
    squares += (a - b) * (a - b);
    count++;
  }
  const vol = count > 0 ? Math.sqrt(squares / count) : 0.01;
  return weighted / weightSum / (0.004 + vol);
}

/** Current value of a held position at the latest close, in quote units. */
function positionValue(state: BarsState, symbol: string): bigint {
  const pos = state.positions.get(symbol);
  return pos ? state.value(symbol, pos.qty) : 0n;
}

/**
 * Orders moving the book toward `target` weights (fractions of equity).
 * Sells go out now; buys that need the proceeds wait one batch via pendingBuys.
 */
function moveToward(state: BarsState, target: Map<string, number>): OrderInput[] {
  const equity = Number(state.equity);
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const sells: OrderInput[] = [];
  const buys: OrderInput[] = [];
  for (const { symbol } of state.hello.symbols) {
    const want = (target.get(symbol) ?? 0) * equity;
    const have = Number(positionValue(state, symbol));
    const gap = want - have;
    if (Math.abs(gap) < NO_TRADE_BAND * equity) continue;
    if (gap < 0) {
      const pos = state.positions.get(symbol);
      if (!pos || have <= 0) continue;
      // Sell the fraction of the position that closes the gap (all of it at target 0).
      const fraction = Math.min(1, -gap / have);
      const qty = fraction >= 0.999 ? pos.qty : (pos.qty * BigInt(Math.floor(fraction * 1_000_000))) / 1_000_000n;
      if (qty > 0n) sells.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
    } else {
      const notional = BigInt(Math.floor(gap));
      if (notional >= minNotional) {
        buys.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }
  }
  if (sells.length > 0 && buys.length > 0) {
    pendingBuys = target;
    return sells;
  }
  // Buys only: never spend cash we do not have (scale down proportionally if short).
  if (buys.length > 0) {
    const total = buys.reduce((sum, o) => sum + (o.side === 'buy' ? Number(o.notional_quote_units) : 0), 0);
    const cash = Number(state.cash);
    if (total > cash && total > 0) {
      const scale = (cash * 0.999) / total;
      for (const o of buys) {
        if (o.side === 'buy') o.notional_quote_units = BigInt(Math.floor(Number(o.notional_quote_units) * scale));
      }
    }
    return buys.filter((o) => o.side !== 'buy' || BigInt(o.notional_quote_units as bigint) >= minNotional);
  }
  return sells;
}

/** Target weights from the current scores: top positive trends, breadth-scaled exposure. */
function targetWeights(state: BarsState): Map<string, number> {
  const scored: { symbol: string; score: number }[] = [];
  for (const { symbol } of state.hello.symbols) {
    const s = score(symbol);
    if (s !== null) scored.push({ symbol, score: s });
  }
  const target = new Map<string, number>();
  if (scored.length === 0) return target;
  // Stable sort: score ties keep universe order, so replays stay identical.
  scored.sort((a, b) => b.score - a.score);
  const breadth = scored.filter((x) => x.score > 0).length / scored.length;
  const chosen = scored.filter((x) => x.score > 0).slice(0, TOP_N);
  if (chosen.length === 0) return target; // nothing trending up: hold cash
  const exposure = MAX_EXPOSURE * (0.35 + 0.65 * breadth) * drawdownScale(state);
  const scoreSum = chosen.reduce((sum, x) => sum + x.score, 0);
  for (const x of chosen) {
    target.set(x.symbol, Math.min(MAX_WEIGHT, (exposure * x.score) / scoreSum));
  }
  return target;
}

await runBars({
  onBatch(state, batch) {
    for (const { symbol, price_scale } of state.hello.symbols) {
      const closes = logHistory.get(symbol) ?? [];
      const close = state.close(symbol);
      closes.push(close === null ? null : Math.log(Number(close)) - price_scale * Math.LN10);
      logHistory.set(symbol, closes);
    }
    if (state.warmingUp) return [];
    if (firstTradableSeq < 0) firstTradableSeq = batch.seq;

    // Buys deferred from last batch's rotation: the sell proceeds are cash now.
    if (pendingBuys !== null) {
      const target = pendingBuys;
      pendingBuys = null;
      return moveToward(state, target);
    }

    const barsIn = batch.seq - firstTradableSeq;
    if (barsIn === 0 || (state.positions.size === 0 && seedAttempts < 3 && barsIn <= 2)) {
      // Seed: small equal slice of every symbol, most capital stays in cash.
      seedAttempts++;
      const each = (BigInt(SEED_WEIGHT_BPS) * state.equity) / BPS;
      const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
      if (each < minNotional) return [];
      return state.hello.symbols
        .filter(({ symbol }) => state.close(symbol) !== null)
        .map(({ symbol }) => ({
          side: 'buy' as const,
          symbol,
          notional_quote_units: each,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        }));
    }

    if (barsIn % REBALANCE_EVERY !== 0) {
      // Between rotations only the severe stop acts: a position 9% under its
      // average cost (fees included in cost) is sold whole at the next open,
      // so one collapsing token cannot ride a full 12 bars to the rebalance.
      // The freed cash waits for the next scheduled rotation — no chasing.
      drawdownScale(state); // keep the peak current even on quiet bars
      const stops: OrderInput[] = [];
      for (const [symbol, pos] of state.positions) {
        const value = positionValue(state, symbol);
        if (pos.cost > 0n && Number(value) < Number(pos.cost) * (1 - STOP_LOSS)) {
          stops.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      }
      return stops;
    }
    return moveToward(state, targetWeights(state));
  },
});
