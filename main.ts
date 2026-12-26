// Breadth-gated relative strength for hourly Solana bars.
//
// Idea in one paragraph: rank every symbol by how strongly it is moving
// relative to its own recent noise, let the fraction of symbols that are
// actually trending decide how much of the account is invested at all, and
// keep the book in at most six names with a hard per-name ceiling. Exits are
// mostly mechanical (trailing / hard stops, score collapse, rotation), a
// cooldown stops a name that just failed from being bought straight back,
// and two brakes (drawdown, market-wide volatility) shrink exposure when
// conditions turn hostile. Everything is a pure function of the bars seen
// so far: no clock, no environment, no randomness, no network, long only.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

// ---- tunables -------------------------------------------------------------
const KEEP = 6; // names held at most
const NAME_CAP = 0.235; // per-symbol ceiling, fraction of equity
const FLOOR_EXPOSURE = 0.12; // invested fraction when nothing trends
const CEIL_EXPOSURE = 0.96; // invested fraction when everything trends
const REBALANCE_EVERY = 6; // bars between scheduled rebalances
const HYSTERESIS = 0.055; // ignore weight drift inside this band (of equity); slightly tighter so stale weights correct sooner without churn
const HARD_STOP = 0.045; // exit if down this far from average cost
const TRAIL_FLOOR = 0.045; // trailing stop is at least this wide ...
const TRAIL_VOL_MULT = 4.5; // ... or this many hourly sigmas, whichever is wider
const COLLAPSE_SCORE = -1.2; // held name scoring below this is sold
const ROTATION_GAP = 0.8; // challenger must beat a held name by this to rotate
const STOP_COOLDOWN = 12; // bars a stopped-out name stays benched
const EXIT_COOLDOWN = 8; // bars after a score/rotation exit
const MIN_TRADE_USD = 20; // dust orders cost more in fees than they can earn
const SLIPPAGE_CAP_BPS = 400; // generous cap so impact never rejects an order
const HISTORY = 96; // closes retained per symbol

interface Tape {
  closes: number[];
  ema: number; // 18h exponential average of closes
  peak: number; // highest close since the position was opened (0 = flat)
}

const tapes = new Map<string, Tape>();
const benchedUntil = new Map<string, number>();
let peakEquity = 0;
let scoredBars = 0;
let filledTrades = 0;
let lastRebalance = -REBALANCE_EVERY;

const clamp = (x: number, lo: number, hi: number): number =>
  x < lo ? lo : x > hi ? hi : x;

function tapeFor(symbol: string): Tape {
  let tape = tapes.get(symbol);
  if (tape === undefined) {
    tape = { closes: [], ema: 0, peak: 0 };
    tapes.set(symbol, tape);
  }
  return tape;
}

/** Hourly log-return volatility over the last `window` returns. */
function hourlyVol(closes: number[], window: number): number {
  const rets: number[] = [];
  for (let i = Math.max(1, closes.length - window); i < closes.length; i++) {
    const prev = closes[i - 1];
    const cur = closes[i];
    if (prev > 0 && cur > 0) rets.push(Math.log(cur / prev));
  }
  if (rets.length < 4) return 0.01;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) * (b - mean), 0) / rets.length;
  return clamp(Math.sqrt(variance), 0.002, 0.09);
}

interface Reading {
  symbol: string;
  price: number;
  vol: number;
  score: number;
  trending: boolean;
}

/**
 * Score one symbol. Momentum over 3h and 6h is divided by the move noise
 * alone would produce over that span, so a quiet asset drifting up steadily
 * can outrank a wild one that merely jumped. Distance above the 18h EMA
 * adds a trend term, but stretching too far above it is penalised: entries
 * after a vertical move tend to be the exit liquidity.
 */
function readSymbol(symbol: string, tape: Tape): Reading | null {
  const closes = tape.closes;
  const n = closes.length;
  if (n < 20 || tape.ema <= 0) return null;
  const price = closes[n - 1];
  const vol = hourlyVol(closes, 18);
  const z = (hours: number): number =>
    Math.log(price / closes[n - 1 - hours]) / (vol * Math.sqrt(hours));
  const stretch = Math.log(price / tape.ema) / vol; // EMA distance in sigmas
  const trend = clamp(stretch / 3, -1.6, 1.6);
  const overextended = Math.max(0, stretch - 3) * 0.35;
  const score = clamp(0.45 * z(3) + 0.35 * z(6) + 0.55 * trend - overextended, -4, 4);
  return { symbol, price, vol, score, trending: price > tape.ema && z(6) > 0 };
}

/**
 * Split `exposure` across the chosen names in proportion to conviction
 * (exp of score), repeatedly pinning any name that would breach the cap and
 * redistributing the remainder — classic water-filling. Money that cannot
 * be placed under the cap simply stays in cash.
 */
