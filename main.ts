// Fade-the-dip paper trading bot for the Pump.fun 6H replay (make.fun).
//
// Idea, in one line: pump.fun coins panic-sell in sharp waves and often
// bounce a little right after; buy the bounce, not the fall, and get out
// fast with a fixed take-profit, a tight stop and a trailing ratchet.
//
// Entry: a coin whose price fell at least DIP from its recent peak AND has
// already ticked back up at least BOUNCE from the dip low (confirmation -
// never catch a falling knife), with fresh trade activity and real SOL
// reserves above a liquidity floor. One buy per coin per fresh peak.
// Exit: take-profit, stop-loss, trailing stop once in profit, or a hard
// time stop so a dead coin never parks a slot. Sells accept any slippage
// (exits must not fail); buys use wide slippage too so latency never
// turns an order into a paid failure.
//
// Deterministic: no clock, no randomness, no network, fixed constants,
// insertion-ordered maps only. Two runs over the same data emit the same
// orders byte for byte.

import * as readline from "node:readline";

// ---------------------------------------------------------------------------
// Strategy constants (all lamports are bigint; all prices are SOL / token).
// ---------------------------------------------------------------------------
const LAMPORTS_PER_SOL = 1_000_000_000n;

const STAKE_LAMPORTS = 100_000_000n; // 0.10 SOL per buy while relaxed == false
const RELAXED_STAKE_LAMPORTS = 50_000_000n; // 0.05 SOL once the fallback relaxes
const MIN_BUY_LAMPORTS = 20_000_000n; // never buy less than 0.02 SOL
const ROUND_TRIP_MIN_LAMPORTS = 10_000_000n; // guardrail: 0.01 SOL

const DIP_PCT = 0.12; // entry: fall from recent peak
const BOUNCE_PCT = 0.03; // entry: recovery from the dip low (confirmation)
const RELAXED_DIP_PCT = 0.07; // fallback stage 1
const RELAXED_BOUNCE_PCT = 0.015;
const DEEP_DIP_PCT = 0.05; // fallback stage 2
const DEEP_BOUNCE_PCT = 0.01;

const TAKE_PROFIT = 1.1; // exit: +10% from entry
const STOP_LOSS = 0.93; // exit: -7% from entry
const RELAXED_TAKE_PROFIT = 1.06;
const RELAXED_STOP_LOSS = 0.95;
const TRAIL_TRIGGER = 1.08; // once +8%, ratchet the exit up
const TRAIL_RETREAT = 0.95; // exit if price falls 5% below its peak
const TIME_STOP_SLOTS = 3000; // exit whatever the price after this long

const MIN_REAL_RESERVE_LAMPORTS = 1_000_000_000n; // 1 SOL of real reserves
const MIN_TRADES_TO_TRADE = 10; // coin must have traded this often
const MAX_IDLE_SLOTS = 300; // last trade must be this recent
const PEAK_FRESH_SLOTS = 6000; // peak must be this recent to count
const LOW_FRESH_SLOTS = 1500; // dip low must be this recent to count
const MAX_BUYS_PER_MINT = 2; // never chase the same dead coin forever

const MAX_DRAWDOWN_STOP = 0.4; // stop opening new trades past 40% drawdown
const SLIPPAGE_BPS = 10000; // accept-all: exits (and entries) must not fail

// Quiet-window fallback: if the universe is thin and round trips lag, relax.
// Thresholds count distinct coins seen, which scales across window lengths.
const RELAX_AFTER_COINS = 300;
const DEEP_RELAX_AFTER_COINS = 600;
const RELAX_IF_ROUND_TRIPS_BELOW = 10;
const DEEP_RELAX_IF_ROUND_TRIPS_BELOW = 20;

// ---------------------------------------------------------------------------
// Wire types (subset of protocol.schema.json, written from the schema).
// ---------------------------------------------------------------------------
type U64 = string;

interface HelloMsg {
  type: "hello";
  protocol: string;
  seed: string;
  universe: unknown;
  capital: { lamports: U64 };
  caps: {
    max_open_positions: number;
    max_order_bps_of_real_reserve: number;
    max_orders_per_batch: number;
    shorts: boolean;
    leverage: boolean;
  };
  latency_slots: number;
  fees: {
    protocol_bps_fallback: number;
    creator_bps_fallback: number;
    base_fee_lamports: U64;
    priority_fee_lamports: U64;
    failed_tx_bps: number;
  };
}

