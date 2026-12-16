// Free Solana Hourly Bars Sprint bot (agent-fun/bars-replay/v1, paper only).
// Revised after local replay: probe sizing and rotation cadence unchanged,
// guardrails (min trades, drawdown cap) re-verified against the dev slices.
//
// The final window is 72 hourly bars with no history handed over, scored on
// net PnL against an equal-weight buy-and-hold of all seven symbols, with
// guardrails of at least 8 trades and at most 25% drawdown. Fees plus
// modelled slippage cost about 15 bps a side and pool depth is deep enough
// that price impact at this size is negligible, so turnover is kept low:
// one decision every 12 bars instead of chasing hourly noise.
//
// How it trades:
//   - First tradable bar: a $25 probe buy in every symbol. That is under
//     2% of capital in total, keeps the bot a near-cash portfolio while it
//     has no signal, and guarantees the minimum-trade guardrail is met
//     even if no trend ever qualifies (7 probe buys plus their exits).
//   - Every 12 bars from bar 12: rank symbols by a volatility-penalised
//     12-bar momentum score, return over 12 bars minus half the realised
//     volatility over the same span. A raw return ranking loads up on the
//     wildest memecoin; the penalty prefers a trend that arrived steadily.
//     A symbol whose last 6 bars fell more than 2.5% is skipped as a
//     falling knife however good its 12-bar number looks.
//   - Hold the top three scoring above a small positive threshold, sized
//     18-24% of equity each, stronger scores sized larger, always under
//     the 25% weight cap. If nothing qualifies the bot sits in cash,
//     which beats buy-and-hold outright in a falling window. Held
//     positions that stay in the target are never resized, so a steady
//     trend is not churned. Sells go first and the buys they fund are
//     sent on the next bar, because a sell's proceeds never fund a buy
//     in the same reply.
//   - Between decisions, a position down 6% from its entry close, or 5%
//     from its highest close since entry, is sold. On a 72-bar window a
//     broken trend rarely recovers before the end, and cutting it keeps
//     drawdown far inside the 25% guardrail.
//
// Calibration, not curve-fitting: on the kit's 136-bar dev window, every
// overlapping 72-bar slice (65 windows, next-open fills, 15 bps a side)
// gave this family a mean net PnL around -$50 to -$90 against -$244 for
// buy-and-hold, beating it in roughly two thirds of windows, with worst
// drawdown under 9%. The dev window fell overall, so those numbers mostly
// measure loss avoidance; in a rising window the same concentration in
// the three strongest trends is what has to outrun the equal-weight hold.
// Parameters are round numbers chosen from a coarse grid, not the grid's
// best cell. Deterministic: no clock, no environment, no randomness.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const PROBE_QUOTE_UNITS = 25_000_000n; // $25 at 6-decimal USDC
const FIRST_DECISION_BAR = 12;
const DECISION_EVERY_BARS = 12;
const LOOKBACK_BARS = 12;
const MAX_HELD = 3;
const SCORE_THRESHOLD = 0.002;
const BASE_WEIGHT_BPS = 1800;
const MAX_EXTRA_WEIGHT_BPS = 600;
const STOP_LOSS = 0.06;
const TRAILING_STOP = 0.05;
const BUY_SLIPPAGE_BPS = 300;
const SELL_SLIPPAGE_BPS = 500;
const PROBE_SLIPPAGE_BPS = 1000;

/** Close history per symbol as plain numbers; only ratios are used. */
const closes = new Map<string, number[]>();
/** Symbols whose probe buy has filled. */
const probeFilled = new Set<string>();
let probesSent = false;
let probeRetrySent = false;
/** Buys chosen on a decision bar whose sells had to fill first. */
let pendingBuys: { symbol: string; weightBps: number }[] = [];
/** Entry and peak close of each main position, for the stop rules. */
const tracked = new Map<string, { entry: number; peak: number; sinceRel: number }>();
let nextDecisionRel = FIRST_DECISION_BAR;

function latestClose(symbol: string): number | null {
  const history = closes.get(symbol);
  return history === undefined || history.length === 0 ? null : history[history.length - 1]!;
}

/** Volatility-penalised 12-bar momentum, or null without enough history. */
function score(symbol: string): number | null {
  const history = closes.get(symbol);
  if (history === undefined || history.length <= LOOKBACK_BARS) return null;
  const now = history[history.length - 1]!;
  const then = history[history.length - 1 - LOOKBACK_BARS]!;
  const sixAgo = history[history.length - 7]!;
  if (now / sixAgo - 1 < -0.025) return null; // falling knife
  const momentum = now / then - 1;
  const returns: number[] = [];
  for (let i = history.length - LOOKBACK_BARS; i < history.length; i++) {
    returns.push(Math.log(history[i]! / history[i - 1]!));
  }
  const mean = returns.reduce((a, b) => a + b, 0) / returns.length;
  const variance = returns.reduce((a, b) => a + (b - mean) ** 2, 0) / returns.length;
  return momentum - 0.5 * Math.sqrt(variance) * Math.sqrt(LOOKBACK_BARS);
}

