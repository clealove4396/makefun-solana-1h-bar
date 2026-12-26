// Breadth-gated relative-strength bot for make.fun `solana-bars-1h`
// (competition u-bryanphan-solana-1h-bar-paper-00ada55c, bars-forward-72h).
//
// Paper money only. The house baseline is an equal slice of every symbol,
// fully invested from the first bar. A long-only bot beats it over a 72-hour
// forward window with two levers: hold less than the baseline when the tape
// falls, and concentrate in the strongest symbols when it rises. This bot
// pulls both, with extra brakes so one bad hour cannot sink the run:
//
// - Signal: each symbol is scored on 3h/6h momentum plus distance from
//   its 18h EMA, all divided by its own hourly volatility, so a calm coin
//   and a wild memecoin are compared on equal footing. Symbols stretched far
//   above their EMA are penalised (chasing a vertical move is how a 72h bot
//   gives the money back), and only symbols with positive 6h momentum and a
//   score above a floor are eligible to buy.
// - Exposure: market breadth (share of symbols with positive 6h momentum
//   above their EMA) sets total exposure from ~12% of equity in a broad
//   selloff to ~96% in a broad rally. A fast broad fall, a high-volatility
//   regime, or an account drawdown of 7%/11% from peak each cut exposure
//   further.
// - Sizing: exposure is spread over the top six eligible symbols, tilted by
//   score and inverse volatility (water-filling), each capped at 23.5% of
//   equity under the 25% max_weight_bps cap. Buys are bounded by cash on
//   hand (same-reply sell proceeds are never assumed), the shim's weight
//   room, and an estimated price-impact ceiling.
// - Exits: a volatility-scaled trailing stop, a 4.5% hard stop versus cost,
//   score collapse, and rotation out of the top set. Any full exit benches
//   the symbol for a few bars (longer after a stop) to avoid noise rebuys.
// - Turnover: target-driven rebalancing every 6 bars with a 6%-of-equity
//   hysteresis band (stops act on any bar; first deployment and broad-rally
//   deployment act immediately), so the 10 bps fee + 5 bps slippage is not
//   churned away. A guard makes small rotation trades if fewer than 8
//   trades have filled well into the window, keeping the min_trades
//   guardrail without forcing trades early.
//
// Deterministic: no clock, no environment, no randomness, no network, no
// wallet. Decisions come only from harness bars and account state; ties
// break by symbol name, so the two grading runs produce identical logs.
// Guardrails (weight cap, orders per bar, min notional) are read from the
// harness hello at runtime. Warm-up batches only build history.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, OrderInput } from './vendor/makefun-bars.ts';

// ---- tunables (fixed constants; nothing is read from the environment) ----
const MAX_HOLDINGS = 6; // concentrate, but never in a single name
const WEIGHT_CAP = 0.235; // per-symbol target ceiling, under the 25% cap
const REBALANCE_BAND = 0.06; // ignore target drift smaller than 6% of equity
const REBALANCE_EVERY = 6; // bars between target-driven rebalances (stops act any bar)
const MIN_TRADE_FRAC = 0.008; // ignore dust trades below 0.8% of equity
const SCORE_FLOOR = 0.4; // a symbol must clear this to be bought
const EXIT_SCORE = -0.25; // a held symbol at/below this is sold outright
const HARD_STOP = 0.045; // sell if position value is 4.5% under cost
const COOLDOWN_BARS = 8; // bars a stopped-out symbol stays benched
const MAX_IMPACT_BPS = 25n; // shrink a buy whose estimated impact exceeds this
const BUY_SLIPPAGE_BPS = 150; // bound on next-open move vs latest close
const SELL_SLIPPAGE_BPS = 200;
const MIN_HISTORY = 3; // closes needed before a symbol can be scored

interface Sym {
  closes: number[]; // close prices in USDC (floats are fine for signals)
  emaSlow: number; // 18h EMA of close, seeded at the first close
  peakClose: number; // highest close since the current position opened
  cooldownUntilSeq: number; // benched while state.seq < this
}

const book = new Map<string, Sym>();
let peakEquity = 0; // quote units, for the drawdown brake
let filledTrades = 0; // filled orders seen, for the min-trades guardrail

