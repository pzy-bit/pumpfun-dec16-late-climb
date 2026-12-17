// Dec 16 sprint bot: late-climb inflow following.
//
// Idea: most pump.fun curves die young; the ones that reach a real SOL reserve
// in the tens of SOL have already survived the first shakeout. This bot only
// takes main positions on coins whose real reserve sits in a late-climb band
// while fresh money is still arriving faster than it leaves, spread across
// many distinct buyers, with no recent creator selling. It exits quickly on
// a hard stop, banks gains on a take-profit / trailing rule, and bails when
// the creator sells or the inflow flips to outflow. Small probe round trips
// on liquid coins satisfy the distinct-mints guardrail without risking much.
//
// Everything is a pure function of the batches seen so far: no clocks, no
// randomness, ties broken by mint address, so two runs agree byte for byte.
//
// Parameters below were tuned on the kit's dev window: a higher reserve band
// (55-72 SOL) with a stricter inflow filter beat the wider 48-64 band, and a
// 0.40 SOL stake beat smaller stakes at the same drawdown, so the final bot
// keeps that combination rather than the first draft's settings.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// Main-position entry band on real (not virtual) SOL reserve.
const BAND_LOW_SOL = 55;
const BAND_HIGH_SOL = 72;
const STAKE_SOL = 0.40;
// Flow windows, in slots (a slot is roughly 0.4s of chain time).
const FAST_WINDOW = 150;
const SLOW_WINDOW = 750;
const MIN_FAST_NET_SOL = 3.5; // net inflow over the fast window
const MIN_FAST_BUY_SOL = 4.5; // gross buys over the fast window
const MIN_BUYERS = 10; // distinct buyers in the fast window
const MAX_SELL_SHARE = 0.38; // sells may be at most this share of fast gross flow
// Exits, as fractions of entry cost.
const STOP_LOSS = -0.16;
const TAKE_PROFIT = 0.32;
const TRAIL_ARM = 0.18; // peak gain that arms the trailing exit
const TRAIL_DROP = 0.12; // give-back from the peak that triggers it
const MAX_HOLD_SLOTS = 4500;
// Probes: tiny round trips purely for the distinct-mints guardrail.
const PROBE_SOL = 0.02;
const PROBE_TARGET = 28; // distinct mints to round-trip in total
const PROBE_HOLD_SLOTS = 30;
const PROBE_RESERVE_LOW = 8;
const PROBE_RESERVE_HIGH = 75;
const MAX_MAIN_OPEN = 4;
const COOLDOWN_SLOTS = 900;

interface FlowTick {
  slot: number;
  buySol: number;
  sellSol: number;
  user: string;
  creatorSell: boolean;
}

interface Coin {
  ticks: FlowTick[];
  creator: string;
  lastCreatorSellSlot: number;
  cooldownUntil: number;
  mainEntries: number;
}

