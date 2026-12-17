// Pump.fun 6h paper-trading bot (agent-fun/replay/v2).
//
// Ladder/pyramid design built around two lessons: do not truncate the
// right tail, and stay profitable if fees were twice as high. Entries
// are therefore selective and sized in steps, while exits bank only
// small slices and let the rest run behind a wide trailing stop.
//
// - Momentum lane: a mature curve (created 700+ slots ago) whose last
//   50 slots show reserve-weighted demand - net inflow at least
//   3.5 SOL and at least 30% of its real reserve (3-45 SOL), 10+ buys
//   from 10+ wallets, no wallet over 45% of buy flow, price up
//   8%-100% over the window and within 4% of the window high, and
//   newer-half inflow at least the older half's. The strict inflow
//   bar is the fee-robustness filter: a signal that clear pays its
//   round-trip fees many times over. First buy 0.15 SOL; pyramids of
//   0.35 SOL, at least 100 slots apart, only while price is 5%+ above
//   the last buy and net flow stays above 0.6 SOL, up to a 2.8 SOL
//   stake. False starts stay cheap, runners get size.
// - Door lane: real reserve at least 58 SOL (completion near) with
//   net inflow at least 3.5 SOL; first buy 0.35 SOL, same stake cap,
//   held through the time exit so the replay closes it at completion.
// - Probe lane: a 0.025 SOL round trip on a liquid mature curve every
//   300+ slots until 26 distinct coins are banked, so the 20-coin
//   guardrail (0.01 SOL round trip on 20+ coins, drawdown at most
//   50%) is met early even if the main lanes stay quiet.
//
// Exits keep the tail: bank 25% at +60% and 25% of the rest at +180%,
// then a 30% trailing stop off the peak value ratio once up 30%, a
// -12% stop, a fade exit on heavy net outflow, and a slow time exit.
// Nothing forces a full sale into strength. Exposure is capped at
// 5.5 of the 10 SOL capital, at most 3 main positions, one new main
// entry per 6000 slots, and entries stop if equity falls 25% from
// its peak. Deterministic: fixed parameters, no clock, no RNG.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1e9;
const WINDOW = 50;
const MIN_AGE = 700;
const MAX_MAIN = 3;
const MAX_EXPOSURE_SOL = 5.5;
const PROBE_SOL = 0.025;
const PROBE_TARGET = 26; // guardrail is 20; bank a margin above it
const PROBE_GAP_SLOTS = 300;
const BUY_SLIP_BPS = 2000;
const SELL_SLIP_BPS = 10000;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  firstSeen: number;
  trades: Trade[];
  entries: number;
  cooldownUntil: number;
}

interface Held {
  entrySlot: number;
  stakeCap: number;
  lastBuyPrice: number;
  peakRatio: number;
  banked: number;
  lastAddSlot: number;
  door: boolean;
  probe: boolean;
}

const tapes = new Map<string, Tape>();
const held = new Map<string, Held>();
const boughtCoins = new Set<string>();
const roundTripCoins = new Set<string>();
let lastProbeSlot = -1e12;
let lastEntrySlot = -1e12;
let peakEquity = 0;

function tapeOf(mint: string, slot: number): Tape {
  let tape = tapes.get(mint);
  if (tape === undefined) {
    tape = { created: null, firstSeen: slot, trades: [], entries: 0, cooldownUntil: -1 };
    tapes.set(mint, tape);
  }
  return tape;
}

interface Stats {
  net: number;
  buys: number;
  buyers: number;
  maxBuyerShare: number;
  priceUp: number;
  nearHigh: number;
  accelOk: boolean;
}

function stats(tape: Tape, slot: number, price: number): Stats | null {
  const from = slot - WINDOW;
  let net = 0;
  let buySol = 0;
  let buys = 0;
  let older = 0;
  let newer = 0;
  let firstPrice = 0;
  let high = 0;
  const byBuyer = new Map<string, number>();
  for (const t of tape.trades) {
    if (t.slot < from) {
      firstPrice = t.price;
      continue;
    }
    if (firstPrice === 0) firstPrice = t.price;
    if (t.price > high) high = t.price;
    const signed = t.buy ? t.sol : -t.sol;
    net += signed;
    if (t.slot < slot - WINDOW / 2) older += signed;
    else newer += signed;
    if (t.buy) {
      buys++;
      buySol += t.sol;
      byBuyer.set(t.user, (byBuyer.get(t.user) ?? 0) + t.sol);
    }
  }
  if (firstPrice === 0 || high === 0) return null;
  let maxBuyer = 0;
  for (const v of byBuyer.values()) if (v > maxBuyer) maxBuyer = v;
  return {
    net,
    buys,
    buyers: byBuyer.size,
    maxBuyerShare: buySol > 0 ? maxBuyer / buySol : 1,
    priceUp: price / firstPrice - 1,
    nearHigh: price / high,
    accelOk: newer >= older,
  };
}

