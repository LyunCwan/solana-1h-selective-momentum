// Selective momentum for Solana 1H bars, long only, mostly cash.
// Dev-window lesson: every house baseline lost money and holding cash (net_pnl 0)
// beat them all, so this bot only risks capital on a clear, still-rising trend:
//   - rank symbols by trailing 12-bar return, keep at most the top 2;
//   - a symbol qualifies only if its 12-bar return is above +3% AND its last
//     3 bars are also up (trend intact, not a fading spike);
//   - rebalance every 6 bars; sell anything that drops out of the target;
//   - each buy is at most 2.5% of equity, slippage capped
//     at 100 bps so a thin book refuses the order instead of filling badly.
// Sells settle at the next open, so buys after a sell go out on the next batch.
import { BPS, runBars, type BarsState, type BuyInput, type OrderInput } from './vendor/makefun-bars.ts';

const LOOKBACK = 12;
const CONFIRM = 3;
const REBALANCE_EVERY = 6;
const TOP_N = 2;
const MIN_RETURN_NUM = 103n; // +3% over LOOKBACK bars
const MIN_RETURN_DEN = 100n;
const MAX_WEIGHT_BPS = 250; // 2.5% of equity per position (dev-tested: -0.17% vs -0.20% best baseline, 8 trades)
const MAX_SLIPPAGE_BPS = 100;

const history = new Map<string, (bigint | null)[]>();
let nextRebalance = LOOKBACK;
let entering: string[] | null = null;

function target(state: BarsState, seq: number): string[] {
  const ranked: { symbol: string; now: bigint; then: bigint }[] = [];
  for (const { symbol } of state.hello.symbols) {
    const closes = history.get(symbol)!;
    const now = closes[seq];
    const then = closes[seq - LOOKBACK];
    const recent = closes[seq - CONFIRM];
    if (now == null || then == null || recent == null) continue;
    if (now * MIN_RETURN_DEN <= then * MIN_RETURN_NUM) continue; // need > +3%
    if (now <= recent) continue; // last 3 bars must still be rising
    ranked.push({ symbol, now, then });
  }
  ranked.sort((a, b) => {
    const l = a.now * b.then;
    const r = b.now * a.then;
    return l > r ? -1 : l < r ? 1 : 0;
  });
  const slots = Math.min(TOP_N, state.hello.caps.max_open_positions, state.hello.caps.max_orders_per_bar);
  return ranked.slice(0, slots).map((x) => x.symbol);
}

function buys(state: BarsState, symbols: readonly string[]): BuyInput[] {
  const { caps, fees } = state.hello;
  const room = Math.min(TOP_N, caps.max_open_positions) - state.positions.size;
  const coming = symbols.filter((s) => !state.positions.has(s) && state.close(s) !== null).slice(0, room > 0 ? room : 0);
  if (coming.length === 0) return [];
  const byWeight = (BigInt(Math.min(MAX_WEIGHT_BPS, caps.max_weight_bps)) * state.equity) / BPS;
  const slice = byWeight < state.cash ? byWeight : state.cash;
  if (slice === 0n || slice < BigInt(fees.min_notional_quote_units)) return [];
  return coming.map((symbol) => ({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS }));
}

await runBars({
  onHello(state) {
    nextRebalance = Math.max(LOOKBACK, state.warmupBars);
  },
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      const closes = history.get(symbol) ?? [];
      closes.push(state.close(symbol));
      history.set(symbol, closes);
    }
    if (entering !== null) {
      const orders = buys(state, entering);
      entering = null;
      return orders;
    }
    if (batch.seq < nextRebalance) return [];
    nextRebalance = batch.seq + REBALANCE_EVERY;
    const want = target(state, batch.seq);
    const sells: OrderInput[] = [...state.positions]
      .filter(([symbol]) => !want.includes(symbol))
      .map(([symbol, p]) => ({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: MAX_SLIPPAGE_BPS }));
    if (sells.length === 0) return buys(state, want);
    entering = want;
    return sells;
  },
});