function symState(symbol: string): Sym {
  let s = book.get(symbol);
  if (s === undefined) {
    s = { closes: [], emaSlow: 0, peakClose: 0, cooldownUntilSeq: -1 };
    book.set(symbol, s);
  }
  return s;
}

/** Close price of a bar as a float in USDC, using the symbol's price scale. */
function closeUsdc(state: BarsState, symbol: string): number | null {
  const bar = state.latest.get(symbol);
  const meta = state.symbols.get(symbol);
  if (bar === undefined || meta === undefined) return null;
  return Number(BigInt(bar.c)) / 10 ** meta.price_scale;
}

/** Return over the last `lookback` closes (shorter history: what exists). */
function momentum(closes: number[], lookback: number): number {
  const n = closes.length;
  if (n < 2) return 0;
  const back = Math.min(lookback, n - 1);
  const then = closes[n - 1 - back]!;
  return then > 0 ? closes[n - 1]! / then - 1 : 0;
}

/** Hourly log-return volatility over up to 24 bars, floored and defaulted. */
function volatility(closes: number[]): number {
  const n = closes.length;
  if (n < 5) return 0.008;
  const from = Math.max(1, n - 24);
  const rets: number[] = [];
  for (let i = from; i < n; i++) {
    if (closes[i - 1]! > 0 && closes[i]! > 0) rets.push(Math.log(closes[i]! / closes[i - 1]!));
  }
  if (rets.length < 4) return 0.008;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length;
  return Math.min(0.05, Math.max(0.002, Math.sqrt(variance)));
}

interface Signal {
  symbol: string;
  score: number;
  vol: number;
  mom6: number;
  aboveTrend: boolean;
  ready: boolean;
}

function signal(state: BarsState, symbol: string): Signal {
  const s = symState(symbol);
  const close = closeUsdc(state, symbol);
  const ready = close !== null && s.closes.length >= MIN_HISTORY;
  if (!ready) return { symbol, score: -Infinity, vol: 0.008, mom6: 0, aboveTrend: false, ready };
  const vol = volatility(s.closes);
  const mom3 = momentum(s.closes, 3);
  const mom6 = momentum(s.closes, 6);
  const trend = s.emaSlow > 0 ? close / s.emaSlow - 1 : 0;
  // Volatility-normalised blend: recent thrust counts most and
  // trend confirms. Overextension past +6% above the EMA is penalised so the
  // bot prefers strength it can still ride over a blow-off top.
  const stretch = Math.max(0, trend - 0.06);
  const score =
    (0.5 * mom3 + 0.5 * mom6) / (vol * 2.45) +
    trend / (vol * 4) -
    stretch / (vol * 2);
  return { symbol, score, vol, mom6, aboveTrend: close >= s.emaSlow, ready };
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!;
}

/** Total exposure (fraction of equity) implied by market breadth. */
function targetExposure(signals: Signal[]): number {
  const ready = signals.filter((s) => s.ready);
  if (ready.length === 0) return 0;
  const breadth = ready.filter((s) => s.mom6 > 0 && s.aboveTrend).length / ready.length;
  let exposure: number;
  if (breadth >= 0.7) exposure = 0.96;
  else if (breadth >= 0.57) exposure = 0.75;
  else if (breadth >= 0.43) exposure = 0.4;
  else if (breadth >= 0.29) exposure = 0.25;
  else exposure = 0.12;
  const medianMom6 = median(ready.map((s) => s.mom6));
  if (medianMom6 < -0.02) exposure = Math.min(exposure, 0.35); // broad, fast fall
  if (medianMom6 > 0.02 && breadth >= 0.5) exposure = Math.max(exposure, 0.85);
  // High-volatility regime: same breadth, smaller bets — stops trigger on
  // noise otherwise and fees compound.
  if (median(ready.map((s) => s.vol)) > 0.02) exposure *= 0.75;
  return exposure;
}

