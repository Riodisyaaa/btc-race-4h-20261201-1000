// btc-race-4h-1201-entry — a cbBTC/USDC scalp bot for make.fun.
// Protocol: agent-fun/bars-replay/v1 (newline-delimited JSON on stdin/stdout).
// Strategy (designed from scratch on the kit's frozen 24h dev window):
//   * CORE: $800 bought as a TWAP of 8 x $100 over the first 8 tradable bars,
//     then held to the end. 1-minute cbBTC carries a small positive drift and
//     the round-trip cost (~26-38 bps at full size) eats every faster
//     trend signal we tested, so the core simply rides the drift.
//   * SLEEVE: $150 dip-scalps. Buy after 2 consecutive down closes when the
//     close is also below the close 5 bars ago (short-horizon mean reversion:
//     after sharp 1-minute drops the next bars revert on average). Exit at
//     +60 bps take-profit, -25 bps stop-loss, or after 20 bars.
//   * GUARD: if equity draws down more than 5% from its peak, sell everything
//     and only re-enter (TWAP again) once the close is back above its 30-bar
//     EMA and above the exit price.
//   * Every sell is checked against the $100 minimum notional at the latest
//     close before it is sent; a rejected sell leaves the sleeve open and is
//     retried on the next bar. No clock, no randomness, no network, no files:
//     every decision is a pure function of the bars received.
import { createInterface } from 'node:readline';

const PROTOCOL = 'agent-fun/bars-replay/v1';
const SYMBOL = 'CBBTC';

// Strategy constants (all in basis points unless noted).
const CORE_TOTAL_UNITS = 800_000_000n; // $800 of core, bought as 8 x $100.
const TWAP_TRANCHES = 8;
const TRANCHE_UNITS = 100_000_000n; // $100 per buy (the minimum notional).
const SLEEVE_UNITS = 150_000_000n; // $150 per dip-scalp.
const SLEEVE_TP_BPS = 60;
const SLEEVE_SL_BPS = 25;
const SLEEVE_MAX_HOLD_BARS = 20;
const GUARD_DD_BPS = 500; // 5% equity drawdown -> flatten everything.
const EMA_PERIOD = 30;
const MAX_SLIPPAGE_BPS = 500;

interface HelloSymbol {
  symbol: string;
  mint: string;
  price_scale: number;
  qty_scale: number;
}

interface Hello {
  type: 'hello';
  protocol: string;
  seed: string;
  symbols: HelloSymbol[];
  capital: { quote: string; quote_scale: number; quote_units: string };
  bar_interval: string;
  first_close_ms: number;
  caps: {
    max_open_positions: number;
    max_orders_per_bar: number;
    max_weight_bps: number;
    shorts: boolean;
    leverage: boolean;
  };
  fees: { fee_bps: number; slippage_bps: number; min_notional_quote_units: string };
  latency_bars: number;
  warmup_bars?: number;
}

interface Bar {
  symbol: string;
  t: number;
  o: string;
  h: string;
  l: string;
  c: string;
  v: string | null;
  o_depth: string[];
  c_depth: string[];
}

interface Fill {
  client_id: string;
  symbol: string;
  side: 'buy' | 'sell';
  status: 'filled' | 'rejected';
  reason: string | null;
  decided_bar: number;
  fill_bar: number;
  price: string;
  qty: string;
  notional_quote_units: string;
  fee_quote_units: string;
}

interface Account {
  cash_quote_units: string;
  positions: { symbol: string; qty: string; cost_quote_units: string }[];
  equity_quote_units: string;
}

interface Batch {
  type: 'batch';
  seq: number;
  t: number;
  bars: Bar[];
  fills: Fill[];
  account: Account;
}

interface Done {
  type: 'done';
  seq: number;
  reason: string;
  account: Account;
}

type Order =
  | {
      side: 'buy';
      client_id: string;
      symbol: string;
      notional_quote_units: string;
      max_slippage_bps: number;
    }
  | {
      side: 'sell';
      client_id: string;
      symbol: string;
      qty: string;
      max_slippage_bps: number;
    };

