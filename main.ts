// Surge-rider paper trading bot for the Pump.fun 6H replay (make.fun).
//
// Idea, in one line: a few pump.fun coins run away and multiply while most
// die; catch the runners early, add to them as they keep rising, and let a
// trailing stop - not hope - decide the exit.
//
// Entry: a coin whose price is up at least MOM from ~600 slots ago AND is
// still rising over the last ~150 slots, with the last 20 trades mostly
// buys (real demand, not one wash trade) and real SOL reserves above a
// liquidity floor. First buy is small; pyramid: each further buy when the
// price has risen another 15% from the last buy (at most 3 buys per mint),
// so size scales with the move because the per-order cap is 1% of real
// reserves and reserves grow as the coin runs.
// Exit: trailing stop once the position is well in profit, a hard stop
// below average entry, a trend-break exit when short momentum turns
// sharply negative, or a hard time stop. The harness closes positions
// itself when a curve completes, which is the jackpot case.
// Sells accept any slippage (exits must not fail); buys use wide slippage
// too so latency never turns an order into a paid failure.
//
// Deterministic: no clock, no randomness, no network, fixed constants,
// insertion-ordered maps only. Two runs over the same data emit the same
// orders byte for byte.

import * as readline from "node:readline";

// ---------------------------------------------------------------------------
// Strategy constants (all lamports are bigint; all prices are SOL / token).
// ---------------------------------------------------------------------------
const STAKE_LAMPORTS = 50_000_000n; // 0.05 SOL per buy (pyramid adds more)
const MIN_BUY_LAMPORTS = 10_000_000n; // guardrail: round trip >= 0.01 SOL

const MOM_LONG_PCT = 0.2; // entry: +20% over ~600 slots
const MOM_SHORT_PCT = 0.03; // entry: still +3% over ~150 slots
const MOM_LONG_SLOTS = 600;
const MOM_SHORT_SLOTS = 150;
const BUY_PRESSURE_MIN = 0.6; // entry: >= 60% of last 20 trades are buys
const PYRAMID_STEP = 1.15; // add when price is +15% above the last buy
const MAX_BUYS_PER_MINT = 3;

const RELAXED_MOM_LONG_PCT = 0.12; // fallback stage 1
const RELAXED_BUY_PRESSURE_MIN = 0.55;
const DEEP_MOM_LONG_PCT = 0.08; // fallback stage 2
const DEEP_BUY_PRESSURE_MIN = 0.5;

const STOP_LOSS = 0.88; // exit: -12% below average entry
const TRAIL_TRIGGER = 1.15; // once +15%, ratchet the exit up
const TRAIL_RETREAT = 0.9; // exit if price falls 10% below its peak
const TREND_BREAK_PCT = -0.15; // exit: short momentum turned -15%
const TIME_STOP_SLOTS = 6000; // exit whatever the price after this long

const MIN_REAL_RESERVE_LAMPORTS = 2_000_000_000n; // 2 SOL of real reserves
const MIN_TRADES_TO_TRADE = 20; // coin must have traded this often
const MAX_IDLE_SLOTS = 300; // last trade must be this recent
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
interface PriceSample {
  slot: number;
  price: number;
}

interface Curve {
  mint: string;
  createdSlot: number;
  complete: boolean;
  lastPrice: number;
  lastSlot: number;
  trades: number;
  realQuote: bigint;
  samples: PriceSample[]; // price history, oldest first, capped
  dirMask: number; // last 20 trade directions as bits (1 = buy)
  dirCount: number; // trades recorded in dirMask (<= 20)
  buys: number; // how many of our buys filled on this mint
}

interface Position {
  mint: string;
  tokens: bigint;
  totalCost: bigint; // quote spent across all buys (lamports)
  peakPrice: number;
  entrySlot: number;
  buys: number;
  lastBuyPrice: number;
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
      realQuote: 0n,
      samples: [],
      dirMask: 0,
      dirCount: 0,
      buys: 0,
    };
    curves.set(mint, c);
    coinsSeen += 1;
  }
  return c;
}

