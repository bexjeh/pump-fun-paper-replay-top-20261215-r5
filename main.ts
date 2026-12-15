// Dip-bounce recycler for the pump.fun paper replay (hello / batch / orders).
// A coin that fell to half-to-seventy percent of its trailing peak and has
// started bouncing with buy flow gets a small probe buy; winners are then
// scaled toward an equity-linked target with one add per batch, and every
// position leaves on take-profit, stop, trailing give-back, stall or age.
import { createInterface } from "node:readline";

const LAMPORTS = 1_000_000_000;
const WINDOW_SLOTS = 1500;
const DIP_FLOOR = 0.5;
const DIP_CEIL = 0.7;
const BOUNCE_MIN = 1.05;
const MIN_REAL_SOL = 13;
const PROBE_SOL = 0.2;
const MAX_POSITIONS = 5;
const CASH_KEEP_SOL = 0.02;
const COOLDOWN_SLOTS = 600;
const TARGET_FRACTION = 0.41;
const TARGET_MIN_SOL = 1.2;
const TARGET_MAX_SOL = 20;
const ADD_MIN_GAIN = -0.1;
const TAKE_PROFIT = 0.2;
const STOP_GAIN = -0.12;
const TRAIL_ARM = 0.2;
const TRAIL_DROP = 0.12;
const STALL_SLOTS = 175;
const STALL_GAIN = 0.1;
const MAX_HOLD_SLOTS = 1200;
const HAIRCUT = 0.9875;
const CAP_FRACTION = 0.99;

type Reserves = { vQuote: number; vToken: number; realQuote: number };
type MintWatch = {
  ticks: { slot: number; price: number }[];
  flow: { buy: boolean; sol: number }[];
  reserves: Reserves | null;
  lastSellSlot: number;
};
type Holding = {
  mint: string;
  tokens: number;
  costSol: number;
  bornSlot: number;
  bestGain: number;
  bestSlot: number;
  leaving: boolean;
};
type Pending = { mint: string; side: string; quoteSol: number };

const watches = new Map<string, MintWatch>();
const holdings = new Map<string, Holding>();
const pending = new Map<string, Pending>();
let orderCapPerBatch = 8;
let orderBpsOfReal = 100;
let txFeeSol = 0.000005;
let orderCounter = 0;

function watchFor(mint: string): MintWatch {
  let w = watches.get(mint);
  if (!w) {
    w = { ticks: [], flow: [], reserves: null, lastSellSlot: -1_000_000 };
    watches.set(mint, w);
  }
  return w;
}

function liquidationSol(h: Holding): number | null {
  const r = watches.get(h.mint)?.reserves;
  if (!r || h.tokens <= 0 || r.vToken <= 0) return null;
  const curveOut = (h.tokens * r.vQuote) / (r.vToken + h.tokens);
  return (Math.min(r.realQuote, curveOut) * HAIRCUT) / LAMPORTS;
}

function gainOf(h: Holding): number | null {
  const liq = liquidationSol(h);
  if (liq === null || h.costSol <= 0) return null;
  return liq / h.costSol - 1;
}

function perOrderCapSol(mint: string): number {
  const r = watches.get(mint)?.reserves;
  if (!r) return 0;
  return CAP_FRACTION * (r.realQuote / LAMPORTS) * (orderBpsOfReal / 10_000);
}

function hasPending(mint: string, side: string): boolean {
  for (const p of pending.values()) if (p.mint === mint && p.side === side) return true;
  return false;
}

