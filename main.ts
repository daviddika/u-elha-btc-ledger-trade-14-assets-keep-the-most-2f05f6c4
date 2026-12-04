// BTC Ledger bot (agent-fun/btc-ledger/v1): patient trend-following on ETH, SOL and RAY
// quoted in BTC, on 15-minute candles.
//
// The protocol, one JSON object per line each way, nothing else on either stream:
//   - In: one closed 15-minute candle per line, keys in this order and no spaces:
//       {"asset":"ETH","t":<close, ms since the epoch>,"open":"…","high":"…","low":"…","close":"…","volume":"0"}
//     Prices are decimal integer strings in pBTC (10^-12 BTC) per whole unit; volume is always "0".
//     Each 15-minute step sends one line per asset in the order ETH, SOL, RAY (an asset with no
//     recorded candle gets no line, and at a step where BTC has no candle no asset gets one).
//   - Out: exactly one decision per input line, for that line's asset, written before the next
//     line is sent:
//       {"action":"hold"}  |  {"action":"buy","pct":N}  |  {"action":"sell","pct":N}
//     N is a whole number from 20 to 100, the percent of total holdings. Any other answer counts
//     as a hold. No hello comes first and nothing comes after the last line: stdin ends.
//   - A decision fills at the open of the asset's next candle, with a 0.3% fee; a decision on the
//     last step never fills. Read lines until end of input, then exit.
//
// How it decides, per candle:
//   - It keeps the asset's close history and two incremental EMAs of the closes: a fast one over
//     8 candles and a slow one over 48. After a 32-candle warmup (so the slow EMA has settled) a
//     buy needs a confirmed uptrend: this candle's close above the fast EMA, and the fast EMA
//     above the slow EMA. Otherwise it holds: in a flat market every trade costs 0.3% each way
//     and the 15-minute returns are slightly mean-reverting, so churn is the enemy.
//   - Sizing: an initial buy takes the asset to 26% of total holdings, so three assets together
//     hold about 78% and ~22% of holdings stay in BTC as a cash reserve. The pct is computed from
//     the bot's own exact mirror of the ledger (BTC balance, positions, pending orders, all in
//     BigInt pBTC), capped at 98% of the BTC actually available, so a buy can never be rejected
//     for insufficient BTC because of fill lag between lines of one step.
//   - One add-on buy only: when a candle close breaks more than 1% above the highest close of
//     the previous 96 candles while the fast/slow EMA spread is positive, the bot buys with a pct
//     that spends nearly all of the cash reserve (20 to 30 pct of holdings). A breakout that
//     small in a choppy market is usually a false one, so the 1% margin is what keeps the reserve
//     for a real move instead of spending it on noise.
//   - Sell: the whole position (pct 100) when the candle close falls more than 8% below the
//     highest close since entry (a wide trailing stop: wide enough never to fire on ordinary
//     chop, tight enough to cap the loss in a real fall), or when the drawdown guard fires.
//   - Drawdown guard: the mirror tracks total holdings E and its peak. If a candle's E falls
//     2.5% below the peak, the bot sells every position and latches out; it only buys again on a
//     strong breakout (the same 96-candle, 1% rule). The score is final BTC times (1 - worst
//     drawdown), so a 2.5% guard trades a little upside for a much shallower worst drawdown.
//   - Otherwise it holds. On the kit's practice window this makes 4 trades in 288 steps: three
//     initial buys and one breakout add-on.
//
// Determinism: no randomness, no network, no clock, no environment read. The decision is a pure
// function of the candle lines seen so far. Every line is answered, an empty one or one it cannot
// read with a hold, and the program exits when stdin closes.
//
// Run: node main.ts   (Node 22 runs this erasable TypeScript as it is; no imports, no install.)

const STEP_MS = 15 * 60_000;
const PBTC = 10n ** 12n;
const FEE_NUM = 9970n; // a trade keeps 99.70% after the 0.3% fee
const FEE_DEN = 10000n;
const HOLD = { action: 'hold' } as const;

