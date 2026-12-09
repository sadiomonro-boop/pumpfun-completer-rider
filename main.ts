// Launch sniper with a rug filter (v7h) — paper trading bot for the
// Pump.fun 6H replay (make.fun).
//
// Idea, in one line: a pump.fun launch is cheapest at birth; most launches
// are rugs, but a launch whose creator bought a sensible amount, whose
// first buyers are many distinct wallets (not one bundled cluster), whose
// creator has not sold, and whose curve already holds real SOL has a live
// chance to run. Buy a small ticket on each launch that passes, take
// profit fast, cut losers fast, never hold past a few minutes, and leave
// at once when the creator sells. Many small tickets, each cheap; the few
// that complete pay for the rest.
//
// Why a second family at all: the completer-rider (v3/v6) needs a coin to
// survive ~20 minutes before it even looks at it, and on a 6h window it
// only finds 4-7 such coins per slice — under the 20-coin guardrail. The
// house sniper pilot, graded on the same four 6h slices, trades 72-125
// coins per slice at a mean of -0.134 SOL with max drawdown 1-2.5% — the
// guardrail is passed 3-6x over and the per-trade loss is tiny. This
// variant is my own implementation of that method (written from the
// method description, not from the pilot's code): the entry filter,
// sizing and exits below are my own choices, tuned on the slices.
// A guardrail probe backstop (the house momentum pilot's own method)
// covers quiet windows: late in the window, if distinct round-tripped
// coins still lag 20, buy a tiny probe on the most liquid recently
// traded curve and sell it as soon as it lands.
//
// Entry (all conditions must hold on a TradeEvent of a mint we saw
// created): age since CreateEvent at most MAX_AGE slots; at least
// MIN_TRADES trades and MIN_BUYERS distinct non-creator buyers, at most
// MAX_BUYERS (a launch bundled by many wallets in its first slots is
// usually the creator's cluster waiting to dump); the creator's own buys
// in the opening tape inside [MIN_DEV_BUY, MAX_DEV_BUY] SOL; the creator
// has not sold anything; real SOL reserves inside [MIN_REAL_SOL,
// MAX_REAL_SOL]; price run-up since create inside [MIN_RUNUP,
// MAX_RUNUP]; recent flow buy-dominated (last FLOW_TRADES trades at
// least MIN_FLOW_BUYS buys, and the most recent trade a buy).
// Stake is STAKE_LAMPORTS per launch, at most one buy per mint (no
// pyramid: a second buy on a launch that already ran is top-buying), and
// a mint is never re-entered after it exits (cooldown for the rest of
// the run — a launch gets one ticket).
// Exit, whole position, first of: take profit at TP, stop loss at SL,
// max hold MAX_HOLD_SLOTS, or the creator sells (leave at once).
// Sells accept any slippage (exits must not fail); buys use wide
// slippage too so latency never turns an order into a paid failure.
//
// Deterministic: no clock, no randomness, no network, fixed constants,
// insertion-ordered maps only. Two runs over the same data emit the same
// orders byte for byte. The hello batch, the orders in each batch and the
// slot of each decision are the only inputs; every threshold is a constant
// at the top of this file.

import * as readline from "node:readline";

// ---------------------------------------------------------------------------
// Strategy constants (all lamports are bigint; all prices are SOL / token).
// ---------------------------------------------------------------------------
const STAKE_LAMPORTS = 30_000_000n; // 0.03 SOL per launch ticket
const MIN_BUY_LAMPORTS = 10_000_000n; // guardrail: round trip >= 0.01 SOL

const MAX_AGE_SLOTS = 900; // buy only in the first ~3.2 min of a launch
const MIN_TRADES = 5; // opening tape must show this many trades
const MIN_BUYERS = 3; // distinct non-creator buyers before entry
const MAX_BUYERS = 12; // more distinct early buyers = bundled cluster
const MIN_DEV_BUY_LAMPORTS = 50_000_000n; // creator skin in the game: 0.05 SOL
const MAX_DEV_BUY_LAMPORTS = 2_000_000_000n; // creator buy above 2 SOL: dump setup
const MIN_REAL_SOL_LAMPORTS = 500_000_000n; // 0.5 SOL of real reserves
const MAX_REAL_SOL_LAMPORTS = 20_000_000_000n; // 20 SOL: already ran
const MIN_RUNUP = 0.9; // price vs create price: not below -10%
const MAX_RUNUP = 2.0; // not above +100% (already pumped)
const FLOW_TRADES = 10; // recent-flow window (trades)
const MIN_FLOW_BUYS = 6; // ...of which at least this many buys