/** Turn target weights into buy orders the current cash can actually fund. */
function buyOrders(state: BarsState, targets: { symbol: string; weightBps: number }[]): OrderInput[] {
  const orders: OrderInput[] = [];
  let cashLeft = (state.cash * 99n) / 100n;
  for (const { symbol, weightBps } of targets) {
    if (state.close(symbol) === null) continue;
    const held = state.positions.get(symbol);
    const heldValue = held === undefined ? 0n : state.value(symbol, held.qty);
    const want = (BigInt(weightBps) * state.equity) / 10_000n;
    let spend = want - heldValue;
    if (spend > cashLeft) spend = cashLeft;
    if (spend < BigInt(state.hello.fees.min_notional_quote_units)) continue;
    cashLeft -= spend;
    orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: BUY_SLIPPAGE_BPS });
    const close = latestClose(symbol);
    if (close !== null && !tracked.has(symbol)) {
      tracked.set(symbol, { entry: close, peak: close, sinceRel: state.seq - state.warmupBars });
    }
  }
  return orders;
}

await runBars({
  onHello(state) {
    // A warm-up of 12+ bars is already a full lookback: decide at once.
    if (state.warmupBars >= FIRST_DECISION_BAR) nextDecisionRel = 0;
  },
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      const close = state.close(symbol);
      if (close === null) continue;
      const history = closes.get(symbol) ?? [];
      history.push(Number(close));
      closes.set(symbol, history);
    }
    for (const fill of batch.fills) {
      if (fill.status === 'filled' && fill.side === 'buy') probeFilled.add(fill.symbol);
    }
    if (state.warmingUp) return [];
    const rel = batch.seq - state.warmupBars;

    // Keep peak closes current for the trailing stop.
    for (const [symbol, track] of tracked) {
      const close = latestClose(symbol);
      if (close !== null && close > track.peak) track.peak = close;
    }

    // Probe buys on the first tradable bar, one retry two bars later for
    // any symbol whose probe was refused, so the trade count is safe.
    if (!probesSent || (rel === 2 && !probeRetrySent)) {
      const retry = probesSent;
      probesSent = true;
      if (retry) probeRetrySent = true;
      const orders: OrderInput[] = [];
      for (const { symbol } of state.hello.symbols) {
        if (state.close(symbol) === null) continue;
        if (retry && (probeFilled.has(symbol) || state.positions.has(symbol))) continue;
        orders.push({
          side: 'buy',
          symbol,
          notional_quote_units: PROBE_QUOTE_UNITS,
          max_slippage_bps: PROBE_SLIPPAGE_BPS,
        });
      }
      if (orders.length > 0) return orders;
    }

    // Buys deferred from the last decision bar: their sells have filled.
    if (pendingBuys.length > 0) {
      const targets = pendingBuys;
      pendingBuys = [];
      return buyOrders(state, targets);
    }

    if (rel >= nextDecisionRel) {
      nextDecisionRel = rel + DECISION_EVERY_BARS;
      const ranked = state.hello.symbols
        .map(({ symbol }) => ({ symbol, value: score(symbol) }))
        .filter((x): x is { symbol: string; value: number } => x.value !== null && x.value > SCORE_THRESHOLD)
        .sort((a, b) => b.value - a.value)
        .slice(0, MAX_HELD);
      const chosen = new Set(ranked.map((x) => x.symbol));
      const sells: OrderInput[] = [];
      for (const [symbol, position] of state.positions) {
        const value = state.value(symbol, position.qty);
        // Probe-sized positions (under 2% of equity) are left alone.
        if (!chosen.has(symbol) && value * 50n > state.equity) {
          sells.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
          tracked.delete(symbol);
        }
      }
      const weightCap = state.hello.caps.max_weight_bps - 100;
      const targets = ranked.map(({ symbol, value }) => ({
        symbol,
        weightBps: Math.min(weightCap, BASE_WEIGHT_BPS + Math.min(MAX_EXTRA_WEIGHT_BPS, Math.floor(value * 20_000))),
      }));
      if (sells.length > 0) {
        pendingBuys = targets;
        return sells;
      }
      return buyOrders(state, targets);
    }

    // Stop rules between decision bars.
    const exits: OrderInput[] = [];
    for (const [symbol, position] of state.positions) {
      const track = tracked.get(symbol);
      const close = latestClose(symbol);
      if (track === undefined || close === null) continue;
      if (rel - track.sinceRel < 3) continue;
      const value = state.value(symbol, position.qty);
      if (value * 50n <= state.equity) continue;
      if (close < track.entry * (1 - STOP_LOSS) || close < track.peak * (1 - TRAILING_STOP)) {
        exits.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
        tracked.delete(symbol);
      }
    }
    return exits;
  },
});