// Fold a fresh price observation into the history. Samples are sparse (one
// per SAMPLE_EVERY slots) so the capped history still spans the long
// momentum window; samples older than that window are dropped.
const SAMPLE_EVERY = 25;
function observePrice(c: Curve, price: number, slot: number): void {
  if (!(price > 0) || !Number.isFinite(price)) return;
  c.lastPrice = price;
  c.lastSlot = slot;
  const last = c.samples[c.samples.length - 1];
  if (last !== undefined && last.slot === slot) {
    last.price = price;
  } else if (last === undefined || slot - last.slot >= SAMPLE_EVERY) {
    c.samples.push({ slot, price });
  }
  const cutoff = slot - MOM_LONG_SLOTS - 100;
  while (c.samples.length > 1 && c.samples[0].slot < cutoff) c.samples.shift();
  if (c.samples.length > 64) c.samples.splice(0, c.samples.length - 64);
}

// Price at or just before (slot - lookback); 0 when the coin is younger.
function priceAgo(c: Curve, slot: number, lookback: number): number {
  const target = slot - lookback;
  let best = 0;
  for (const s of c.samples) {
    if (s.slot <= target) best = s.price;
    else break;
  }
  return best;
}

// Fraction of the last 20 trades that were buys (0..1).
function buyPressure(c: Curve): number {
  if (c.dirCount === 0) return 0;
  let n = 0;
  let mask = c.dirMask;
  for (let i = 0; i < c.dirCount; i++) {
    if (mask & 1) n += 1;
    mask >>= 1;
  }
  return n / c.dirCount;
}

// Current relaxation stage, from how many coins we have seen vs round trips.
function relaxStage(): number {
  if (coinsSeen >= DEEP_RELAX_AFTER_COINS && roundTrips < DEEP_RELAX_IF_ROUND_TRIPS_BELOW) return 2;
  if (coinsSeen >= RELAX_AFTER_COINS && roundTrips < RELAX_IF_ROUND_TRIPS_BELOW) return 1;
  return 0;
}

function momLongNeed(stage: number): number {
  return stage === 2 ? DEEP_MOM_LONG_PCT : stage === 1 ? RELAXED_MOM_LONG_PCT : MOM_LONG_PCT;
}

function pressureNeed(stage: number): number {
  return stage === 2 ? DEEP_BUY_PRESSURE_MIN : stage === 1 ? RELAXED_BUY_PRESSURE_MIN : BUY_PRESSURE_MIN;
}

// Portfolio value in lamports at current marks (for the drawdown brake).
function portfolioValueLamports(): number {
  let total = Number(cashLamports);
  for (const p of positions.values()) {
    const c = curves.get(p.mint);
    const price = c !== undefined && c.lastPrice > 0 ? c.lastPrice : 0;
    total += Number(p.tokens) * price;
  }
  return total;
}

function avgEntry(p: Position): number {
  if (p.tokens === 0n) return 0;
  return Number(p.totalCost) / Number(p.tokens);
}