await runBot({
  onBatch(state, batch) {
    const orders: OrderInput[] = [];
    const slot = batch.slot;
    const touched = new Set<string>();

    for (const e of batch.events) {
      touched.add(e.mint);
      const tape = tapeOf(e.mint, slot);
      if (e.event === 'CreateEvent') {
        tape.created = e.slot;
      } else if (e.event === 'TradeEvent') {
        const vt = Number(e.virtual_token_reserves);
        const vq = Number(e.virtual_quote_reserves);
        tape.trades.push({
          slot: e.slot,
          buy: e.is_buy,
          sol: Number(e.quote_amount) / SOL,
          user: e.user,
          price: vt > 0 ? vq / vt : 0,
        });
        if (tape.trades.length > 600) tape.trades.splice(0, tape.trades.length - 600);
      }
    }
    for (const mark of batch.marks) touched.add(mark.mint);

    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      if (fill.side === 'buy' && Number(fill.quote_lamports) >= 0.01 * SOL) {
        boughtCoins.add(fill.mint);
      }
      if (fill.side === 'sell' && boughtCoins.has(fill.mint)) {
        roundTripCoins.add(fill.mint);
      }
    }

    // Drop held records the account no longer holds, with a grace
    // window for fill latency after the buy is sent.
    for (const [mint, h] of [...held.entries()]) {
      if (!state.positions.has(mint) && slot - h.entrySlot > 30) {
        const tape = tapes.get(mint);
        if (tape !== undefined) tape.cooldownUntil = slot + 250;
        held.delete(mint);
      }
    }

    const pendingMints = new Set<string>();
    const pendingSells = new Set<string>();
    let pendingBuySol = 0;
    for (const p of state.pending.values()) {
      pendingMints.add(p.order.mint);
      if (p.order.side === 'sell') pendingSells.add(p.order.mint);
      else pendingBuySol += Number(p.order.quote_lamports) / SOL;
    }

    const priceOf = (mint: string): number => {
      const curve = state.curves.get(mint);
      if (curve === undefined) return 0;
      const vt = Number(curve.virtual_token_reserves);
      return vt > 0 ? Number(curve.virtual_quote_reserves) / vt : 0;
    };
    const reserveOf = (mint: string): number => {
      const curve = state.curves.get(mint);
      return curve === undefined ? 0 : Number(curve.real_quote_reserves) / SOL;
    };
    const valueOf = (mint: string): number => {
      const curve = state.curves.get(mint);
      const pos = state.positions.get(mint);
      if (curve === undefined || pos === undefined) return 0;
      const vt = Number(curve.virtual_token_reserves);
      const tokens = Number(pos.token_amount);
      if (vt + tokens <= 0) return 0;
      return (Number(curve.virtual_quote_reserves) / SOL) * (tokens / (vt + tokens)) * 0.9875;
    };

    let equity = Number(state.cash) / SOL;
    let exposure = pendingBuySol;
    for (const [mint, pos] of state.positions) {
      equity += valueOf(mint);
      exposure += Number(pos.cost_lamports) / SOL;
    }
    if (equity > peakEquity) peakEquity = equity;
    const entriesOpen = peakEquity === 0 || equity >= peakEquity * 0.75;

    let free = state.freeCashLamports();
    const tx = state.txFeeLamports();
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const buy = (mint: string, solAmount: number): boolean => {
      if (orders.length >= maxOrders) return false;
      const cap = state.maxBuyLamports(mint);
      let amount = BigInt(Math.floor(solAmount * SOL));
      if (amount > cap) amount = cap;
      if (amount < BigInt(Math.floor(0.01 * SOL))) return false;
      if (free < amount + tx) return false;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIP_BPS });
      free -= amount + tx;
      exposure += Number(amount) / SOL;
      return true;
    };
    const sell = (mint: string, fraction: number): boolean => {
      if (orders.length >= maxOrders || pendingSells.has(mint)) return false;
      const pos = state.positions.get(mint);
      if (pos === undefined || pos.token_amount === 0n) return false;
      let qty = (pos.token_amount * BigInt(Math.floor(fraction * 1000))) / 1000n;
      if (fraction >= 1) qty = pos.token_amount;
      if (qty === 0n) return false;
      if (free < tx) return false;
      orders.push({ side: 'sell', mint, token_amount: qty, max_slippage_bps: SELL_SLIP_BPS });
      free -= tx;
      pendingSells.add(mint);
      return true;
    };

    // Exits and pyramid adds for held positions that moved this batch.
    for (const [mint, h] of held) {
      const pos = state.positions.get(mint);
      if (pos === undefined) continue;
      if (h.probe) {
        if (sell(mint, 1)) held.delete(mint);
        continue;
      }
      if (!touched.has(mint)) continue;
      const cost = Number(pos.cost_lamports) / SOL;
      const value = valueOf(mint);
      const ratio = cost > 0 ? value / cost : 1;
      if (ratio > h.peakRatio) h.peakRatio = ratio;
      const tape = tapes.get(mint);
      const st = tape === undefined ? null : stats(tape, slot, priceOf(mint));
      const reserve = reserveOf(mint);

      // Bank small slices only; the remainder keeps the right tail.
      if (ratio >= 2.8 && h.banked < 2) {
        if (sell(mint, 0.25)) h.banked = 2;
        continue;
      }
      if (ratio >= 1.6 && h.banked < 1) {
        if (sell(mint, 0.25)) h.banked = 1;
        continue;
      }
      const stop = ratio <= 0.88;
      const trail = h.peakRatio >= 1.3 && ratio <= h.peakRatio * 0.7;
      const fade = st !== null && st.net < -1.5 && ratio < 1.4;
      const aged = slot - h.entrySlot > 1500 && ratio < 1.15 && !h.door;
      const ancient = slot - h.entrySlot > 5000 && reserve < 70;
      if (stop || trail || fade || aged || ancient) {
        if (sell(mint, 1)) held.delete(mint);
        continue;
      }
      if (
        entriesOpen &&
        !pendingMints.has(mint) &&
        cost < h.stakeCap &&
        exposure < MAX_EXPOSURE_SOL &&
        slot - h.lastAddSlot >= 100 &&
        priceOf(mint) >= h.lastBuyPrice * 1.05 &&
        st !== null &&
        st.net > 0.6
      ) {
        const add = Math.min(0.35, h.stakeCap - cost, MAX_EXPOSURE_SOL - exposure);
        if (add >= 0.04 && buy(mint, add)) {
          h.lastBuyPrice = priceOf(mint);
          h.lastAddSlot = slot;
          pendingMints.add(mint);
        }
      }
    }

    // New main entries from this batch's traded mints.
    const mainCount = [...held.values()].filter((h) => !h.probe).length;
    if (entriesOpen && mainCount < MAX_MAIN && exposure < MAX_EXPOSURE_SOL && slot - lastEntrySlot >= 6000) {
      interface Candidate {
        mint: string;
        score: number;
        initial: number;
        stakeCap: number;
        door: boolean;
      }
      const candidates: Candidate[] = [];
      for (const mint of touched) {
        if (held.has(mint) || pendingMints.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const tape = tapes.get(mint);
        if (tape === undefined || tape.entries >= 1 || slot < tape.cooldownUntil) continue;
        if (tape.created === null) continue;
        if (slot - tape.created < MIN_AGE) continue;
        const reserve = reserveOf(mint);
        const price = priceOf(mint);
        if (price <= 0) continue;
        const st = stats(tape, slot, price);
        if (st === null) continue;
        const door = reserve >= 58 && st.net >= 3.5 && st.nearHigh >= 0.96 && st.buys >= 8 && st.buyers >= 8;
        const momentum =
          reserve >= 3 &&
          reserve <= 45 &&
          st.net >= Math.max(3.5, reserve * 0.3) &&
          st.buys >= 10 &&
          st.buyers >= 10 &&
          st.maxBuyerShare <= 0.45 &&
          st.priceUp >= 0.08 &&
          st.priceUp <= 1.0 &&
          st.nearHigh >= 0.96 &&
          st.accelOk;
        if (door) candidates.push({ mint, score: st.net + 2, initial: 0.35, stakeCap: 2.8, door: true });
        else if (momentum) candidates.push({ mint, score: st.net, initial: 0.15, stakeCap: 2.8, door: false });
      }
      candidates.sort((a, b) => b.score - a.score);
      let slotsLeft = Math.min(MAX_MAIN - mainCount, state.hello.caps.max_open_positions - state.committedPositionCount());
      for (const cand of candidates) {
        if (slotsLeft <= 0 || exposure >= MAX_EXPOSURE_SOL) break;
        if (buy(cand.mint, cand.initial)) {
          const tape = tapes.get(cand.mint);
          if (tape !== undefined) tape.entries++;
          held.set(cand.mint, {
            entrySlot: slot,
            stakeCap: cand.stakeCap,
            lastBuyPrice: priceOf(cand.mint),
            peakRatio: 1,
            banked: 0,
            lastAddSlot: slot,
            door: cand.door,
            probe: false,
          });
          pendingMints.add(cand.mint);
          lastEntrySlot = slot;
          slotsLeft--;
        }
      }
    }

    // Probe lane: keep the distinct-coins guardrail on pace.
    const probeInFlight = [...held.values()].some((h) => h.probe);
    if (
      roundTripCoins.size < PROBE_TARGET &&
      !probeInFlight &&
      slot - lastProbeSlot > PROBE_GAP_SLOTS &&
      state.committedPositionCount() < state.hello.caps.max_open_positions &&
      orders.length < maxOrders
    ) {
      for (const mint of touched) {
        if (held.has(mint) || pendingMints.has(mint) || boughtCoins.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const tape = tapes.get(mint);
        if (tape === undefined) continue;
        const age = slot - (tape.created ?? tape.firstSeen);
        if (age < 1000 || reserveOf(mint) < 8) continue;
        if (buy(mint, PROBE_SOL)) {
          held.set(mint, {
            entrySlot: slot,
            stakeCap: PROBE_SOL,
            lastBuyPrice: priceOf(mint),
            peakRatio: 1,
            banked: 0,
            lastAddSlot: slot,
            door: false,
            probe: true,
          });
          lastProbeSlot = slot;
          pendingMints.add(mint);
        }
        break;
      }
    }

    return orders;
  },
});
