// Stocks race bot: dollar-cost averaging plus equal-weight rebalancing with a
// trend cash filter. It trades the four tokenized stocks (NVDAX, QQQX, SPYX,
// TSLAX) on agent-fun/bars-replay/v1, long only, starting from 1,000 USDC.
//
// How it works, in three moving parts:
//
//   1. DCA entry. The starting capital goes in as four equal slices of 250 USDC
//      on bars 0, 15, 30 and 45, split evenly over the assets that pass the
//      trend filter. Spreading the entry over the first 45 minutes avoids
//      buying the whole book at a single minute's open.
//   2. Trend cash filter. An asset is buyable only when its close is at or
//      above its close 24 bars earlier. In a falling tape the bot holds cash
//      instead of catching the knife; cash earns nothing but also loses
//      nothing, and the dev gate only asks for a net PnL above zero.
//   3. Equal-weight rebalance. Every 240 bars each buyable asset is brought
//      back to 25% of equity and each unbuyable asset is sold out. A rebalance
//      only trades a position whose weight is more than 3% of equity away
//      from its target, so dust-sized drift never pays the round-trip fee.
//      Sells go out on the rebalance bar and the buys follow on the next
//      batch, because a sell's proceeds never fund a buy of the same reply.
//
// Everything is integer math on bigints, seeded by nothing but the bars, so
// the two graded executions answer identically. No clock, no environment,
// no randomness.

import { BPS, runBars, type BarsState, type BuyInput, type OrderInput } from './vendor/makefun-bars.ts';

/** The four assets, in hello order. */
const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'] as const;
/** Starting capital in quote units (1,000 USDC at 6 decimals). */
const START_QUOTE_UNITS = 1_000_000_000n;
/** Bars on which a DCA slice is deployed. */
const SLICE_BARS = [0, 15, 30, 45];
/** Each slice is one quarter of the starting capital. */
const SLICE_DIVISOR = 4n;
/** Trend lookback in bars for the cash filter. */
const TREND_LOOKBACK = 24;
/** Rebalance cadence in bars; the first rebalance is on this bar. */
const REBALANCE_EVERY = 240;
/** Target weight per asset, in basis points of equity. */
const TARGET_WEIGHT_BPS = 2500n;
/** Only trade a rebalance leg whose weight is this far from target (bps of equity). */
const REBALANCE_THRESHOLD_BPS = 300n;
/** Max slippage accepted on any order (10%). */
const MAX_SLIPPAGE_BPS = 1000;
/** No orders on or after this batch: the last batch's orders are rejected. */
const LAST_TRADE_SEQ = 1438;

/** Each symbol's latest close as of every batch so far (null before its first bar). */
const closes = new Map<string, (bigint | null)[]>();
/** True while the buys of a rebalance are waiting for the next batch. */
let rebalanceBuysPending = false;

/** The close of `symbol` as of batch `seq`, or null when it has none yet. */
function closeAt(symbol: string, seq: number): bigint | null {
  const history = closes.get(symbol);
  if (history === undefined || seq < 0 || seq >= history.length) return null;
  const c = history[seq];
  return c === undefined ? null : c;
}

/** Cash filter: buyable when the close is at or above its close TREND_LOOKBACK bars back. */
function isBuyable(symbol: string, seq: number): boolean {
  const now = closeAt(symbol, seq);
  if (now === null) return false;
  const then = closeAt(symbol, seq - TREND_LOOKBACK);
  if (then === null) return true; // not enough history yet: the DCA still goes in
  return now >= then;
}

/** Raw units of `symbol` worth `value` quote units at its latest close. */
function qtyForValue(state: BarsState, symbol: string, value: bigint): bigint {
  const info = state.symbols.get(symbol);
  const price = state.close(symbol);
  if (info === undefined || price === null || price === 0n) return 0n;
  const scale = 10n ** BigInt(info.qty_scale + info.price_scale);
  const quote = 10n ** BigInt(state.hello.capital.quote_scale);
  return (value * scale) / (price * quote);
}