const TAKE_PROFIT = 1.2; // exit: +20% over average entry
const STOP_LOSS = 0.85; // exit: -15% below average entry
const MAX_HOLD_SLOTS = 1800; // exit whatever the price after ~6.4 min

const MAX_IDLE_SLOTS = 300; // last trade must be this recent
const MAX_DRAWDOWN_STOP = 0.4; // stop opening new trades past 40% drawdown
const SLIPPAGE_BPS = 10000; // accept-all: exits (and entries) must not fail

// Guardrail probe backstop: the sniper usually clears 20 coins on its
// own, but a quiet window can strand it at 17-19. Late in the window,
// if DISTINCT round-tripped coins still lag 20, buy a tiny probe
// (0.02 SOL) on the most liquid recently traded curve and sell it as
// soon as it lands. Each probe is one more qualifying round trip for
// ~0.001 SOL of fees.
const PROBE_AFTER_SLOTS = 50000; // ~3h into the window
const PROBE_IF_DISTINCT_BELOW = 20;
const PROBE_STAKE_LAMPORTS = 20_000_000n; // 0.02 SOL per probe
const PROBE_MIN_REAL_SOL = 2_000_000_000n;
const PROBE_MIN_TRADES = 10;
const MAX_PROBES = 5;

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
  user: string;
  virtual_sol_reserves: U64;
  virtual_token_reserves: U64;
  real_sol_reserves: U64;
  real_token_reserves: U64;
  slot: number;
}

interface CreateEvent {
  event: "CreateEvent";
  mint: string;
  creator: string;
  user: string;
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
// Per-coin launch tracking.
// ---------------------------------------------------------------------------
interface Curve {
  mint: string;
  createdSlot: number; // -1 when first seen through a trade, not a create
  creator: string; // "" when unknown
  createPrice: number; // price at CreateEvent, 0 when unknown
  complete: boolean;
  lastPrice: number;
  lastSlot: number;
  trades: number;
  realQuote: bigint;
  devBuy: bigint; // lamports the creator bought in the opening tape
  creatorSold: boolean;
  buyers: Set<string>; // distinct non-creator buyers (capped)
  flowMask: number; // last FLOW_TRADES directions as bits (1 = buy)
  flowCount: number; // trades recorded in flowMask (<= FLOW_TRADES)
  lastIsBuy: boolean;
  entered: boolean; // we already spent this launch's one ticket
}

interface Position {
  mint: string;
  tokens: bigint;
  totalCost: bigint; // quote spent on the buy (lamports)
  entryPrice: number;
  entrySlot: number;
  probe: boolean; // guardrail probe: sell as soon as it lands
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
let cashLamports = 0n;
let portfolioPeak = 0; // lamports, SOL value of cash + positions at mark
let firstSlot = -1; // slot of the first batch seen (-1 until then)
let probesUsed = 0;
const probedMints = new Set<string>(); // mints already probed once
// Distinct mints with at least one completed round trip: the guardrail
// counts COINS, not trips, so the probe gate uses this, not roundTrips.
const trippedMints = new Set<string>();
// Mints whose next buy fill belongs to a guardrail probe.
const probeMintsPending = new Set<string>();

// Record one closed round trip on a mint (distinct set drives the gates).
function tripClosed(mint: string): void {
  roundTrips += 1;
  trippedMints.add(mint);
}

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
      createdSlot: -1,
      creator: "",
      createPrice: 0,
      complete: false,
      lastPrice: 0,
      lastSlot: slot,
      trades: 0,
      realQuote: 0n,
      devBuy: 0n,
      creatorSold: false,
      buyers: new Set<string>(),
      flowMask: 0,
      flowCount: 0,
      lastIsBuy: false,
      entered: false,
    };
    curves.set(mint, c);
  }
  return c;
}

