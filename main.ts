// Hourly Solana Trading Bot Challenge (Dec 22)
//
// A small deterministic rotation bot for agent-fun/bars-replay/v1.
//
// The window is only three days of hourly bars, so the bot cannot wait for
// a perfect signal before it owns anything, and it cannot afford to own
// everything through a sell-off either (that is exactly what the
// buy-and-hold baseline does, and beating it is the whole game). The
// compromise used here:
//
//   1. Open with a modest equal-weight seed across the universe. That
//      banks participation and the first trades while most of the capital
//      is still cash, ready to be aimed once there is some price history.
//   2. Every few hours, rank every symbol by trend strength: log returns
//      over several lookbacks, each scaled to a per-hour footing and then
//      divided by that symbol's recent hourly volatility. A calm asset
//      drifting steadily up therefore outranks a memecoin that merely
//      jumped around, unless the memecoin really is trending harder.
//   3. Hold only the best few symbols whose score is positive, sized in
//      proportion to score under a per-name cap. When nothing scores
//      positive the target book is empty: cash is a position too, and in
//      a falling three-day window it is usually the winning one.
//   4. Let total exposure follow market breadth (how much of the universe
//      is trending up at all) and shrink it in steps as the drawdown from
//      peak equity grows, so the 25% drawdown guardrail is defended long
//      before it is threatened. A per-position stop runs on every bar,
//      not just rotation bars, so one collapsing name is cut promptly.
//
// Mechanics that shape the order code: an order decided on bar k fills at
// bar k+1's open, and the proceeds of a sell cannot fund a buy sent in the
// same reply. A rotation that needs both sides therefore sends its sells
// first and queues the target book; the buys go out on the next batch,
// when the cash is actually there. A no-trade band stops the bot paying
// fees to chase rounding-sized gaps between target and current weights.
//
// There is no clock, no randomness and no network access anywhere below:
// the same bars always produce the same orders, byte for byte.