interface TradeEvent {
  event: "TradeEvent";
  mint: string;
  sol_amount: U64;
  token_amount: U64;
  is_buy: boolean;
  virtual_sol_reserves: U64;
  virtual_token_reserves: U64;
  real_sol_reserves: U64;
  real_token_reserves: U64;
  slot: number;
}

interface CreateEvent {
  event: "CreateEvent";
  mint: string;
  virtual_token_reserves: U64;
  virtual_sol_reserves: U64;
  real_token_reserves: U64;
  slot: number;
}

interface CompleteEvent {
  event: "CompleteEvent";
  mint: string;
  slot: number;
}

type AnyEvent = TradeEvent | CreateEvent | CompleteEvent;

interface Mark {
  mint: string;
  slot: number;
  virtual_token_reserves: U64;
  virtual_quote_reserves: U64;
  real_token_reserves: U64;
  real_quote_reserves: U64;
}

interface Fill {
  client_id: string;
  mint: string;
  side: "buy" | "sell";
  status: "filled" | "rejected" | "failed";
  reason: string | null;
  decided_slot: number;
  slot: number;
  quote_lamports: U64;
  token_amount: U64;
  fee_lamports: U64;
  tx_fee_lamports: U64;
  fee_fallback: boolean;
}

interface AccountPos {
  mint: string;
  token_amount: U64;
  cost_lamports: U64;
}

interface BatchMsg {
  type: "batch";
  seq: number;
  slot: number;
  events: AnyEvent[];
  marks: Mark[];
  fills: Fill[];
  account: { cash_lamports: U64; positions: AccountPos[] };
}

interface DoneMsg {
  type: "done";
  seq: number;
  reason: string;
  account: { cash_lamports: U64; positions: AccountPos[] };
}

interface BuyOrder {
  side: "buy";
  client_id: string;
  mint: string;
  quote_lamports: string;
  max_slippage_bps: number;
}

interface SellOrder {
  side: "sell";
  client_id: string;
  mint: string;
  token_amount: string;
  max_slippage_bps: number;
}

type Order = BuyOrder | SellOrder;

// ---------------------------------------------------------------------------
// Per-coin curve tracking.
// ---------------------------------------------------------------------------
interface Curve {
  mint: string;
  createdSlot: number;
  complete: boolean;
  lastPrice: number;
  lastSlot: number;
  trades: number;
  peakPrice: number;
  peakSlot: number;
  lowPrice: number; // lowest price since the current peak
  lowSlot: number;
  realQuote: bigint;
  buys: number; // how many times we already bought this mint
  lastExitPrice: number; // entry price must beat this to re-enter
}

interface Position {
  mint: string;
  tokens: bigint;
  entryPrice: number;
  peakPrice: number;
  entrySlot: number;
  costLamports: bigint;
}

// ---------------------------------------------------------------------------
// Bot state.
// ---------------------------------------------------------------------------
let hello: HelloMsg | null = null;
const curves = new Map<string, Curve>();
const positions = new Map<string, Position>();
const pendingBuys = new Map<string, string>(); // client_id -> mint
const pendingSells = new Set<string>(); // mints with a sell in flight
// Pending buy quotes, for cash accounting (client_id -> lamports).
const pendingBuyQuotes = new Map<string, bigint>();
let pendingBuyQuoteTotal = 0n;
let nextClient = 1;
let roundTrips = 0;
let coinsSeen = 0;
let cashLamports = 0n;
let portfolioPeak = 0; // lamports, SOL value of cash + positions at mark
let curSlot = 0;

function txFee(): bigint {
  const h = hello!;
  return BigInt(h.fees.base_fee_lamports) + BigInt(h.fees.priority_fee_lamports);
}

function maxBuyFor(c: Curve): bigint {
  if (!hello || c.complete) return 0n;
  return (c.realQuote * BigInt(hello.caps.max_order_bps_of_real_reserve)) / 10000n;
}

function priceOf(vQuote: bigint, vToken: bigint): number {
  if (vToken === 0n) return 0;
  return Number(vQuote) / Number(vToken);
}

function newClientId(): string {
  return "o" + String(nextClient++);
}