// ---------------------------------------------------------------------------
// Batch handling.
// ---------------------------------------------------------------------------
function onBatch(batch: BatchMsg): Order[] {
  const orders: Order[] = [];
  try {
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
              const price = Number(quote) / Number(tokens);
              const prev = positions.get(f.mint);
              if (prev !== undefined) {
                prev.tokens += tokens;
                prev.totalCost += quote;
                prev.buys += 1;
                prev.lastBuyPrice = price;
                if (price > prev.peakPrice) prev.peakPrice = price;
              } else {
                positions.set(f.mint, {
                  mint: f.mint,
                  tokens,
                  totalCost: quote,
                  peakPrice: price,
                  entrySlot: batch.slot,
                  buys: 1,
                  lastBuyPrice: price,
                });
              }
            }
          }
        } else {
          pendingSells.delete(f.mint);
          if (f.status === "filled") {
            if (positions.has(f.mint)) {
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
        positions.delete(mint);
        if (!pendingSells.has(mint)) roundTrips += 1;
      }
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
          c.dirMask = ((c.dirMask << 1) | (e.is_buy ? 1 : 0)) & 0xfffff;
          if (c.dirCount < 20) c.dirCount += 1;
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
    for (const p of [...positions.values()]) {
      if (orders.length >= h.caps.max_orders_per_batch) break;
      if (pendingSells.has(p.mint)) continue;
      const c = curves.get(p.mint);
      if (c === undefined || c.complete) continue;
      const price = c.lastPrice;
      if (!(price > 0)) continue;
      if (price > p.peakPrice) p.peakPrice = price;
      const entry = avgEntry(p);
      if (!(entry > 0)) continue;
      const ret = price / entry;
      const peakRet = p.peakPrice / entry;
      const held = batch.slot - p.entrySlot;
      const momShort = priceAgo(c, batch.slot, MOM_SHORT_SLOTS);
      const momShortRet = momShort > 0 ? price / momShort - 1 : 0;
      let exit = false;
      if (ret <= STOP_LOSS) exit = true; // hard stop below average entry
      else if (peakRet >= TRAIL_TRIGGER && ret <= peakRet * TRAIL_RETREAT) exit = true; // trailing ratchet
      else if (momShortRet <= TREND_BREAK_PCT) exit = true; // trend broke
      else if (held >= TIME_STOP_SLOTS) exit = true; // time stop
      if (exit) {
        const tokens = accountTokens.get(p.mint) ?? p.tokens;
        if (tokens > 0n) {
          orders.push({
            side: "sell",
            client_id: newClientId(),
            mint: p.mint,
            token_amount: tokens.toString(),
            max_slippage_bps: SLIPPAGE_BPS,
          });
          pendingSells.add(p.mint);
        }
      }
    }

    // 5. Entries and pyramids: ride coins that are running up.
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

      const stage = relaxStage();
      const momNeed = momLongNeed(stage);
      const pressNeed = pressureNeed(stage);

      for (const e of batch.events) {
        if (orders.length >= h.caps.max_orders_per_batch) break;
        if (committed >= h.caps.max_open_positions) break;
        if (e.event !== "TradeEvent") continue;
        const c = curves.get(e.mint);
        if (c === undefined || c.complete) continue;
        if (pendingMints.has(e.mint)) continue;
        if (c.trades < MIN_TRADES_TO_TRADE) continue;
        if (batch.slot - c.lastSlot > MAX_IDLE_SLOTS) continue;
        if (c.realQuote < MIN_REAL_RESERVE_LAMPORTS) continue;
        if (c.lastPrice <= 0) continue;
        const held = positions.get(e.mint);
        if (held !== undefined) {
          // Pyramid: add only on a fresh +15% leg, at most 3 buys.
          if (held.buys >= MAX_BUYS_PER_MINT) continue;
          if (pendingSells.has(e.mint)) continue;
          if (c.lastPrice < held.lastBuyPrice * PYRAMID_STEP) continue;
        } else {
          // Fresh entry: sustained rise plus buy pressure.
          if (c.buys >= MAX_BUYS_PER_MINT) continue;
          const ago = priceAgo(c, batch.slot, MOM_LONG_SLOTS);
          if (ago <= 0) continue;
          if (c.lastPrice / ago - 1 < momNeed) continue;
          const agoShort = priceAgo(c, batch.slot, MOM_SHORT_SLOTS);
          if (agoShort > 0 && c.lastPrice / agoShort - 1 < MOM_SHORT_PCT) continue;
          if (buyPressure(c) < pressNeed) continue;
        }
        const cap = maxBuyFor(c);
        if (cap < MIN_BUY_LAMPORTS) continue;
        const amount = cap < STAKE_LAMPORTS ? cap : STAKE_LAMPORTS;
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
        if (held === undefined) committed += 1;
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