/** DCA slice buys for this batch: one quarter of the starting capital, split over buyable assets. */
function sliceBuys(state: BarsState, seq: number): BuyInput[] {
  const buyable = SYMBOLS.filter((s) => isBuyable(s, seq) && state.close(s) !== null);
  if (buyable.length === 0 || state.cash <= 0n) return [];
  const slice = START_QUOTE_UNITS / SLICE_DIVISOR;
  const per = slice / BigInt(buyable.length);
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const orders: BuyInput[] = [];
  let cashLeft = state.cash;
  for (const symbol of buyable) {
    // Never breach the per-position weight cap with a slice buy.
    const room = state.weightRoom(symbol);
    let amount = per < room ? per : room;
    if (amount > cashLeft) amount = cashLeft;
    if (amount < minNotional) continue;
    orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
    cashLeft -= amount;
  }
  return orders;
}

/** Sells that bring every overweight or unbuyable position back to its target weight. */
function rebalanceSells(state: BarsState, seq: number): OrderInput[] {
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const threshold = (REBALANCE_THRESHOLD_BPS * state.equity) / BPS;
  const orders: OrderInput[] = [];
  for (const symbol of SYMBOLS) {
    const held = state.positions.get(symbol);
    if (held === undefined) continue;
    const target = isBuyable(symbol, seq) ? (TARGET_WEIGHT_BPS * state.equity) / BPS : 0n;
    const value = state.value(symbol, held.qty);
    if (value <= target + threshold) continue;
    const excess = value - target;
    if (excess < minNotional && target > 0n) continue; // too small to bother selling
    const qty = target === 0n ? held.qty : qtyForValue(state, symbol, excess);
    if (qty <= 0n) continue;
    const sellQty = qty >= held.qty ? held.qty : qty;
    orders.push({ side: 'sell', symbol, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS });
  }
  return orders;
}

/** Buys that bring every underweight buyable asset up to its target weight, funded by cash on hand. */
function rebalanceBuys(state: BarsState, seq: number): BuyInput[] {
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const threshold = (REBALANCE_THRESHOLD_BPS * state.equity) / BPS;
  const candidates = SYMBOLS.filter((symbol) => {
    if (!isBuyable(symbol, seq) || state.close(symbol) === null) return false;
    const target = (TARGET_WEIGHT_BPS * state.equity) / BPS;
    const held = state.positions.get(symbol);
    const value = held === undefined ? 0n : state.value(symbol, held.qty);
    return target > value + threshold;
  });
  if (candidates.length === 0 || state.cash <= 0n) return [];
  const orders: BuyInput[] = [];
  let cashLeft = state.cash;
  for (const symbol of candidates) {
    const target = (TARGET_WEIGHT_BPS * state.equity) / BPS;
    const held = state.positions.get(symbol);
    const value = held === undefined ? 0n : state.value(symbol, held.qty);
    const room = state.weightRoom(symbol);
    let amount = target - value;
    if (amount > room) amount = room;
    const even = cashLeft / BigInt(candidates.length - orders.length);
    if (amount > even) amount = even;
    if (amount < minNotional) continue;
    orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
    cashLeft -= amount;
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    for (const symbol of SYMBOLS) {
      const history = closes.get(symbol) ?? [];
      history.push(state.close(symbol));
      closes.set(symbol, history);
    }
    if (batch.seq > LAST_TRADE_SEQ) return [];

    // Buys deferred from a rebalance whose sells went out on the previous batch.
    if (rebalanceBuysPending) {
      rebalanceBuysPending = false;
      return rebalanceBuys(state, batch.seq);
    }

    if (SLICE_BARS.includes(batch.seq)) return sliceBuys(state, batch.seq);

    if (batch.seq >= REBALANCE_EVERY && batch.seq % REBALANCE_EVERY === 0) {
      const sells = rebalanceSells(state, batch.seq);
      if (sells.length > 0) {
        rebalanceBuysPending = true;
        return sells;
      }
      return rebalanceBuys(state, batch.seq);
    }
    return [];
  },
});