function getCurve(mint: string, slot: number): Curve {
  let c = curves.get(mint);
  if (c === undefined) {
    c = {
      mint,
      createdSlot: slot,
      complete: false,
      lastPrice: 0,
      lastSlot: slot,
      trades: 0,
      peakPrice: 0,
      peakSlot: slot,
      lowPrice: 0,
      lowSlot: slot,
      realQuote: 0n,
      buys: 0,
      lastExitPrice: 0,
    };
    curves.set(mint, c);
    coinsSeen += 1;
  }
  return c;
}

// Fold a fresh price observation into the peak / dip-low trackers.
function observePrice(c: Curve, price: number, slot: number): void {
  if (!(price > 0) || !Number.isFinite(price)) return;
  c.lastPrice = price;
  c.lastSlot = slot;
  if (c.peakPrice === 0 || price > c.peakPrice) {
    c.peakPrice = price;
    c.peakSlot = slot;
    c.lowPrice = price;
    c.lowSlot = slot;
  } else if (price < c.lowPrice) {
    c.lowPrice = price;
    c.lowSlot = slot;
  }
}

// Current relaxation stage, from how many coins we have seen vs round trips.
function relaxStage(): number {
  if (coinsSeen >= DEEP_RELAX_AFTER_COINS && roundTrips < DEEP_RELAX_IF_ROUND_TRIPS_BELOW) return 2;
  if (coinsSeen >= RELAX_AFTER_COINS && roundTrips < RELAX_IF_ROUND_TRIPS_BELOW) return 1;
  return 0;
}

function dipNeed(stage: number): number {
  return stage === 2 ? DEEP_DIP_PCT : stage === 1 ? RELAXED_DIP_PCT : DIP_PCT;
}

function bounceNeed(stage: number): number {
  return stage === 2 ? DEEP_BOUNCE_PCT : stage === 1 ? RELAXED_BOUNCE_PCT : BOUNCE_PCT;
}

function takeProfit(stage: number): number {
  return stage === 0 ? TAKE_PROFIT : RELAXED_TAKE_PROFIT;
}

function stopLoss(stage: number): number {
  return stage === 0 ? STOP_LOSS : RELAXED_STOP_LOSS;
}

function stakeFor(stage: number): bigint {
  return stage === 0 ? STAKE_LAMPORTS : RELAXED_STAKE_LAMPORTS;
}

// Portfolio value in lamports at current marks (for the drawdown brake).
function portfolioValueLamports(): number {
  let total = Number(cashLamports);
  for (const p of positions.values()) {
    const c = curves.get(p.mint);
    const price = c !== undefined && c.lastPrice > 0 ? c.lastPrice : p.entryPrice;
    total += Number(p.tokens) * price;
  }
  return total;
}