function dipSignal(w: MintWatch, slot: number): number {
  const cutoff = slot - WINDOW_SLOTS;
  while (w.ticks.length && w.ticks[0].slot < cutoff) w.ticks.shift();
  if (w.ticks.length < 8 || !w.reserves) return -1;
  if (w.reserves.realQuote / LAMPORTS < MIN_REAL_SOL) return -1;
  let peakIdx = 0;
  for (let i = 1; i < w.ticks.length; i++) {
    if (w.ticks[i].price > w.ticks[peakIdx].price) peakIdx = i;
  }
  const peak = w.ticks[peakIdx].price;
  let low = Infinity;
  for (let i = peakIdx; i < w.ticks.length; i++) low = Math.min(low, w.ticks[i].price);
  const cur = w.ticks[w.ticks.length - 1].price;
  if (!(peak > 0) || !(low > 0)) return -1;
  const lowRatio = low / peak;
  const curRatio = cur / peak;
  if (lowRatio < DIP_FLOOR || lowRatio > DIP_CEIL) return -1;
  if (curRatio < DIP_FLOOR || curRatio > DIP_CEIL) return -1;
  if (cur < low * BOUNCE_MIN) return -1;
  const recent = w.flow.slice(-6);
  if (recent.length < 6) return -1;
  const buys = recent.filter((f) => f.buy).length;
  const net = recent.reduce((acc, f) => acc + (f.buy ? f.sol : -f.sol), 0);
  if (buys < 3 || net < 0 || !recent[recent.length - 1].buy) return -1;
  return cur / low;
}