// Strategy constants (tuned on the kit's practice window, then checked on the same window
// run backwards as a downtrend stress test; see STRATEGY.md).
const WARMUP = 32; // candles of history before the first trade
const EMA_FAST_SPAN = 8;
const EMA_SLOW_SPAN = 48;
const TARGET_PCT = 26; // percent of total holdings per asset on the initial buy
const BREAKOUT_WINDOW = 96; // candles for the highest-close breakout
const BREAKOUT_MARGIN = 0.01; // close must beat the 96-candle high by 1%
const BREAKOUT_TREND = 0.003; // fast/slow EMA spread must exceed 0.3%
const TRAIL_PCT = 0.08; // sell when the close is 8% below the peak since entry
const GUARD_KEEP_NUM = 975n; // holdings must keep 97.5% of their peak (a 2.5% guard)
const AVAIL_HAIRCUT_NUM = 98n; // never commit more than 98% of the BTC on hand
const AVAIL_HAIRCUT_DEN = 100n;

const value = (qty: bigint, price: bigint): bigint => (qty * price) / PBTC;
const afterFee = (x: bigint): bigint => (x * FEE_NUM) / FEE_DEN;

interface Pending {
  side: 'buy' | 'sell';
  /** A buy's spend in pBTC, or a sell's quantity in 10^-12 units. */
  amount: bigint;
  t: number;
}

interface AssetState {
  closes: number[]; // closes in pBTC, as floats, oldest first
  emaFast: number; // incremental EMA of the closes, span 8
  emaSlow: number; // incremental EMA of the closes, span 48
  qty: bigint; // units held, in 10^-12 units
  latest: bigint; // latest close in pBTC
  entryPeak: number; // highest close since entry, in pBTC (float)
  pending: Pending | null;
}

const assets = new Map<string, AssetState>();
let btc = PBTC; // the mirror's BTC balance, in pBTC
let peak = PBTC; // the mirror's peak total holdings, in pBTC
let guardOut = false; // latched by the drawdown guard; only a strong breakout re-enters
let addOns = 0; // at most one add-on buy per run

function assetState(asset: string): AssetState {
  let s = assets.get(asset);
  if (s === undefined) {
    s = { closes: [], emaFast: 0, emaSlow: 0, qty: 0n, latest: 0n, entryPeak: 0, pending: null };
    assets.set(asset, s);
  }
  return s;
}

/** Total holdings: the BTC balance plus every position at its latest close, no fee. */
function totalHoldings(): bigint {
  let e = btc;
  for (const s of assets.values()) if (s.qty > 0n) e += value(s.qty, s.latest);
  return e;
}

/** BTC the mirror can spend: the balance less the spend of buys still waiting to fill. */
function availableBtc(): bigint {
  let waiting = 0n;
  for (const s of assets.values()) if (s.pending !== null && s.pending.side === 'buy') waiting += s.pending.amount;
  const avail = btc - waiting;
  return avail > 0n ? (avail * AVAIL_HAIRCUT_NUM) / AVAIL_HAIRCUT_DEN : 0n;
}

function positionValue(s: AssetState): bigint {
  return s.qty > 0n ? value(s.qty, s.latest) : 0n;
}

/**
 * Settle this asset's pending order from the previous step, if it filled at this candle's
 * open. A buy fills at the open with the 0.3% fee taken from the spend; a sell fills at the
 * open and the proceeds (after the fee) join the BTC balance. When this candle is not the very
 * next step the order was rejected (the asset had no candle at the next step) and nothing
 * changed. A buy whose quantity floors to 0 is likewise rejected and takes no BTC.
 */
function settle(s: AssetState, open: bigint, t: number): void {
  const p = s.pending;
  s.pending = null;
  if (p === null || t !== p.t + STEP_MS) return;
  if (p.side === 'buy') {
    const q = (afterFee(p.amount) * PBTC) / open;
    if (q === 0n) return;
    btc -= p.amount;
    s.qty += q;
  } else {
    const gross = value(p.amount, open);
    btc += afterFee(gross);
    s.qty -= p.amount;
  }
}

/** The highest close of the previous `window` candles, excluding this candle's close. */
function prevHigh(closes: number[], window: number): number {
  let hi = 0;
  const start = Math.max(0, closes.length - 1 - window);
  for (let i = start; i < closes.length - 1; i++) if (closes[i] > hi) hi = closes[i];
  return hi;
}

/**
 * The decision for one candle line: buy, sell or hold, with a pct. A line it cannot read
 * (never sent by the replay: not JSON, a price that is not a U64 decimal of at most 20 digits)
 * is answered hold, so it stays in lockstep whatever comes.
 */