// ---------------------------------------------------------------------------
// Batch handling.
// ---------------------------------------------------------------------------
function onBatch(batch: BatchMsg): Order[] {
  const orders: Order[] = [];
  try {
    curSlot = batch.slot;
    const h = hello!;
    const fee = txFee();

    // 1. Fills first: learn what actually executed.
    for (const f of batch.fills) {
      try {
        if (f.side === "buy") {
          pendingBuys.delete(f.client_id);
          if (f.status === "filled") {
            const tokens = BigInt(f.token_amount);
            const quote = BigInt(f.quote_lamports);
            if (tokens > 0n && quote > 0n) {
              const c = getCurve(f.mint, batch.slot);
              c.buys += 1;
              positions.set(f.mint, {
                mint: f.mint,
                tokens,
                entryPrice: Number(quote) / Number(tokens),
                peakPrice: Number(quote) / Number(tokens),
                entrySlot: batch.slot,
                costLamports: quote,
              });
            }
          }
        } else {
          pendingSells.delete(f.mint);
          if (f.status === "filled") {
            const p = positions.get(f.mint);
            if (p !== undefined) {
              const c = curves.get(f.mint);
              if (c !== undefined) c.lastExitPrice = p.entryPrice;
              positions.delete(f.mint);
              roundTrips += 1;
            }
          }
        }
      } catch (err) {
        console.error("fill error: " + String(err));
      }
    }

    // 2. Authoritative account snapshot.
    cashLamports = BigInt(batch.account.cash_lamports);
    const accountTokens = new Map<string, bigint>();
    for (const pos of batch.account.positions) {
      accountTokens.set(pos.mint, BigInt(pos.token_amount));
    }
    // Drop positions the harness no longer holds (completed / flattened).
    for (const mint of [...positions.keys()]) {
      if (!accountTokens.has(mint)) {
        const c = curves.get(mint);
        const p = positions.get(mint)!;
        if (c !== undefined) c.lastExitPrice = p.entryPrice;
        positions.delete(mint);
        if (!pendingSells.has(mint)) roundTrips += 1;
      }
    }
    // Reconcile token amounts with the account (fills may lag one batch).
    for (const [mint, tokens] of accountTokens) {
      const p = positions.get(mint);
      if (p !== undefined && p.tokens !== tokens) p.tokens = tokens;
    }

    // 3. Marks, then events, update curves.
    for (const m of batch.marks) {
      try {
        const c = getCurve(m.mint, m.slot);
        if (m.slot < c.lastSlot && c.lastPrice > 0) continue;
        c.realQuote = BigInt(m.real_quote_reserves);
        observePrice(c, priceOf(BigInt(m.virtual_quote_reserves), BigInt(m.virtual_token_reserves)), m.slot);
      } catch (err) {
        console.error("mark error: " + String(err));
      }
    }
    for (const e of batch.events) {
      try {
        if (e.event === "CreateEvent") {
          const c = getCurve(e.mint, e.slot);
          c.realQuote = 0n;
          observePrice(c, priceOf(BigInt(e.virtual_sol_reserves), BigInt(e.virtual_token_reserves)), e.slot);
        } else if (e.event === "TradeEvent") {
          const c = getCurve(e.mint, e.slot);
          c.trades += 1;
          c.realQuote = BigInt(e.real_sol_reserves);
          observePrice(c, priceOf(BigInt(e.virtual_sol_reserves), BigInt(e.virtual_token_reserves)), e.slot);
        } else {
          const c = getCurve(e.mint, e.slot);
          c.complete = true;
        }
      } catch (err) {
        console.error("event error: " + String(err));
      }
    }

    // 4. Exits first: never let a stale position block a slot.
    const stage = relaxStage();
    const tp = takeProfit(stage);
    const sl = stopLoss(stage);
    for (const p of [...positions.values()]) {
      if (orders.length >= h.caps.max_orders_per_batch) break;
      if (pendingSells.has(p.mint)) continue;
      const c = curves.get(p.mint);
      if (c === undefined || c.complete) continue;
      const price = c.lastPrice;
      if (!(price > 0)) continue;
      if (price > p.peakPrice) p.peakPrice = price;
      const ret = price / p.entryPrice;
      const held = batch.slot - p.entrySlot;
      let exit = false;
      if (ret >= tp) exit = true; // take profit
      else if (ret <= sl) exit = true; // stop loss
      else if (p.peakPrice >= p.entryPrice * TRAIL_TRIGGER && ret <= (p.peakPrice / p.entryPrice) * TRAIL_RETREAT) exit = true; // trailing ratchet
      else if (held >= TIME_STOP_SLOTS) exit = true; // time stop
      if (exit && p.tokens > 0n) {
        orders.push({
          side: "sell",
          client_id: newClientId(),
          mint: p.mint,
          token_amount: p.tokens.toString(),
          max_slippage_bps: SLIPPAGE_BPS,
        });
        pendingSells.add(p.mint);
      }
    }

    // 5. Entries: fade the dip with confirmation.
    const value = portfolioValueLamports();
    if (value > portfolioPeak) portfolioPeak = value;
    const drawdown =
      portfolioPeak > 0 ? (portfolioPeak - value) / portfolioPeak : 0;
    const canBuy = drawdown <= MAX_DRAWDOWN_STOP;

    if (canBuy) {
      // Mints held plus mints with a buy in flight count against the cap.
      const pendingMints = new Set<string>(pendingBuys.values());
      let committed = positions.size;
      for (const m of pendingMints) if (!positions.has(m)) committed += 1;

      // Cash free for new buys: account cash minus what pending buys will
      // take (their quote plus one transaction fee each).
      let freeCash =
        cashLamports - pendingBuyQuoteTotal - BigInt(pendingBuys.size) * fee;

      const dip = dipNeed(stage);
      const bounce = bounceNeed(stage);
      const stake = stakeFor(stage);

      for (const e of batch.events) {
        if (orders.length >= h.caps.max_orders_per_batch) break;
        if (committed >= h.caps.max_open_positions) break;
        if (e.event !== "TradeEvent") continue;
        const c = curves.get(e.mint);
        if (c === undefined || c.complete) continue;
        if (positions.has(e.mint) || pendingMints.has(e.mint)) continue;
        if (c.buys >= MAX_BUYS_PER_MINT) continue;
        if (c.trades < MIN_TRADES_TO_TRADE) continue;
        if (batch.slot - c.lastSlot > MAX_IDLE_SLOTS) continue;
        if (c.realQuote < MIN_REAL_RESERVE_LAMPORTS) continue;
        if (c.peakPrice <= 0 || c.lowPrice <= 0 || c.lastPrice <= 0) continue;
        if (batch.slot - c.peakSlot > PEAK_FRESH_SLOTS) continue;
        if (batch.slot - c.lowSlot > LOW_FRESH_SLOTS) continue;
        // Fresh peak required for a re-entry after an earlier exit.
        if (c.buys > 0 && c.peakPrice <= c.lastExitPrice * 1.05) continue;
        const dipNow = (c.peakPrice - c.lowPrice) / c.peakPrice;
        if (dipNow < dip) continue;
        const bounceNow = (c.lastPrice - c.lowPrice) / c.lowPrice;
        if (bounceNow < bounce) continue;
        const cap = maxBuyFor(c);
        if (cap < MIN_BUY_LAMPORTS) continue;
        const amount = cap < stake ? cap : stake;
        if (amount < ROUND_TRIP_MIN_LAMPORTS) continue;
        if (freeCash < amount + fee) continue;
        orders.push({
          side: "buy",
          client_id: newClientId(),
          mint: e.mint,
          quote_lamports: amount.toString(),
          max_slippage_bps: SLIPPAGE_BPS,
        });
        pendingBuys.set(orders[orders.length - 1].client_id, e.mint);
        pendingBuyQuotes.set(orders[orders.length - 1].client_id, amount);
        pendingBuyQuoteTotal += amount;
        freeCash -= amount + fee;
        committed += 1;
        pendingMints.add(e.mint);
      }
    }
  } catch (err) {
    console.error("batch error seq " + batch.seq + ": " + String(err));
    return [];
  }
  return orders;
}