function handleBatch(msg: any): any[] {
  const slot: number = msg.slot;
  const orders: any[] = [];
  const usedThisBatch = new Set<string>();

  for (const fill of msg.fills ?? []) {
    const p = pending.get(fill.client_id);
    if (p) pending.delete(fill.client_id);
    if (fill.side === "sell") {
      const h = holdings.get(fill.mint);
      if (fill.status === "filled") {
        watchFor(fill.mint).lastSellSlot = fill.slot ?? slot;
        // A filled exit can still leave a remainder behind when a queued
        // add landed after the sell was sized; clearing the flag lets the
        // remainder be sold instead of stranding the position slot.
        if (h) h.leaving = false;
      } else if (h) {
        h.leaving = false;
      }
    }
  }

  for (const mark of msg.marks ?? []) {
    const w = watchFor(mark.mint);
    w.reserves = {
      vQuote: Number(mark.virtual_quote_reserves),
      vToken: Number(mark.virtual_token_reserves),
      realQuote: Number(mark.real_quote_reserves),
    };
  }

  const tradedNow = new Set<string>();
  for (const ev of msg.events ?? []) {
    if (ev.event !== "TradeEvent") continue;
    const w = watchFor(ev.mint);
    const vSol = Number(ev.virtual_sol_reserves);
    const vTok = Number(ev.virtual_token_reserves);
    w.reserves = { vQuote: vSol, vToken: vTok, realQuote: Number(ev.real_sol_reserves) };
    if (vTok > 0 && vSol > 0) w.ticks.push({ slot, price: vSol / vTok });
    w.flow.push({ buy: !!ev.is_buy, sol: Number(ev.sol_amount) / LAMPORTS });
    if (w.flow.length > 40) w.flow.splice(0, w.flow.length - 40);
    tradedNow.add(ev.mint);
  }

  for (const mark of msg.marks ?? []) {
    watchFor(mark.mint).reserves = {
      vQuote: Number(mark.virtual_quote_reserves),
      vToken: Number(mark.virtual_token_reserves),
      realQuote: Number(mark.real_quote_reserves),
    };
  }

  const cashSol = Number(msg.account?.cash_lamports ?? 0) / LAMPORTS;
  const seen = new Set<string>();
  for (const pos of msg.account?.positions ?? []) {
    seen.add(pos.mint);
    const tokens = Number(pos.token_amount);
    const costSol = Number(pos.cost_lamports) / LAMPORTS;
    const existing = holdings.get(pos.mint);
    if (existing) {
      existing.tokens = tokens;
      existing.costSol = costSol;
    } else {
      holdings.set(pos.mint, {
        mint: pos.mint, tokens, costSol,
        bornSlot: slot, bestGain: -Infinity, bestSlot: slot, leaving: false,
      });
    }
  }
  for (const mint of [...holdings.keys()]) {
    if (!seen.has(mint) && !hasPending(mint, "buy")) holdings.delete(mint);
  }

  for (const h of holdings.values()) {
    const g = gainOf(h);
    if (g !== null && g > h.bestGain) {
      h.bestGain = g;
      h.bestSlot = slot;
    }
  }

  let budget = cashSol - CASH_KEEP_SOL;
  const room = () => orders.length < orderCapPerBatch;
  const place = (order: any, quoteSol: number) => {
    orderCounter += 1;
    order.client_id = "g" + orderCounter;
    orders.push(order);
    usedThisBatch.add(order.mint);
    pending.set(order.client_id, { mint: order.mint, side: order.side, quoteSol });
    budget -= quoteSol + txFeeSol;
  };

  for (const h of [...holdings.values()]) {
    if (!room()) break;
    if (h.leaving || hasPending(h.mint, "sell") || usedThisBatch.has(h.mint)) continue;
    const g = gainOf(h);
    if (g === null) continue;
    const held = slot - h.bornSlot;
    const stalled = slot - h.bestSlot >= STALL_SLOTS && g > STALL_GAIN && held >= STALL_SLOTS;
    const trailed = h.bestGain >= TRAIL_ARM && g <= h.bestGain - TRAIL_DROP;
    if (g >= TAKE_PROFIT || g <= STOP_GAIN || trailed || stalled || held >= MAX_HOLD_SLOTS) {
      h.leaving = true;
      place(
        { side: "sell", mint: h.mint, token_amount: String(Math.floor(h.tokens)), max_slippage_bps: 3000 },
        0,
      );
    }
  }

  const openCount = holdings.size + [...pending.values()].filter(
    (p) => p.side === "buy" && !holdings.has(p.mint),
  ).length;
  let slotsFree = MAX_POSITIONS - openCount;
  if (slotsFree > 0) {
    const candidates: { mint: string; score: number }[] = [];
    for (const mint of tradedNow) {
      if (holdings.has(mint) || hasPending(mint, "buy") || usedThisBatch.has(mint)) continue;
      const w = watchFor(mint);
      if (slot - w.lastSellSlot < COOLDOWN_SLOTS) continue;
      const score = dipSignal(w, slot);
      if (score > 0) candidates.push({ mint, score });
    }
    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    for (const c of candidates) {
      if (!room() || slotsFree <= 0) break;
      const stake = Math.min(PROBE_SOL, perOrderCapSol(c.mint));
      if (stake <= 0 || budget < stake + txFeeSol) continue;
      place(
        { side: "buy", mint: c.mint, quote_lamports: String(Math.floor(stake * LAMPORTS)), max_slippage_bps: 500 },
        stake,
      );
      slotsFree -= 1;
    }
  }

  let equity = cashSol;
  for (const h of holdings.values()) equity += h.costSol;
  const target = Math.min(TARGET_MAX_SOL, Math.max(TARGET_MIN_SOL, TARGET_FRACTION * equity));
  const addQueue = [...holdings.values()];
  for (const h of addQueue) {
    if (!room()) break;
    if (h.leaving || hasPending(h.mint, "sell") || usedThisBatch.has(h.mint)) continue;
    const g = gainOf(h);
    if (g === null || g < ADD_MIN_GAIN) continue;
    const committed = h.costSol;
    const amount = Math.min(perOrderCapSol(h.mint), target - committed, budget - txFeeSol);
    if (amount < 0.001) continue;
    place(
      { side: "buy", mint: h.mint, quote_lamports: String(Math.floor(amount * LAMPORTS)), max_slippage_bps: 10000 },
      amount,
    );
  }

  return orders;
}

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg: any;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (msg.type === "hello") {
    orderCapPerBatch = msg.caps?.max_orders_per_batch ?? orderCapPerBatch;
    orderBpsOfReal = msg.caps?.max_order_bps_of_real_reserve ?? orderBpsOfReal;
    const baseFee = Number(msg.fees?.base_fee_lamports ?? 5000);
    const prioFee = Number(msg.fees?.priority_fee_lamports ?? 0);
    txFeeSol = (baseFee + prioFee) / LAMPORTS;
    return;
  }
  if (msg.type === "batch") {
    const orders = handleBatch(msg);
    process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
  }
});