/** Split `exposure` over the chosen signals, capped per symbol, renormalised. */
function targetWeights(chosen: Signal[], exposure: number): Map<string, number> {
  const weights = new Map<string, number>();
  if (chosen.length === 0 || exposure <= 0) return weights;
  const raw = chosen.map((s) => Math.max(s.score, 0.1) ** 0.7 / Math.sqrt(s.vol));
  let remaining = exposure;
  let pool = chosen.map((_, i) => i);
  // Water-filling: pin any symbol that would exceed the cap, redistribute rest.
  for (let round = 0; round < chosen.length && pool.length > 0; round++) {
    const rawSum = pool.reduce((a, i) => a + raw[i]!, 0);
    const over = pool.filter((i) => (remaining * raw[i]!) / rawSum > WEIGHT_CAP);
    if (over.length === 0) {
      for (const i of pool) weights.set(chosen[i]!.symbol, (remaining * raw[i]!) / rawSum);
      break;
    }
    for (const i of over) {
      weights.set(chosen[i]!.symbol, WEIGHT_CAP);
      remaining -= WEIGHT_CAP;
    }
    pool = pool.filter((i) => !over.includes(i));
    if (remaining <= 0) break;
  }
  return weights;
}

await runBars({
  onBatch(state, batch) {
    // 1) Fold this batch's bars into per-symbol history (also during warm-up).
    for (const bar of batch.bars) {
      const s = symState(bar.symbol);
      const close = closeUsdc(state, bar.symbol);
      if (close === null || close <= 0) continue;
      if (s.closes.length === 0) s.emaSlow = close;
      else s.emaSlow += (2 / 19) * (close - s.emaSlow);
      s.closes.push(close);
      if (s.closes.length > 96) s.closes.shift();
      if (state.positions.has(bar.symbol)) s.peakClose = Math.max(s.peakClose, close);
    }
    for (const fill of batch.fills) if (fill.status === 'filled') filledTrades++;

    if (state.warmingUp) return [];
    const equity = Number(state.equity);
    if (equity <= 0) return [];
    peakEquity = Math.max(peakEquity, equity);
    const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;

    const symbols = [...state.symbols.keys()].sort();
    const signals = symbols.map((symbol) => signal(state, symbol));
    const bySymbol = new Map(signals.map((s) => [s.symbol, s]));

    // 2) Exposure from breadth, cut by the account-level drawdown brake.
    let exposure = targetExposure(signals);
    if (drawdown > 0.11) exposure *= 0.3;
    else if (drawdown > 0.07) exposure *= 0.6;

    // 3) Rank eligible symbols; deterministic tie-break by symbol name.
    const ranked = signals
      .filter((s) => s.ready && s.mom6 > 0 && s.score > SCORE_FLOOR && state.seq >= symState(s.symbol).cooldownUntilSeq)
      .sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
    const chosen = ranked.slice(0, MAX_HOLDINGS);
    const targets = targetWeights(chosen, exposure);

    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const minTrade = Math.max(Number(minNotional) * 2, equity * MIN_TRADE_FRAC);
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_bar;
    const rebalanceBar = state.seq % REBALANCE_EVERY === 0;

    // 4) Sells first: stops, collapsed scores, and trims toward target.
    //    (Proceeds cannot fund this reply's buys, so buys size off cash only.)
    for (const symbol of symbols) {
      if (orders.length >= maxOrders) break;
      const pos = state.positions.get(symbol);
      if (pos === undefined || pos.qty === 0n) continue;
      const s = symState(symbol);
      const sig = bySymbol.get(symbol)!;
      const value = Number(state.value(symbol, pos.qty));
      const close = closeUsdc(state, symbol);
      const trailWidth = Math.max(0.045, 4.5 * sig.vol);
      const trailingStop =
        close !== null && s.peakClose > 0 && close < s.peakClose * (1 - trailWidth);
      const hardStop = pos.cost > 0n && value < Number(pos.cost) * (1 - HARD_STOP);
      const collapsed = sig.ready && sig.score <= EXIT_SCORE && rebalanceBar;
      const target = targets.get(symbol) ?? 0;
      const targetValue = target * equity;

      let sellValue = 0;
      let fullExit = false;
      if (trailingStop || hardStop || collapsed) {
        sellValue = value;
        fullExit = true;
      } else if (rebalanceBar && target === 0 && sig.score < 0 && value > minTrade) {
        sellValue = value; // rotated out of the top set with a fading score
        fullExit = true;
      } else if (rebalanceBar && value - targetValue > equity * REBALANCE_BAND && value - targetValue > minTrade) {
        sellValue = value - targetValue;
      }
      if (sellValue <= 0 || value <= 0) continue;
      if (!fullExit && sellValue < minTrade) continue;
      const frac = Math.min(1, sellValue / value);
      const qty = fullExit ? pos.qty : BigInt(Math.floor(Number(pos.qty) * frac));
      if (qty <= 0n) continue;
      orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
      if (fullExit) {
        s.peakClose = 0;
        // Bench after any full exit (longer after a stop) so a symbol that
        // just left is not rebought on the next noisy bar.
        const bench = trailingStop || hardStop ? COOLDOWN_BARS : 4;
        s.cooldownUntilSeq = Math.max(s.cooldownUntilSeq, state.seq + bench);
      }
    }

    // 5) Buys toward target, bounded by cash, weight room and price impact.
    let cashLeft = (state.cash * 99n) / 100n;
    const investedFrac = symbols.reduce((a, symbol) => {
      const pos = state.positions.get(symbol);
      return a + (pos === undefined ? 0 : Number(state.value(symbol, pos.qty)) / equity);
    }, 0);
    const readySignals = signals.filter((s) => s.ready);
    const breadthNow = readySignals.length === 0 ? 0
      : readySignals.filter((s) => s.mom6 > 0 && s.aboveTrend).length / readySignals.length;
    const deployNow = rebalanceBar
      || investedFrac < 0.1 // first deployment: do not wait for a rebalance bar
      || (breadthNow >= 0.7 && investedFrac < exposure - 0.25); // broad rally: get invested
    for (const sig of chosen) {
      if (!deployNow) break; // buys on rebalance bars, or at once if underinvested
      if (orders.length >= maxOrders) break;
      const symbol = sig.symbol;
      const pos = state.positions.get(symbol);
      const currentValue = pos === undefined ? 0 : Number(state.value(symbol, pos.qty));
      const targetValue = (targets.get(symbol) ?? 0) * equity;
      const delta = targetValue - currentValue;
      if (delta <= equity * REBALANCE_BAND || delta < minTrade) continue;
      let amount = BigInt(Math.floor(delta));
      const room = (state.weightRoom(symbol) * 99n) / 100n;
      if (amount > room) amount = room;
      if (amount > cashLeft) amount = cashLeft;
      const impact = state.impactBps(symbol, amount);
      if (impact !== null && impact > MAX_IMPACT_BPS && impact > 0n) {
        amount = (amount * MAX_IMPACT_BPS) / impact;
      }
      if (amount < minNotional || amount < BigInt(Math.floor(minTrade))) continue;
      orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
      cashLeft -= amount;
      const s = symState(symbol);
      const close = closeUsdc(state, symbol);
      if (close !== null && (pos === undefined || pos.qty === 0n)) s.peakClose = close;
    }

    // 6) Min-trades guardrail insurance: if the window is well advanced and
    //    almost nothing has filled (e.g. a dead-flat tape kept scores under
    //    the floor), make one small rotation trade in the strongest symbol.
    if (orders.length === 0 && filledTrades < 8 && state.seq >= 20 && state.seq % 4 === 0) {
      const best = signals
        .filter((s) => s.ready)
        .sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1))[0];
      if (best !== undefined) {
        const pos = state.positions.get(best.symbol);
        const amount = BigInt(Math.floor(equity * 0.02));
        if ((pos === undefined || pos.qty === 0n) && amount >= minNotional && amount <= cashLeft) {
          orders.push({ side: 'buy', symbol: best.symbol, notional_quote_units: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
        } else if (pos !== undefined && pos.qty > 0n) {
          const qty = pos.qty / 4n;
          if (qty > 0n) orders.push({ side: 'sell', symbol: best.symbol, qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
        }
      }
    }

    return orders.slice(0, maxOrders);
  },
});