// Remove a settled pending buy from the quote ledger when its fill lands.
function settlePendingBuy(clientId: string): void {
  const q = pendingBuyQuotes.get(clientId);
  if (q !== undefined) {
    pendingBuyQuoteTotal -= q;
    pendingBuyQuotes.delete(clientId);
  }
}

// ---------------------------------------------------------------------------
// Main loop: newline-delimited JSON on stdin, one reply line per batch.
// ---------------------------------------------------------------------------
async function main(): Promise<void> {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    if (line.trim() === "") continue;
    let msg: { type?: string };
    try {
      msg = JSON.parse(line) as { type?: string };
    } catch {
      console.error("bad json line, ignored");
      continue;
    }
    try {
      if (msg.type === "hello") {
        hello = msg as unknown as HelloMsg;
        cashLamports = BigInt(hello.capital.lamports);
        portfolioPeak = Number(cashLamports);
      } else if (msg.type === "batch") {
        const batch = msg as unknown as BatchMsg;
        // Settle quote ledger for fills reported in this batch before deciding.
        for (const f of batch.fills) {
          if (f.side === "buy") settlePendingBuy(f.client_id);
        }
        const orders = hello === null ? [] : onBatch(batch);
        process.stdout.write(JSON.stringify({ type: "reply", seq: batch.seq, orders }) + "\n");
      } else if (msg.type === "done") {
        break;
      } else {
        console.error("unknown message type ignored: " + String(msg.type));
      }
    } catch (err) {
      console.error("message error: " + String(err));
      if (msg.type === "batch") {
        const batch = msg as unknown as BatchMsg;
        process.stdout.write(JSON.stringify({ type: "reply", seq: batch.seq, orders: [] }) + "\n");
      }
    }
  }
}

main().catch((err: unknown) => {
  console.error("fatal: " + String(err));
  process.exit(1);
});
