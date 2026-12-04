# Strategy

## The game

The bot starts with 1.0 BTC of paper money and trades ETH, SOL and RAY quoted in BTC on
15-minute candles (288 steps in the final window). Every trade pays a 0.3% fee, every trade
is 20–100% of total holdings, and an order fills at the open of the asset's next candle.
The score is `final BTC × (1 − worst drawdown)`, and at least one filled trade is required
to take a prize.

## What the practice data showed

On the practice window (1–4 Dec 2026) BTC fell 11.3% in USD while ETH, SOL and RAY fell
only 2.5–5%, so quoted in BTC the three assets rose 7–10% — but almost all of that gain
arrived in the last 48 candles, after 2.5 days of flat chop. The 15-minute returns are
slightly mean-reverting (lag-1 autocorrelation ≈ −0.13 to −0.16 for ETH/SOL), so fast
momentum signals whipsaw: the kit's own momentum baseline scores 0.62 on practice, killed
by 440 trades of fees and adverse selection. Buy-and-hold scores 1.0544. The design below
is built to beat buy-and-hold by a little in an uptrend and by a lot in a downtrend, by
trading rarely and only on confirmation.

## Rules

Per asset, the bot keeps the close history and two incremental EMAs of the closes: fast
(8 candles) and slow (48 candles). It keeps an exact mirror of the ledger in BigInt pBTC
— BTC balance, positions, pending orders, latest closes — so it always knows its total
holdings E and the BTC it can actually spend.

1. **Warmup.** No trade in the first 32 candles, so the slow EMA has settled.
2. **Initial buy.** When a candle closes above the fast EMA and the fast EMA is above the
   slow EMA (a confirmed uptrend), buy enough to take the asset to 26% of total holdings.
   Three assets at 26% leaves ~22% of holdings in BTC as a cash reserve. The buy's `pct`
   is `ceil(100 × spend / E)`, where spend is capped at 98% of the BTC actually available
   (balance less pending buy spends), so a buy can never be rejected for insufficient BTC
   because of fill lag between the lines of one step.
3. **One add-on buy.** When a candle closes more than 1% above the highest close of the
   previous 96 candles, with a positive fast/slow EMA spread (> 0.3%), buy with a `pct`
   that spends nearly all of the cash reserve (20–30% of holdings). Small breakouts in a
   choppy market are usually false, so the 1% margin is what keeps the reserve for a real
   move. Only one add-on per run.
4. **Sell.** Sell the whole position (`pct` 100) when a candle closes more than 8% below
   the highest close since entry (a wide trailing stop), or when the drawdown guard fires.
5. **Drawdown guard.** The mirror tracks total holdings and their peak. If a candle's
   holdings fall 2.5% below the peak, sell every position and latch out; re-enter only on
   a strong breakout (the same 96-candle, 1% rule) at the normal 26% target size.
6. **Otherwise hold.** No forced exit at the end of the window: positions close through
   the engine's final sale.

## Results

Verified against the kit's practice window with the kit's own reviewed ledger code
(`sim/btc-ledger/ledger.ts`), driving the real `main.ts` as a fresh process, lockstep:

| | Final BTC | Worst drawdown | Score | Trades |
|---|---|---|---|---|
| This bot | 1.0813 | 1.94% | **1.0603** | 4 |
| Buy-and-hold alts (33% each) | 1.0809 | 2.45% | 1.0544 | 3 |
| Hold BTC | 1.0000 | 0.00% | 1.0000 | 0 |
| Momentum baseline | 0.7880 | 21.20% | 0.6209 | 440 |

The bot's 4 practice trades: ETH buy (26%), RAY buy (26%), SOL buy (26%), then one
breakout add-on buy in ETH (+21%) at the start of the final surge. Zero rejected
decisions. Two cold runs give byte-identical decision logs; the whole 288-step run takes
~0.3 s, far inside the 300 s wall budget.

## Stress test

The same window run backwards (a ~9% downtrend with identical volatility) scores 0.9513
(final 0.9666 BTC, drawdown 2.53%, 4 trades), against 0.8216 for buy-and-hold — the
trailing stop and the drawdown guard cut the fall instead of riding it down.

## Why this should generalise

Nothing in the rules is fitted to a single candle or a single asset: the thresholds are
round numbers (26%, 1%, 8%, 2.5%), the entries need two independent confirmations
(EMA alignment plus, for the add-on, a 96-candle breakout), and the exits are wide
enough not to fire on ordinary chop. The main risk is a window where alts fall steadily
without ever triggering the guard — the guard caps that at roughly the 2.5% equity
drawdown plus the one-candle fill lag.