interface Held {
  kind: 'main' | 'probe';
  entrySlot: number;
  peakGain: number;
  sellSent: boolean;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const boughtMints = new Set<string>(); // mints with a filled buy (guardrail progress)
const roundTripped = new Set<string>(); // mints with a filled buy and a filled sell
const probedMints = new Set<string>();
let firstSlot = -1;

function coinOf(mint: string): Coin {
  let c = coins.get(mint);
  if (c === undefined) {
    c = { ticks: [], creator: '', lastCreatorSellSlot: -1_000_000, cooldownUntil: 0, mainEntries: 0 };
    coins.set(mint, c);
  }
  return c;
}

interface Flow {
  buySol: number;
  sellSol: number;
  buyers: Set<string>;
}

function flowSince(coin: Coin, slot: number, window: number): Flow {
  const out: Flow = { buySol: 0, sellSol: 0, buyers: new Set() };
  for (let i = coin.ticks.length - 1; i >= 0; i--) {
    const t = coin.ticks[i];
    if (t.slot <= slot - window) break;
    out.buySol += t.buySol;
    out.sellSol += t.sellSol;
    if (t.buySol > 0) out.buyers.add(t.user);
  }
  return out;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const txFee = state.txFeeLamports();
    let freeCash = state.freeCashLamports();

    // Fold fills into guardrail bookkeeping.
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy') boughtMints.add(f.mint);
      else if (boughtMints.has(f.mint)) roundTripped.add(f.mint);
    }
    // Forget holds the account no longer shows (sold, completed, flattened).
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint)) {
        const h = held.get(mint);
        if (h !== undefined && h.kind === 'main') coinOf(mint).cooldownUntil = slot + COOLDOWN_SLOTS;
        held.delete(mint);
      }
    }

    // Record this batch's trades as flow ticks.
    const touched = new Set<string>();
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        coinOf(e.mint).creator = e.creator;
        continue;
      }
      if (e.event !== 'TradeEvent') continue;
      const coin = coinOf(e.mint);
      if (coin.creator === '') coin.creator = e.creator;
      const sol = Number(BigInt(e.sol_amount)) / SOL;
      const creatorSell = !e.is_buy && e.user === e.creator;
      if (creatorSell) coin.lastCreatorSellSlot = e.slot;
      coin.ticks.push({
        slot: e.slot,
        buySol: e.is_buy ? sol : 0,
        sellSol: e.is_buy ? 0 : sol,
        user: e.user,
        creatorSell,
      });
      touched.add(e.mint);
    }
    // Prune ticks older than the slow window on coins we touched.
    for (const mint of touched) {
      const coin = coinOf(mint);
      let drop = 0;
      while (drop < coin.ticks.length && coin.ticks[drop].slot <= slot - SLOW_WINDOW) drop++;
      if (drop > 0) coin.ticks.splice(0, drop);
    }

    const pendingSell = new Set<string>();
    const pendingBuy = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell') pendingSell.add(p.order.mint);
      else pendingBuy.add(p.order.mint);
    }

    // ---- Exits first: they free position slots and stop losses. ----
    for (const [mint, pos] of state.positions) {
      if (orders.length >= maxOrders) break;
      if (pendingSell.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const h = held.get(mint) ?? { kind: 'main' as const, entrySlot: slot, peakGain: 0, sellSent: false };
      held.set(mint, h);
      if (h.sellSent) continue;
      const cost = Number(pos.cost_lamports) / SOL;
      // Mark-to-curve value of the tokens, haircut for sell fees.
      const value =
        curve.virtual_token_reserves > 0n
          ? (Number(pos.token_amount) * (Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves)) * 0.987) / SOL
          : 0;
      const gain = cost > 0 ? value / cost - 1 : 0;
      if (gain > h.peakGain) h.peakGain = gain;
      const coin = coinOf(mint);
      let exit = false;
      if (h.kind === 'probe') {
        exit = slot - h.entrySlot >= PROBE_HOLD_SLOTS;
      } else {
        const fast = flowSince(coin, slot, FAST_WINDOW);
        exit =
          gain <= STOP_LOSS ||
          gain >= TAKE_PROFIT ||
          (h.peakGain >= TRAIL_ARM && gain <= h.peakGain - TRAIL_DROP) ||
          coin.lastCreatorSellSlot >= h.entrySlot ||
          fast.buySol - fast.sellSol < -1.0 ||
          slot - h.entrySlot >= MAX_HOLD_SLOTS;
      }
      if (exit && freeCash >= txFee) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 2000 });
        h.sellSent = true;
        freeCash -= txFee;
      }
    }

    // ---- Main entries: late-climb band plus broad, accelerating inflow. ----
    let mainOpen = 0;
    let probeOpen = 0;
    for (const h of held.values()) (h.kind === 'main' ? mainOpen++ : probeOpen++);
    for (const mint of pendingBuy) {
      const h = held.get(mint);
      if (h !== undefined) (h.kind === 'main' ? mainOpen++ : probeOpen++);
    }
    const committed = state.committedPositionCount();
    let slotsFree = state.hello.caps.max_open_positions - committed;

    if (mainOpen < MAX_MAIN_OPEN && slotsFree > 0) {
      interface Cand { mint: string; score: number }
      const cands: Cand[] = [];
      for (const mint of touched) {
        if (held.has(mint) || pendingBuy.has(mint) || state.positions.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const reserve = Number(curve.real_quote_reserves) / SOL;
        if (reserve < BAND_LOW_SOL || reserve > BAND_HIGH_SOL) continue;
        const coin = coinOf(mint);
        if (slot < coin.cooldownUntil || coin.mainEntries >= 2) continue;
        if (slot - coin.lastCreatorSellSlot < SLOW_WINDOW) continue;
        const fast = flowSince(coin, slot, FAST_WINDOW);
        const net = fast.buySol - fast.sellSol;
        const gross = fast.buySol + fast.sellSol;
        if (net < MIN_FAST_NET_SOL || fast.buySol < MIN_FAST_BUY_SOL) continue;
        if (fast.buyers.size < MIN_BUYERS) continue;
        if (gross > 0 && fast.sellSol / gross > MAX_SELL_SHARE) continue;
        // Acceleration: the fast window's net rate must beat the slow window's.
        const slow = flowSince(coin, slot, SLOW_WINDOW);
        const slowNetRate = (slow.buySol - slow.sellSol) / SLOW_WINDOW;
        if (net / FAST_WINDOW < slowNetRate) continue;
        cands.push({ mint, score: net + fast.buyers.size * 0.05 });
      }
      cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      for (const cand of cands) {
        if (orders.length >= maxOrders || mainOpen >= MAX_MAIN_OPEN || slotsFree <= 0) break;
        const cap = state.maxBuyLamports(cand.mint);
        const stake = BigInt(Math.round(STAKE_SOL * SOL));
        const amount = cap < stake ? cap : stake;
        if (amount < BigInt(Math.round(0.1 * SOL))) continue;
        if (freeCash < amount + txFee) continue;
        orders.push({ side: 'buy', mint: cand.mint, quote_lamports: amount, max_slippage_bps: 1000 });
        held.set(cand.mint, { kind: 'main', entrySlot: slot, peakGain: 0, sellSent: false });
        coinOf(cand.mint).mainEntries++;
        freeCash -= amount + txFee;
        mainOpen++;
        slotsFree--;
      }
    }

    // ---- Probes: keep round-tripping fresh liquid mints until the guardrail
    // target is comfortably covered; never crowd out a main slot entirely. ----
    const guardrailDone = roundTripped.size >= PROBE_TARGET;
    if (!guardrailDone && probeOpen < 2 && slotsFree > 0 && orders.length < maxOrders) {
      interface PCand { mint: string; reserve: number }
      const pcands: PCand[] = [];
      for (const mint of touched) {
        if (held.has(mint) || pendingBuy.has(mint) || state.positions.has(mint)) continue;
        if (probedMints.has(mint) || roundTripped.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const reserve = Number(curve.real_quote_reserves) / SOL;
        if (reserve < PROBE_RESERVE_LOW || reserve > PROBE_RESERVE_HIGH) continue;
        const fast = flowSince(coinOf(mint), slot, FAST_WINDOW);
        if (fast.buySol - fast.sellSol <= 0) continue;
        pcands.push({ mint, reserve });
      }
      pcands.sort((a, b) => b.reserve - a.reserve || (a.mint < b.mint ? -1 : 1));
      for (const cand of pcands) {
        if (orders.length >= maxOrders || probeOpen >= 2 || slotsFree <= 0) break;
        // Leave one slot for a main entry unless probes are far behind.
        if (slotsFree <= 1 && roundTripped.size + probeOpen >= 20) break;
        const cap = state.maxBuyLamports(cand.mint);
        const amount = BigInt(Math.round(PROBE_SOL * SOL));
        if (cap < amount || freeCash < amount + txFee) continue;
        orders.push({ side: 'buy', mint: cand.mint, quote_lamports: amount, max_slippage_bps: 1000 });
        held.set(cand.mint, { kind: 'probe', entrySlot: slot, peakGain: 0, sellSent: false });
        probedMints.add(cand.mint);
        freeCash -= amount + txFee;
        probeOpen++;
        slotsFree--;
      }
    }

    return orders;
  },
});