import { BPS, runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

// --------------------------------------------------------------- tunables
/** Fraction of equity seeded into each symbol on the first tradable bar. */
const SEED_BPS_EACH = 450n; // 4.5% x 7 symbols = 31.5% initial exposure
/** Hourly bars between full re-ranking / rotation decisions. */
const ROTATE_EVERY = 8;
/** How many names the book may hold after a rotation. */
const MAX_HOLDINGS = 3;
/** Per-name weight cap, kept just inside the 25% contest cap. */
const NAME_CAP = 0.235;
/** Ceiling on total exposure even when the whole universe trends up. */
const EXPOSURE_CEILING = 0.92;
/** Target-vs-current gaps smaller than this share of equity are ignored. */
const DEADBAND = 0.02;
/** Slippage tolerance sent with every order, in basis points. */
const SLIPPAGE_BPS = 1_500;
/** Exit a position that sits this far below its average cost. */
const STOP_LOSS = 0.085;

/**
 * Trend lookbacks in bars with their weights. Short horizons react to a
 * fresh move inside a 72-bar window; the day-long one keeps the bot from
 * chasing a single noisy hour. Weights favour the slower readings.
 */
const LOOKBACKS: ReadonlyArray<{ bars: number; weight: number }> = [
  { bars: 2, weight: 1 },
  { bars: 5, weight: 1.5 },
  { bars: 11, weight: 2 },
  { bars: 23, weight: 2.5 },
];

// ------------------------------------------------------------------ state
type LogPrice = number | null;

class RotationBot {
  /** Log-close history per symbol; null marks a bar that never arrived. */
  private readonly series = new Map<string, LogPrice[]>();
  /** Seq of the first non-warm-up batch, the bot's own bar zero. */
  private originSeq: number | null = null;
  /** How many times the opening seed has been attempted. */
  private seedTries = 0;
  /**
   * Target weights waiting on sell proceeds. Set when a rotation sends
   * sells; consumed on the very next batch to place the matching buys.
   */
  private queuedTargets: Map<string, number> | null = null;
  /** Highest equity seen so far, for the drawdown calculation. */
  private peakEquity = 0;

  // -------------------------------------------------------------- history
  private noteBar(state: BarsState): void {
    for (const info of state.hello.symbols) {
      const rows = this.series.get(info.symbol) ?? [];
      const close = state.close(info.symbol);
      // Convert the scaled integer close to a plain log price. Working in
      // logs makes every return below a simple subtraction, and removing
      // price_scale first keeps symbols with different scales comparable.
      rows.push(
        close === null ? null : Math.log(Number(close)) - info.price_scale * Math.LN10,
      );
      this.series.set(info.symbol, rows);
    }
  }

  /** Root-mean-square of the most recent one-bar log returns. */
  private recentVolatility(rows: LogPrice[]): number {
    const window = 14;
    let sumSquares = 0;
    let counted = 0;
    for (let i = Math.max(1, rows.length - window); i < rows.length; i++) {
      const before = rows[i - 1];
      const after = rows[i];
      if (before == null || after == null) continue;
      sumSquares += (after - before) * (after - before);
      counted++;
    }
    // No usable returns yet: assume a middling hourly volatility rather
    // than zero, which would explode the score of a brand-new series.
    return counted === 0 ? 0.012 : Math.sqrt(sumSquares / counted);
  }

  /**
   * Volatility-normalised trend score for one symbol, or null when there
   * is not enough history to judge it at all.
   */
  private trendScore(symbol: string): number | null {
    const rows = this.series.get(symbol);
    if (!rows || rows.length === 0) return null;
    const latest = rows[rows.length - 1];
    if (latest == null) return null;

    let weightedReturn = 0;
    let weightSum = 0;
    for (const { bars, weight } of LOOKBACKS) {
      const earlier = rows[rows.length - 1 - bars];
      if (earlier == null) continue;
      // Dividing by sqrt(bars) puts a 2-bar move and a 23-bar move on the
      // same per-hour footing, the way volatility itself scales.
      weightedReturn += (weight * (latest - earlier)) / Math.sqrt(bars);
      weightSum += weight;
    }
    if (weightSum === 0) return null;

    // The 0.0035 floor matters: without it, a nearly frozen symbol could
    // post an enormous score for a trivial absolute move and steal weight
    // from a genuine trend.
    return weightedReturn / weightSum / (0.0035 + this.recentVolatility(rows));
  }

  // ----------------------------------------------------------------- risk
  /** Current drawdown from peak equity, as a fraction (0 = at the peak). */
  private drawdown(state: BarsState): number {
    const equity = Number(state.equity);
    if (equity > this.peakEquity) this.peakEquity = equity;
    return this.peakEquity > 0 ? 1 - equity / this.peakEquity : 0;
  }

  /**
   * Exposure multiplier that steps down as drawdown deepens. The steps
   * start far inside the 25% guardrail: by the time the book is 15% off
   * its peak it is already trading at quarter size, and past 20% the
   * target book is cash until equity recovers.
   */
  private riskMultiplier(state: BarsState): number {
    const dd = this.drawdown(state);
    if (dd > 0.2) return 0;
    if (dd > 0.15) return 0.25;
    if (dd > 0.1) return 0.55;
    if (dd > 0.05) return 0.8;
    return 1;
  }

  // -------------------------------------------------------------- targets
  /**
   * Desired weight per symbol (fraction of equity). An empty map means
   * "hold cash", which is the answer whenever no symbol is trending up.
   */
  private desiredWeights(state: BarsState): Map<string, number> {
    const ranked = state.hello.symbols
      .map((info) => ({ symbol: info.symbol, score: this.trendScore(info.symbol) }))
      .filter((row): row is { symbol: string; score: number } => row.score !== null)
      // Array.prototype.sort is stable, so equal scores keep universe
      // order and replays stay identical.
      .sort((a, b) => b.score - a.score);

    const weights = new Map<string, number>();
    const leaders = ranked.filter((row) => row.score > 0).slice(0, MAX_HOLDINGS);
    if (ranked.length === 0 || leaders.length === 0) return weights;

    // Breadth: the share of the judged universe trending up. A lone green
    // token earns a small book; a broad rally earns close to the ceiling.
    const breadth = ranked.filter((row) => row.score > 0).length / ranked.length;
    const exposure =
      EXPOSURE_CEILING * (0.3 + 0.7 * breadth) * this.riskMultiplier(state);
    if (exposure <= 0) return weights;

    // Allocate the exposure in proportion to score, but water-fill around
    // the per-name cap: when a dominant leader is clipped by NAME_CAP, the
    // clipped remainder is redistributed to the leaders still under the
    // cap (again in proportion to score) instead of silently shrinking
    // the whole book below the exposure breadth and risk just approved.
    // Each pass either spends the remainder or pins at least one more
    // name at the cap, so with at most MAX_HOLDINGS names this ends in a
    // couple of iterations and stays fully deterministic.
    let unspent = exposure;
    let open = leaders.slice();
    while (open.length > 0 && unspent > 1e-12) {
      const scoreTotal = open.reduce((sum, row) => sum + row.score, 0);
      const pinned = open.filter(
        (row) => (unspent * row.score) / scoreTotal >= NAME_CAP,
      );
      if (pinned.length === 0) {
        for (const row of open) {
          weights.set(row.symbol, (unspent * row.score) / scoreTotal);
        }
        break;
      }
      for (const row of pinned) {
        weights.set(row.symbol, NAME_CAP);
        unspent -= NAME_CAP;
      }
      open = open.filter((row) => !pinned.includes(row));
    }
    return weights;
  }

  // --------------------------------------------------------------- orders
  /** Current market value of the position in `symbol`, in quote units. */
  private positionValue(state: BarsState, symbol: string): number {
    const position = state.positions.get(symbol);
    return position ? Number(state.value(symbol, position.qty)) : 0;
  }

  /**
   * Orders that move the book toward `want`. When the move needs both
   * sells and buys, only the sells are returned now and the targets are
   * queued: sell proceeds are not cash until the next batch, so buys sent
   * alongside would be sized against money the account does not yet have.
   */
  private ordersToward(state: BarsState, want: Map<string, number>): OrderInput[] {
    const equity = Number(state.equity);
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const sells: OrderInput[] = [];
    const buys: OrderInput[] = [];

    for (const info of state.hello.symbols) {
      const symbol = info.symbol;
      const held = this.positionValue(state, symbol);
      const gap = (want.get(symbol) ?? 0) * equity - held;
      if (Math.abs(gap) < DEADBAND * equity) continue;

      if (gap < 0) {
        const position = state.positions.get(symbol);
        if (!position || held <= 0) continue;
        // Sell the needed fraction of the position; a (near-)full exit
        // sends the exact quantity so no dust position is left behind.
        const fraction = Math.min(1, -gap / held);
        const qty =
          fraction >= 0.999
            ? position.qty
            : (position.qty * BigInt(Math.floor(fraction * 1_000_000))) / 1_000_000n;
        if (qty > 0n) {
          sells.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIPPAGE_BPS });
        }
      } else {
        const notional = BigInt(Math.floor(gap));
        if (notional >= minNotional) {
          buys.push({
            side: 'buy',
            symbol,
            notional_quote_units: notional,
            max_slippage_bps: SLIPPAGE_BPS,
          });
        }
      }
    }

    if (sells.length > 0 && buys.length > 0) {
      this.queuedTargets = want;
      return sells;
    }
    if (buys.length === 0) return sells;

    // Buys must fit inside the cash actually on hand (fees come out of
    // the notional, but a small safety margin costs nothing). If they do
    // not fit, shrink every buy by the same factor instead of dropping
    // whichever happened to be processed last.
    const buyTotal = buys.reduce(
      (sum, order) => sum + (order.side === 'buy' ? Number(order.notional_quote_units) : 0),
      0,
    );
    const cash = Number(state.cash);
    if (buyTotal > cash && buyTotal > 0) {
      const shrink = (cash * 0.999) / buyTotal;
      for (const order of buys) {
        if (order.side === 'buy') {
          order.notional_quote_units = BigInt(
            Math.floor(Number(order.notional_quote_units) * shrink),
          );
        }
      }
    }
    return buys.filter(
      (order) => order.side !== 'buy' || order.notional_quote_units >= minNotional,
    );
  }

  /** Equal-weight opening seed across every symbol that has a bar. */
  private seedOrders(state: BarsState): OrderInput[] {
    const each = (SEED_BPS_EACH * state.equity) / BPS;
    if (each < BigInt(state.hello.fees.min_notional_quote_units)) return [];
    return state.hello.symbols
      .filter((info) => state.close(info.symbol) !== null)
      .map((info) => ({
        side: 'buy' as const,
        symbol: info.symbol,
        notional_quote_units: each,
        max_slippage_bps: SLIPPAGE_BPS,
      }));
  }

  /**
   * Whole-position exits for anything trading far enough below its
   * average cost. Runs on every bar between rotations; the freed cash
   * simply waits for the next rotation instead of being re-aimed in a
   * hurry.
   */
  private stopOrders(state: BarsState): OrderInput[] {
    const exits: OrderInput[] = [];
    for (const [symbol, position] of state.positions) {
      if (position.cost <= 0n) continue;
      const valueNow = this.positionValue(state, symbol);
      if (valueNow < Number(position.cost) * (1 - STOP_LOSS)) {
        exits.push({
          side: 'sell',
          symbol,
          qty: position.qty,
          max_slippage_bps: SLIPPAGE_BPS,
        });
      }
    }
    return exits;
  }

  // ----------------------------------------------------------------- loop
  onBatch(state: BarsState, seq: number): OrderInput[] {
    this.noteBar(state);
    if (state.warmingUp) return [];
    if (this.originSeq === null) this.originSeq = seq;
    const elapsed = seq - this.originSeq;

    // A queued rotation completes first: its sells settled at this bar's
    // open, so the cash for these buys now exists.
    if (this.queuedTargets !== null) {
      const want = this.queuedTargets;
      this.queuedTargets = null;
      return this.ordersToward(state, want);
    }

    // Seed on the first tradable bar. If nothing filled (for example the
    // first bars were missing), retry on the next couple of bars, but do
    // not keep seeding once real trading is under way.
    if (elapsed === 0 || (state.positions.size === 0 && this.seedTries < 3 && elapsed <= 2)) {
      this.seedTries++;
      return this.seedOrders(state);
    }

    // Between rotations the only thing allowed to act is the stop-loss.
    // Still refresh the peak-equity tracker so drawdown is never stale
    // when the next rotation sizes the book.
    if (elapsed % ROTATE_EVERY !== 0) {
      this.drawdown(state);
      return this.stopOrders(state);
    }
    return this.ordersToward(state, this.desiredWeights(state));
  }
}

const bot = new RotationBot();
await runBars({ onBatch: (state, batch) => bot.onBatch(state, batch.seq) });