async function main(): Promise<void> {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let hello: Hello | null = null;
  let priceScale = 5;
  let qtyScale = 8;
  let quoteScale = 6;
  let minNotional = 100_000_000n;
  let warmupBars = 0;

  // Market state.
  const closes: number[] = []; // closes in USDC, oldest first.
  let ema30: number | null = null;

  // Account state (authoritative totals come from each batch's account).
  let cash = 0n;
  let totalQty = 0n;
  let equityUsdc = 1000;
  let peakEquityUsdc = 1000;

  // Sub-ledgers for the single CBBTC position (quantities in raw qty units).
  let sleeveQty = 0n;
  let sleeveEntryPrice = 0; // USDC per BTC at the sleeve fill.
  let sleeveEntrySeq = -1;
  let guardOut = false;
  let guardPrice = 0; // USDC close at the guard exit.
  let twapLeft = TWAP_TRANCHES;
  let rebuyLeft = 0;

  // Fresh client ids, one counter per order kind.
  let nCore = 0;
  let nSleeve = 0;
  let nExit = 0;
  let nGuard = 0;
  let nRebuy = 0;

  const toUsdc = (raw: string): number => Number(raw) / 10 ** priceScale;

  const recordClose = (closeUsdc: number): void => {
    closes.push(closeUsdc);
    if (ema30 === null) {
      ema30 = closeUsdc;
    } else {
      ema30 += (2 / (EMA_PERIOD + 1)) * (closeUsdc - ema30);
    }
  };

  // Value of a quantity at a close price, in quote units (integer math).
  const valueUnits = (qty: bigint, closeRaw: string): bigint => {
    const scale = BigInt(qtyScale + priceScale - quoteScale); // 8+5-6 = 7
    return (qty * BigInt(closeRaw)) / 10n ** scale;
  };

  for await (const line of lines) {
    if (line.trim() === '') continue;
    const msg = JSON.parse(line) as Hello | Batch | Done;
    if (msg.type === 'hello') {
      hello = msg as Hello;
      const sym = hello.symbols.find((s) => s.symbol === SYMBOL);
      if (sym !== undefined) {
        priceScale = sym.price_scale;
        qtyScale = sym.qty_scale;
      }
      quoteScale = hello.capital.quote_scale;
      minNotional = BigInt(hello.fees.min_notional_quote_units);
      warmupBars = hello.warmup_bars ?? 0;
      cash = BigInt(hello.capital.quote_units);
      equityUsdc = Number(cash) / 10 ** quoteScale;
      peakEquityUsdc = equityUsdc;
      continue;
    }
    if (hello === null) throw new Error('batch before hello');
    if (msg.type === 'done') {
      break;
    }

    const batch = msg as Batch;
    const seq = batch.seq;

    // Fold the account in first: cash, total position, equity.
    cash = BigInt(batch.account.cash_quote_units);
    totalQty = 0n;
    for (const p of batch.account.positions) {
      if (p.symbol === SYMBOL) totalQty += BigInt(p.qty);
    }
    equityUsdc = Number(BigInt(batch.account.equity_quote_units)) / 10 ** quoteScale;
    if (equityUsdc > peakEquityUsdc) peakEquityUsdc = equityUsdc;

    // Fold fills in: they tell us which of our orders actually happened.
    for (const f of batch.fills) {
      if (f.symbol !== SYMBOL || f.status !== 'filled') continue;
      const kind = f.client_id.charAt(0);
      if (kind === 's') {
        sleeveQty = BigInt(f.qty);
        sleeveEntryPrice = toUsdc(f.price);
        sleeveEntrySeq = seq;
      } else if (kind === 'x') {
        sleeveQty = 0n;
      } else if (kind === 'g') {
        sleeveQty = 0n;
        guardOut = false;
      }
      // 'c' and 'r' buys land in the core; totalQty from the account covers it.
    }
    // Keep the core as the residual of the authoritative total.
    if (totalQty - sleeveQty < 0n) sleeveQty = totalQty;

    // The bar that just closed (at most one per batch for this symbol).
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    const orders: Order[] = [];
    const send = (o: Order): void => {
      orders.push(o);
    };

    if (bar !== undefined) {
      const closeUsdc = toUsdc(bar.c);
      recordClose(closeUsdc);
    }

    const warmingUp = seq < warmupBars;
    const closeUsdc = closes.length > 0 ? closes[closes.length - 1] : 0;
    const drawdownBps =
      peakEquityUsdc > 0 ? ((peakEquityUsdc - equityUsdc) / peakEquityUsdc) * 10000 : 0;

    if (!warmingUp && bar !== undefined) {
      // 1) Drawdown guard: flatten everything once, then wait for recovery.
      if (!guardOut && totalQty > 0n && drawdownBps > GUARD_DD_BPS) {
        guardOut = true;
        guardPrice = closeUsdc;
        send({
          side: 'sell',
          client_id: `g${++nGuard}`,
          symbol: SYMBOL,
          qty: totalQty.toString(),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
      } else if (guardOut) {
        // 2) Guard re-entry: only once the trend has turned back up. If the
        // flatten was rejected and we are still holding, retry it instead.
        if (totalQty > 0n) {
          send({
            side: 'sell',
            client_id: `g${++nGuard}`,
            symbol: SYMBOL,
            qty: totalQty.toString(),
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          });
        } else if (ema30 !== null && closeUsdc > ema30 && closeUsdc > guardPrice) {
          guardOut = false;
          rebuyLeft = TWAP_TRANCHES;
          send({
            side: 'buy',
            client_id: `r${++nRebuy}`,
            symbol: SYMBOL,
            notional_quote_units: TRANCHE_UNITS.toString(),
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          });
          rebuyLeft -= 1;
        }
      } else if (rebuyLeft > 0) {
        send({
          side: 'buy',
          client_id: `r${++nRebuy}`,
          symbol: SYMBOL,
          notional_quote_units: TRANCHE_UNITS.toString(),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
        rebuyLeft -= 1;
      } else if (twapLeft > 0) {
        // 3) Core TWAP: 8 x $100 over the first 8 tradable bars.
        send({
          side: 'buy',
          client_id: `c${++nCore}`,
          symbol: SYMBOL,
          notional_quote_units: TRANCHE_UNITS.toString(),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
        twapLeft -= 1;
      } else {
        // 4) Sleeve exit: take profit, stop loss, or max hold.
        if (sleeveQty > 0n) {
          const up = closeUsdc >= sleeveEntryPrice * (1 + SLEEVE_TP_BPS / 10000);
          const down = closeUsdc <= sleeveEntryPrice * (1 - SLEEVE_SL_BPS / 10000);
          const stale = seq - sleeveEntrySeq >= SLEEVE_MAX_HOLD_BARS;
          if (up || down || stale) {
            // A sell must be worth the minimum notional at the latest close
            // unless it empties the position; the sleeve is sized so it is.
            if (valueUnits(sleeveQty, bar.c) >= minNotional) {
              send({
                side: 'sell',
                client_id: `x${++nExit}`,
                symbol: SYMBOL,
                qty: sleeveQty.toString(),
                max_slippage_bps: MAX_SLIPPAGE_BPS,
              });
            }
          }
        } else if (cash >= SLEEVE_UNITS && closes.length >= 11) {
          // 5) Sleeve entry: 2 consecutive down closes and a close below the
          // close 5 bars ago (short-horizon mean reversion).
          const n = closes.length;
          const down2 = closes[n - 1] < closes[n - 2] && closes[n - 2] < closes[n - 3];
          const below5 = closes[n - 1] < closes[n - 6];
          if (down2 && below5) {
            send({
              side: 'buy',
              client_id: `s${++nSleeve}`,
              symbol: SYMBOL,
              notional_quote_units: SLEEVE_UNITS.toString(),
              max_slippage_bps: MAX_SLIPPAGE_BPS,
            });
          }
        }
      }
    }

    // Exactly one reply per batch, echoing its seq.
    process.stdout.write(`${JSON.stringify({ type: 'reply', seq, orders })}\n`);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.stack ?? err.message : String(err));
  process.exit(1);
});