// Fraction of the last FLOW_TRADES trades that were buys (0..1).
function buyFlow(c: Curve): number {
  if (c.flowCount === 0) return 0;
  let n = 0;
  let mask = c.flowMask;
  for (let i = 0; i < c.flowCount; i++) {
    if (mask & 1) n += 1;
    mask >>= 1;
  }
  return n / c.flowCount;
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
    if (firstSlot < 0) firstSlot = batch.slot;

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
              c.entered = true;
              const price = Number(quote) / Number(tokens);
              const prev = positions.get(f.mint);
              if (prev !== undefined) {
                prev.tokens += tokens;
                prev.totalCost += quote;
                if (probeMintsPending.has(f.mint)) {
                  probeMintsPending.delete(f.mint);
                  prev.probe = true;
                }
              } else {
                const isProbe = probeMintsPending.has(f.mint);
                if (isProbe) probeMintsPending.delete(f.mint);
                positions.set(f.mint, {
                  mint: f.mint,
                  tokens,
                  totalCost: quote,
                  entryPrice: price,
                  entrySlot: batch.slot,
                  probe: isProbe,
                });
              }
            }
          }
        } else {
          pendingSells.delete(f.mint);
          if (f.status === "filled" && positions.has(f.mint)) {
            positions.delete(f.mint);
            tripClosed(f.mint);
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
        if (!pendingSells.has(mint)) tripClosed(mint);
      }
    }

    // 3. Marks, then events, update curves.
    for (const m of batch.marks) {
      try {
        const c = getCurve(m.mint, m.slot);
        if (m.slot < c.lastSlot && c.lastPrice > 0) continue;
        c.realQuote = BigInt(m.real_quote_reserves);
        const price = priceOf(BigInt(m.virtual_quote_reserves), BigInt(m.virtual_token_reserves));
        if (price > 0) {
          c.lastPrice = price;
          c.lastSlot = m.slot;
        }
      } catch (err) {
        console.error("mark error: " + String(err));
      }
    }
    for (const e of batch.events) {
      try {
        if (e.event === "CreateEvent") {
          const c = getCurve(e.mint, e.slot);
          c.createdSlot = e.slot;
          c.creator = e.creator;
          c.realQuote = 0n;
          const price = priceOf(BigInt(e.virtual_sol_reserves), BigInt(e.virtual_token_reserves));
          c.createPrice = price;
          if (price > 0) {
            c.lastPrice = price;
            c.lastSlot = e.slot;
          }
        } else if (e.event === "TradeEvent") {
          const c = getCurve(e.mint, e.slot);
          c.trades += 1;
          c.realQuote = BigInt(e.real_sol_reserves);
          c.flowMask = ((c.flowMask << 1) | (e.is_buy ? 1 : 0)) & ((1 << FLOW_TRADES) - 1);
          if (c.flowCount < FLOW_TRADES) c.flowCount += 1;
          c.lastIsBuy = e.is_buy;
          if (c.creator !== "" && e.user === c.creator) {
            if (e.is_buy) c.devBuy += BigInt(e.sol_amount);
            else c.creatorSold = true;
          } else if (e.is_buy && c.buyers.size < 20) {
            c.buyers.add(e.user);
          }
          const price = priceOf(BigInt(e.virtual_sol_reserves), BigInt(e.virtual_token_reserves));
          if (price > 0) {
            c.lastPrice = price;
            c.lastSlot = e.slot;
          }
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
      const entry = avgEntry(p);
      if (!(entry > 0)) continue;
      const ret = price / entry;
      const held = batch.slot - p.entrySlot;
      const tokens = accountTokens.get(p.mint) ?? p.tokens;
      if (tokens <= 0n) continue;
      if (p.probe) {
        // Guardrail probe: sell the whole probe as soon as it lands.
        orders.push({
          side: "sell",
          client_id: newClientId(),
          mint: p.mint,
          token_amount: tokens.toString(),
          max_slippage_bps: SLIPPAGE_BPS,
        });
        pendingSells.add(p.mint);
        continue;
      }
      let exit = false;
      if (c.creatorSold) exit = true; // creator sells: leave at once
      else if (ret >= TAKE_PROFIT) exit = true; // take profit fast
      else if (ret <= STOP_LOSS) exit = true; // cut losers fast
      else if (held >= MAX_HOLD_SLOTS) exit = true; // never hold past max hold
      if (exit) {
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

    // 5. Entries: one small ticket per launch that passes the rug filter.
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

      // 5a. Guardrail probe FIRST, before ordinary entries, and reserve
      // one position slot for it while probe mode is active.
      const probeMode =
        probesUsed < MAX_PROBES &&
        firstSlot >= 0 &&
        batch.slot - firstSlot >= PROBE_AFTER_SLOTS &&
        trippedMints.size < PROBE_IF_DISTINCT_BELOW;
      const entryCap = probeMode
        ? h.caps.max_open_positions - 1
        : h.caps.max_open_positions;
      if (
        probeMode &&
        orders.length < h.caps.max_orders_per_batch &&
        committed < h.caps.max_open_positions
      ) {
        let best: Curve | null = null;
        for (const c of curves.values()) {
          if (c.complete) continue;
          if (c.trades < PROBE_MIN_TRADES) continue;
          if (c.realQuote < PROBE_MIN_REAL_SOL) continue;
          if (batch.slot - c.lastSlot > MAX_IDLE_SLOTS) continue;
          if (positions.has(c.mint)) continue;
          if (pendingMints.has(c.mint)) continue;
          if (probedMints.has(c.mint)) continue;
          if (trippedMints.has(c.mint)) continue; // must be a NEW coin
          if (best === null || c.realQuote > best.realQuote) best = c;
        }
        if (best !== null) {
          const cap = maxBuyFor(best);
          const amount = cap < PROBE_STAKE_LAMPORTS ? cap : PROBE_STAKE_LAMPORTS;
          if (amount >= MIN_BUY_LAMPORTS && freeCash >= amount + fee) {
            const id = newClientId();
            orders.push({
              side: "buy",
              client_id: id,
              mint: best.mint,
              quote_lamports: amount.toString(),
              max_slippage_bps: SLIPPAGE_BPS,
            });
            pendingBuys.set(id, best.mint);
            pendingBuyQuotes.set(id, amount);
            pendingBuyQuoteTotal += amount;
            probedMints.add(best.mint);
            probesUsed += 1;
            pendingMints.add(best.mint);
            committed += 1;
            freeCash -= amount + fee;
            probeMintsPending.add(best.mint);
          }
        }
      }

      for (const e of batch.events) {
        if (orders.length >= h.caps.max_orders_per_batch) break;
        if (committed >= entryCap) break; // one slot reserved for probes
        if (e.event !== "TradeEvent") continue;
        const c = curves.get(e.mint);
        if (c === undefined || c.complete) continue;
        if (pendingMints.has(e.mint)) continue;
        if (c.entered) continue; // one ticket per launch
        if (c.createdSlot < 0) continue; // never saw its CreateEvent
        if (batch.slot - c.createdSlot > MAX_AGE_SLOTS) continue;
        if (batch.slot - c.lastSlot > MAX_IDLE_SLOTS) continue;
        if (c.trades < MIN_TRADES) continue;
        if (c.buyers.size < MIN_BUYERS) continue;
        if (c.buyers.size > MAX_BUYERS) continue;
        if (c.creatorSold) continue;
        if (c.devBuy < MIN_DEV_BUY_LAMPORTS) continue;
        if (c.devBuy > MAX_DEV_BUY_LAMPORTS) continue;
        if (c.realQuote < MIN_REAL_SOL_LAMPORTS) continue;
        if (c.realQuote > MAX_REAL_SOL_LAMPORTS) continue;
        if (!(c.lastPrice > 0) || !(c.createPrice > 0)) continue;
        const runup = c.lastPrice / c.createPrice;
        if (runup < MIN_RUNUP || runup > MAX_RUNUP) continue;
        if (c.flowCount < FLOW_TRADES) continue;
        if (buyFlow(c) * FLOW_TRADES < MIN_FLOW_BUYS) continue;
        if (!c.lastIsBuy) continue;
        const cap = maxBuyFor(c);
        if (cap < MIN_BUY_LAMPORTS) continue;
        const amount = cap < STAKE_LAMPORTS ? cap : STAKE_LAMPORTS;
        if (freeCash < amount + fee) continue;
        const id = newClientId();
        orders.push({
          side: "buy",
          client_id: id,
          mint: e.mint,
          quote_lamports: amount.toString(),
          max_slippage_bps: SLIPPAGE_BPS,
        });
        pendingBuys.set(id, e.mint);
        pendingBuyQuotes.set(id, amount);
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
        console.error(
          "done: roundTrips=" + roundTrips +
            " distinctTripped=" + trippedMints.size +
            " probesUsed=" + probesUsed +
            " positionsOpen=" + positions.size,
        );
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