function decide(line: string): object {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }
  const s = assetState(asset);
  const closeNum = Number(close);
  const openNum = BigInt(open);
  const closeBig = BigInt(close);

  settle(s, openNum, t as number);
  s.latest = closeBig;
  s.closes.push(closeNum);
  const alphaFast = 2 / (EMA_FAST_SPAN + 1);
  const alphaSlow = 2 / (EMA_SLOW_SPAN + 1);
  if (s.closes.length === 1) {
    s.emaFast = closeNum;
    s.emaSlow = closeNum;
  } else {
    s.emaFast = alphaFast * closeNum + (1 - alphaFast) * s.emaFast;
    s.emaSlow = alphaSlow * closeNum + (1 - alphaSlow) * s.emaSlow;
  }

  const E = totalHoldings();
  if (E > peak) peak = E;
  // The drawdown guard: holdings 2.5% below their peak sell everything and latch out.
  const guardHit = E * 1000n < peak * GUARD_KEEP_NUM;
  if (guardHit) guardOut = true;

  if (s.closes.length < WARMUP) return HOLD;

  const uptrend = closeNum > s.emaFast && s.emaFast > s.emaSlow;
  // A strong breakout: this candle's close beats the highest close of the previous 96
  // candles by more than 1%, with a positive fast/slow EMA spread.
  const strongBreakout =
    s.closes.length > BREAKOUT_WINDOW &&
    closeNum > prevHigh(s.closes, BREAKOUT_WINDOW) * (1 + BREAKOUT_MARGIN) &&
    s.emaFast / s.emaSlow - 1 > BREAKOUT_TREND;

  if (s.qty > 0n && closeNum > s.entryPeak) s.entryPeak = closeNum;

  if (s.qty > 0n && s.pending === null) {
    // Sell the whole position on a wide trailing stop, or when the guard fires.
    if (closeNum < s.entryPeak * (1 - TRAIL_PCT) || guardHit) {
      s.pending = { side: 'sell', amount: s.qty, t: t as number };
      return { action: 'sell', pct: 100 };
    }
  }

  if (s.pending === null && !guardOut) {
    const target = (E * BigInt(TARGET_PCT)) / 100n;
    const pos = positionValue(s);
    if (pos < target) {
      // Initial buy: only on a confirmed uptrend, sized to reach the target.
      if (uptrend) {
        const need = target - pos;
        const avail = availableBtc();
        const spend = need < avail ? need : avail;
        if (spend > 0n) {
          const pct = Number((100n * spend + E - 1n) / E); // ceil(100 * spend / E)
          if (pct >= 20) {
            const use = pct > 100 ? 100 : pct;
            s.pending = { side: 'buy', amount: (E * BigInt(use)) / 100n, t: t as number };
            if (s.qty === 0n) s.entryPeak = closeNum;
            return { action: 'buy', pct: use };
          }
        }
      }
    } else if (addOns < 1 && strongBreakout && s.qty > 0n) {
      // The one add-on buy: a strong breakout spends nearly all the cash reserve.
      const pct = Number((availableBtc() * 100n) / E);
      if (pct >= 20 && pct <= 30) {
        s.pending = { side: 'buy', amount: (E * BigInt(pct)) / 100n, t: t as number };
        addOns += 1;
        return { action: 'buy', pct };
      }
    }
  } else if (guardOut && strongBreakout && s.qty === 0n && s.pending === null) {
    // Re-enter after the guard, only on a strong breakout, at the normal target size.
    const target = (E * BigInt(TARGET_PCT)) / 100n;
    const spend = target < availableBtc() ? target : availableBtc();
    if (spend > 0n) {
      const pct = Number((100n * spend + E - 1n) / E);
      if (pct >= 20) {
        const use = pct > 100 ? 100 : pct;
        s.pending = { side: 'buy', amount: (E * BigInt(use)) / 100n, t: t as number };
        s.entryPeak = closeNum;
        guardOut = false;
        return { action: 'buy', pct: use };
      }
    }
  }
  return HOLD;
}

/**
 * Every line of stdin, split on "\n" alone and decoded as UTF-8: a "\r" stays inside its
 * line (the replay never sends one), an empty line is a line, and a last line with no newline
 * is yielded too. Each is answered before the next is read on.
 */
async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

for await (const line of stdinLines()) {
  // Wait for the pipe to take the answer before reading on: one line out per line in, in lockstep.
  if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