function waterFill(chosen: Reading[], exposure: number): Map<string, number> {
  const weights = new Map<string, number>();
  let pool = chosen.slice();
  let remaining = exposure;
  while (pool.length > 0 && remaining > 1e-9) {
    const totalConviction = pool.reduce((a, r) => a + Math.exp(0.7 * r.score), 0);
    const pinned = pool.filter(
      (r) => (remaining * Math.exp(0.7 * r.score)) / totalConviction > NAME_CAP,
    );
    if (pinned.length === 0) {
      for (const r of pool) {
        weights.set(r.symbol, (remaining * Math.exp(0.7 * r.score)) / totalConviction);
      }
      break;
    }
    for (const r of pinned) {
      weights.set(r.symbol, NAME_CAP);
      remaining -= NAME_CAP;
    }
    pool = pool.filter((r) => !pinned.includes(r));
  }
  return weights;
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  // Ingest this bar: extend each tape and roll the 18h EMA forward.
  for (const bar of batch.bars) {
    const meta = state.symbols.get(bar.symbol);
    if (meta === undefined) continue;
    const close = Number(BigInt(bar.c)) / 10 ** meta.price_scale;
    if (!(close > 0) || !Number.isFinite(close)) continue;
    const tape = tapeFor(bar.symbol);
    tape.closes.push(close);
    if (tape.closes.length > HISTORY) tape.closes.shift();
    const alpha = 2 / (18 + 1);
    tape.ema = tape.ema === 0 ? close : tape.ema + alpha * (close - tape.ema);
  }
  for (const fill of batch.fills) {
    if (fill.status === 'filled') filledTrades += 1;
  }
  if (state.warmingUp) return [];
  scoredBars += 1;

  const equity = Number(state.equity) / 1e6;
  const cash = Number(state.cash) / 1e6;
  // NaN fails every <= comparison, so check finiteness explicitly: a
  // malformed equity/cash must idle the bot, not size orders off NaN.
  if (!Number.isFinite(equity) || !Number.isFinite(cash) || equity <= 0) return [];
  peakEquity = Math.max(peakEquity, equity);
  const drawdown = peakEquity > 0 ? (peakEquity - equity) / peakEquity : 0;

  const readings: Reading[] = [];
  for (const symbol of state.symbols.keys()) {
    const tape = tapes.get(symbol);
    if (tape === undefined) continue;
    const reading = readSymbol(symbol, tape);
    if (reading !== null) readings.push(reading);
  }
  if (readings.length === 0) return [];
  // Deterministic order: score descending, symbol name breaks ties.
  readings.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  const bySymbol = new Map(readings.map((r) => [r.symbol, r]));

  const heldValue = new Map<string, number>();
  for (const [symbol, pos] of state.positions) {
    if (pos.qty > 0n) heldValue.set(symbol, Number(state.value(symbol, pos.qty)) / 1e6);
  }

  const orders: OrderInput[] = [];
  const acted = new Set<string>();
  const sellAll = (symbol: string, cooldown: number): void => {
    const pos = state.positions.get(symbol);
    if (pos === undefined || pos.qty <= 0n || acted.has(symbol)) return;
    orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_CAP_BPS });
    acted.add(symbol);
    benchedUntil.set(symbol, batch.seq + cooldown);
    tapeFor(symbol).peak = 0;
  };

  // ---- exits that run every bar, rebalance or not -------------------------
  for (const [symbol, value] of heldValue) {
    const reading = bySymbol.get(symbol);
    const tape = tapeFor(symbol);
    if (reading === undefined || value <= 0) continue;
    tape.peak = Math.max(tape.peak, reading.price);
    const pos = state.positions.get(symbol);
    // Average entry price implied by remaining cost vs current value.
    const entry =
      pos !== undefined && pos.cost > 0n
        ? (reading.price * Number(pos.cost)) / (value * 1e6)
        : reading.price;
    const trail = clamp(Math.max(TRAIL_FLOOR, TRAIL_VOL_MULT * reading.vol), 0, 0.2);
    if (reading.price <= entry * (1 - HARD_STOP)) {
      sellAll(symbol, STOP_COOLDOWN);
    } else if (tape.peak > 0 && reading.price <= tape.peak * (1 - trail)) {
      sellAll(symbol, STOP_COOLDOWN);
    } else if (reading.score < COLLAPSE_SCORE) {
      sellAll(symbol, EXIT_COOLDOWN);
    }
  }
  // Forget peaks for names we no longer hold.
  for (const [symbol, tape] of tapes) {
    if (!heldValue.has(symbol) && !acted.has(symbol)) tape.peak = 0;
  }

  // ---- scheduled rebalance -------------------------------------------------
  const due = batch.seq - lastRebalance >= REBALANCE_EVERY;
  if (due) {
    lastRebalance = batch.seq;

    // Breadth: share of the universe genuinely trending. That share, not a
    // fixed target, decides how much of the account is at risk.
    const breadth = readings.filter((r) => r.trending).length / readings.length;
    let exposure = FLOOR_EXPOSURE + (CEIL_EXPOSURE - FLOOR_EXPOSURE) * breadth;

    // Brakes. Drawdown: past 4% under the equity peak, exposure is cut
    // progressively to a 30% floor. Volatility: when the median name is
    // moving more than ~2.5% an hour, size down with the square root.
    const ddBrake = clamp(1 - Math.max(0, drawdown - 0.04) * 6, 0.3, 1);
    const vols = readings.map((r) => r.vol).sort((a, b) => a - b);
    const medianVol = vols[Math.floor(vols.length / 2)] ?? 0.01;
    const volBrake = medianVol > 0.025 ? clamp(Math.sqrt(0.025 / medianVol), 0.45, 1) : 1;
    exposure *= ddBrake * volBrake;

    const eligible = readings.filter(
      (r) =>
        r.score > -0.15 &&
        (heldValue.has(r.symbol) || (benchedUntil.get(r.symbol) ?? -1) <= batch.seq),
    );
    const chosen = eligible.slice(0, KEEP);
    const chosenSet = new Set(chosen.map((r) => r.symbol));
    const targets = waterFill(chosen, exposure);

    // Rotation: a held name that fell out of the chosen set is sold when a
    // challenger is clearly stronger, or when it is simply weak; a marginal
    // slip out of the top six is tolerated to save fees.
    const bestChallenger = eligible[KEEP]?.score ?? -Infinity;
    for (const symbol of heldValue.keys()) {
      if (acted.has(symbol) || chosenSet.has(symbol)) continue;
      const reading = bySymbol.get(symbol);
      if (reading === undefined) continue;
      if (reading.score < 0 || bestChallenger - reading.score > ROTATION_GAP) {
        sellAll(symbol, EXIT_COOLDOWN);
      } else {
        targets.set(symbol, (heldValue.get(symbol) ?? 0) / equity);
      }
    }

    // Move toward targets, ignoring drift inside the hysteresis band so the
    // book is not churned for a few basis points of weight.
    let spendable = Math.max(0, cash * 0.995);
    for (const reading of chosen) {
      const symbol = reading.symbol;
      if (acted.has(symbol)) continue;
      const targetUsd = (targets.get(symbol) ?? 0) * equity;
      const currentUsd = heldValue.get(symbol) ?? 0;
      const delta = targetUsd - currentUsd;
      const inBand =
        Math.abs(delta) < HYSTERESIS * equity &&
        Math.abs(delta) < 0.5 * Math.max(targetUsd, currentUsd);
      if (inBand) continue;
      if (delta > 0) {
        const spend = Math.min(delta, spendable);
        if (spend < MIN_TRADE_USD) continue;
        orders.push({
          side: 'buy',
          symbol,
          notional_quote_units: BigInt(Math.floor(spend * 1e6)),
          max_slippage_bps: SLIPPAGE_CAP_BPS,
        });
        acted.add(symbol);
        spendable -= spend;
        const tape = tapeFor(symbol);
        if (tape.peak === 0) tape.peak = reading.price;
      } else if (currentUsd > 0) {
        const pos = state.positions.get(symbol);
        if (pos === undefined || pos.qty <= 0n) continue;
        const fraction = clamp(-delta / currentUsd, 0, 1);
        const qty = (pos.qty * BigInt(Math.floor(fraction * 1e6))) / 1000000n;
        if (qty <= 0n || -delta < MIN_TRADE_USD) continue;
        orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIPPAGE_CAP_BPS });
        acted.add(symbol);
      }
    }
  }

  // ---- minimum-trades guard ------------------------------------------------
  // The field demands at least eight trades. A gated book normally trades
  // far more than that, but a dead-flat tape could starve it; late in the
  // window, force small deterministic rotations until the count is safe.
  if (orders.length === 0 && scoredBars >= 40 && filledTrades < 8 && scoredBars % 3 === 0) {
    const candidate = readings.find(
      (r) => !heldValue.has(r.symbol) && (benchedUntil.get(r.symbol) ?? -1) <= batch.seq,
    );
    if (candidate !== undefined && cash > 200) {
      orders.push({
        side: 'buy',
        symbol: candidate.symbol,
        notional_quote_units: 150_000_000n,
        max_slippage_bps: SLIPPAGE_CAP_BPS,
      });
    } else {
      const firstHeld = [...heldValue.keys()].sort()[0];
      if (firstHeld !== undefined) sellAll(firstHeld, EXIT_COOLDOWN);
    }
  }

  return orders.slice(0, 16);
}

await runBars({ onBatch });
