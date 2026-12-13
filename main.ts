// Pump.fun 6h paper-replay bot (agent-fun/replay/v2), written from scratch.
//
// Protocol: the harness sends one JSON line per message on stdin — a hello
// (capital, caps, fees, latency), then one batch per slot (events, marks,
// fills, account), then done. For every batch we reply with exactly one
// JSON line on stdout: {type:"reply", seq, orders:[...]} echoing the
// batch seq. Orders decided on slot s fill around slot s + latency_slots,
// so every entry/exit below is priced off the latest reserves we have
// seen and protected with a max_slippage_bps bound.
//
// Strategy (paper money only, deterministic, no clock / no randomness):
// two very selective sleeves plus a guardrail pacer, tuned on the dev
// window by measuring each change (the first, looser version lost
// 0.27 SOL on dev: fees are ~1.25% per side, so marginal trades are
// a slow bleed and only overwhelming flow pays for its round trip).
// (1) "Survivor" coins: curves already thousands of slots old, still
// liquid (8+ SOL real reserves), buy-dominated recent window with a
// gentle rise. (2) Strict young momentum: buy share >= 92%, 15+
// distinct buyers, strong but not vertical momentum. (3) A pacer
// that buys minimum-size 0.011 SOL tickets only when the distinct-
// coin count falls behind the pace the 20-coin round-trip guardrail
// needs, choosing the fresh coin with the most buy-dominated, rising
// flow rather than merely the most liquid one, and sells ~60 slots
// later. Exits are mechanical and comparatively quick: take-profit
// +18%, stop-loss -12%, a trailing give-back once a trade has run
// +14%, a ~8-minute time stop, and a liquidity-collapse exit. Sell
// orders carry an 8% slippage bound so a collapsing curve fails the
// order instead of dumping into the crash; the exit retries next
// batch. Tickets are equal 0.15 SOL on both sleeves: neither sleeve
// showed an edge strong enough to justify concentrating size.

const SOL = 1_000_000_000n;

// ---- tunables -------------------------------------------------------------
const MAX_POSITIONS = 5; // hello caps.max_open_positions (also read live)
const MIN_TICKET_SOL = 0.011; // just above the 0.01 guardrail minimum
const WINDOW_SLOTS = 250; // recent-flow window (~100 seconds)
const TAKE_PROFIT = 0.18;
const STOP_LOSS = -0.12;
const TRAIL_ARM = 0.14; // trailing exit arms after +14%
const TRAIL_GIVEBACK = 0.08;
const MAX_HOLD_SLOTS = 1200; // ~8 minutes
const STALE_SLOTS = 600; // no trade for this long while held: leave
const BUY_SLIPPAGE_BPS = 700;
const SELL_SLIPPAGE_BPS = 800;
// Guardrail pacer: 20+ round trips of >=0.01 SOL in the final 6h.
// Aim for 28 distinct coins (buffer for failed/rejected fills), one
// per ~1500 slots, so the pace is met well inside the window.
const PACER_TARGET_COINS = 28;
const PACER_SLOTS_PER_COIN = 1500;
const FILLER_SOL = 0.011;
const FILLER_HOLD_SLOTS = 60;

interface Sleeve {
  name: string;
  ticketSol: number;
  realLo: number;
  realHi: number;
  minTrades: number;
  ageLo: number;
  ageHi: number;
  buyLo: number;
  buyHi: number;
  minShare: number;
  minBuyers: number;
  maxBuyers: number;
  momLo: number;
  momHi: number;
  maxFromFirst: number;
}

const SLEEVES: Sleeve[] = [
  {
    // Old, quiet, still-liquid survivors, buy-dominated and rising.
    name: 'survivor', ticketSol: 0.15, realLo: 8, realHi: 48,
    minTrades: 28, ageLo: 3500, ageHi: 60000, buyLo: 0.25, buyHi: 4.5,
    minShare: 0.70, minBuyers: 6, maxBuyers: 999, momLo: 0.0,
    momHi: 0.20, maxFromFirst: 14,
  },
  {
    // Young but only on overwhelming, broad-based buy flow: loosening
    // any of share/buyers/momentum turned this sleeve negative on dev.
    name: 'momentum', ticketSol: 0.15, realLo: 7, realHi: 50,
    minTrades: 16, ageLo: 30, ageHi: 3500, buyLo: 3.5, buyHi: 999,
    minShare: 0.92, minBuyers: 15, maxBuyers: 999, momLo: 0.15,
    momHi: 0.45, maxFromFirst: 4.5,
  },
];

// ---- per-coin state -------------------------------------------------------
interface FlowTick {
  slot: number;
  price: number;
  buySol: number;
  sellSol: number;
  buyer: string | null;
}

interface Coin {
  mint: string;
  createdSlot: number | null;
  firstPrice: number;
  price: number;
  realSol: number;
  trades: number;
  lastTradeSlot: number;
  complete: boolean;
  ticks: FlowTick[];
  attempted: boolean;
}

interface Holding {
  tokens: bigint;
  cost: bigint;
  entrySlot: number;
  peakRet: number;
  filler: boolean;
}

const coins = new Map<string, Coin>();
const holdings = new Map<string, Holding>();
const pendingBuy = new Set<string>();
const pendingSell = new Set<string>();
let cash = 0n;
let maxOpen = MAX_POSITIONS;
let maxOrderBps = 100;
let orderSeq = 0;
let firstSlot = -1;
let distinctAttempted = 0;
const fillerMints = new Set<string>();

function priceOf(vQuote: string, vToken: string): number {
  const q = Number(vQuote);
  const t = Number(vToken);
  return t > 0 ? q / t : 0;
}

function coinFor(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint,
      createdSlot: null,
      firstPrice: 0,
      price: 0,
      realSol: 0,
      trades: 0,
      lastTradeSlot: slot,
      complete: false,
      ticks: [],
      attempted: false,
    };
    coins.set(mint, c);
  }
  return c;
}

function applyEvent(e: any): void {
  if (e.event === 'CreateEvent') {
    const c = coinFor(e.mint, e.slot);
    c.createdSlot = e.slot;
    c.price = priceOf(e.virtual_quote_reserves, e.virtual_token_reserves);
    if (c.firstPrice === 0) c.firstPrice = c.price;
    c.realSol = 0;
  } else if (e.event === 'TradeEvent') {
    const c = coinFor(e.mint, e.slot);
    c.price = priceOf(e.virtual_quote_reserves, e.virtual_token_reserves);
    if (c.firstPrice === 0) c.firstPrice = c.price;
    c.realSol = Number(e.real_quote_reserves) / 1e9;
    c.trades += 1;
    c.lastTradeSlot = e.slot;
    const sol = Number(e.quote_amount ?? e.sol_amount) / 1e9;
    c.ticks.push({
      slot: e.slot,
      price: c.price,
      buySol: e.is_buy ? sol : 0,
      sellSol: e.is_buy ? 0 : sol,
      buyer: e.is_buy ? String(e.user) : null,
    });
    // Keep only a little more than the flow window.
    while (c.ticks.length > 0 && c.ticks[0].slot < e.slot - WINDOW_SLOTS * 2) c.ticks.shift();
    if (c.ticks.length > 400) c.ticks.splice(0, c.ticks.length - 400);
  } else if (e.event === 'CompleteEvent') {
    coinFor(e.mint, e.slot).complete = true;
  }
}

function applyBatch(batch: any): void {
  for (const f of batch.fills ?? []) {
    if (f.side === 'buy') {
      pendingBuy.delete(f.mint);
      if (f.status === 'filled' && !holdings.has(f.mint)) {
        holdings.set(f.mint, {
          tokens: BigInt(f.token_amount),
          cost: BigInt(f.quote_lamports),
          entrySlot: batch.slot,
          peakRet: 0,
          filler: fillerMints.has(f.mint),
        });
      }
    } else {
      pendingSell.delete(f.mint);
      if (f.status === 'filled') holdings.delete(f.mint);
    }
  }
  cash = BigInt(batch.account.cash_lamports);
  // Reconcile with the authoritative account: drop holdings we no longer
  // have (harness closes on completion / flatten), refresh amounts.
  const seen = new Set<string>();
  for (const p of batch.account.positions ?? []) {
    const tokens = BigInt(p.token_amount);
    if (tokens <= 0n) continue;
    seen.add(p.mint);
    const h = holdings.get(p.mint);
    if (h) {
      h.tokens = tokens;
      h.cost = BigInt(p.cost_lamports);
    } else {
      holdings.set(p.mint, {
        tokens,
        cost: BigInt(p.cost_lamports),
        entrySlot: batch.slot,
        peakRet: 0,
        filler: fillerMints.has(p.mint),
      });
    }
  }
  for (const mint of [...holdings.keys()]) {
    if (!seen.has(mint) && !pendingBuy.has(mint)) holdings.delete(mint);
  }
  for (const m of batch.marks ?? []) {
    const c = coinFor(m.mint, m.slot);
    const p = priceOf(m.virtual_quote_reserves, m.virtual_token_reserves);
    if (p > 0) c.price = p;
    c.realSol = Number(m.real_quote_reserves) / 1e9;
  }
  for (const e of batch.events ?? []) applyEvent(e);
}

// ---- exits ----------------------------------------------------------------
function exitOrders(slot: number): any[] {
  const orders: any[] = [];
  for (const [mint, h] of holdings) {
    if (pendingSell.has(mint) || h.tokens <= 0n) continue;
    const c = coins.get(mint);
    if (!c || c.complete || c.price <= 0) continue;
    const entryPrice = h.cost > 0n ? Number(h.cost) / Number(h.tokens) : 0;
    const ret = entryPrice > 0 ? c.price / entryPrice - 1 : 0;
    if (ret > h.peakRet) h.peakRet = ret;
    const held = slot - h.entrySlot;
    const shouldExit =
      (h.filler && held >= FILLER_HOLD_SLOTS) ||
      ret >= TAKE_PROFIT ||
      ret <= STOP_LOSS ||
      (h.peakRet >= TRAIL_ARM && ret <= h.peakRet - TRAIL_GIVEBACK) ||
      held >= MAX_HOLD_SLOTS ||
      slot - c.lastTradeSlot >= STALE_SLOTS ||
      c.realSol < 1.2;
    if (shouldExit) {
      pendingSell.add(mint);
      orders.push({
        side: 'sell',
        client_id: `s${++orderSeq}`,
        mint,
        token_amount: h.tokens.toString(),
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
    }
  }
  return orders;
}

// ---- entries --------------------------------------------------------------
interface Candidate {
  coin: Coin;
  score: number;
  ticketSol: number;
}

function evaluate(c: Coin, slot: number): Candidate | null {
  if (c.complete || c.attempted || c.price <= 0) return null;
  if (holdings.has(c.mint) || pendingBuy.has(c.mint)) return null;
  if (slot - c.lastTradeSlot > 60) return null; // flow must be live
  const age = c.createdSlot === null ? -1 : slot - c.createdSlot;

  let buy = 0;
  let sell = 0;
  let windowStartPrice = 0;
  const buyers = new Set<string>();
  for (const t of c.ticks) {
    if (t.slot < slot - WINDOW_SLOTS) continue;
    if (windowStartPrice === 0) windowStartPrice = t.price;
    buy += t.buySol;
    sell += t.sellSol;
    if (t.buyer) buyers.add(t.buyer);
  }
  if (windowStartPrice <= 0) return null;
  const share = buy / Math.max(buy + sell, 1e-9);
  const momentum = c.price / windowStartPrice - 1;

  for (const s of SLEEVES) {
    if (c.realSol < s.realLo || c.realSol > s.realHi) continue;
    if (c.trades < s.minTrades) continue;
    if (age >= 0 && (age < s.ageLo || age > s.ageHi)) continue;
    if (age < 0 && s.name === 'survivor') continue; // age unknown: no survivor
    if (c.firstPrice > 0 && c.price / c.firstPrice > s.maxFromFirst) continue;
    if (buy < s.buyLo || buy > s.buyHi) continue;
    if (share < s.minShare) continue;
    if (buyers.size < s.minBuyers || buyers.size > s.maxBuyers) continue;
    if (momentum < s.momLo || momentum > s.momHi) continue;
    const capSol = (c.realSol * maxOrderBps) / 10000;
    const ticketSol = Math.min(s.ticketSol, capSol * 0.95);
    if (ticketSol < MIN_TICKET_SOL) continue;
    const score =
      share * 2 +
      Math.min(Math.max(momentum, 0), 0.6) +
      Math.min(buy, 6) / 6 +
      Math.min(buyers.size, 20) / 40 -
      Math.max(0, c.realSol - 30) / 200 +
      (s.name === 'survivor' ? 0.5 : 0);
    return { coin: c, score, ticketSol };
  }
  return null;
}

function entryOrders(batch: any, already: number): any[] {
  const room = Math.min(maxOpen, MAX_POSITIONS) - holdings.size - pendingBuy.size;
  if (room <= 0) return [];
  const freeSol = Number(cash) / 1e9;
  if (freeSol < 0.2) return [];

  // Only coins that traded in this batch can have fresh flow.
  const fresh = new Set<string>();
  for (const e of batch.events ?? []) {
    if (e.event === 'TradeEvent' && e.is_buy) fresh.add(e.mint);
  }
  const candidates: Candidate[] = [];
  for (const mint of fresh) {
    const c = coins.get(mint);
    if (!c) continue;
    const cand = evaluate(c, batch.slot);
    if (cand) candidates.push(cand);
  }
  candidates.sort((a, b) =>
    b.score - a.score || (a.coin.mint < b.coin.mint ? -1 : 1),
  );

  const orders: any[] = [];
  let budget = freeSol - 0.1; // keep a fee buffer
  for (const cand of candidates) {
    if (orders.length >= room || orders.length + already >= 16) break;
    if (cand.ticketSol > budget) continue;
    budget -= cand.ticketSol;
    cand.coin.attempted = true;
    distinctAttempted += 1;
    pendingBuy.add(cand.coin.mint);
    orders.push({
      side: 'buy',
      client_id: `b${++orderSeq}`,
      mint: cand.coin.mint,
      quote_lamports: BigInt(Math.floor(cand.ticketSol * 1e9)).toString(),
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
  }

  // Guardrail pacer: if distinct coins lag the pace a 6h window needs,
  // add one minimum-size filler. Pick the fresh liquid coin whose
  // recent flow is most buy-dominated and rising (share + momentum):
  // on dev this bled far less than picking the merely most liquid
  // coin, whose flow was often distribution into strength.
  const elapsed = firstSlot < 0 ? 0 : batch.slot - firstSlot;
  const paceDue = Math.min(
    PACER_TARGET_COINS,
    Math.floor(elapsed / PACER_SLOTS_PER_COIN) + 1,
  );
  if (
    distinctAttempted < paceDue &&
    orders.length < room &&
    orders.length + already < 16 &&
    budget > FILLER_SOL + 0.05
  ) {
    let best: Coin | null = null;
    let bestScore = -Infinity;
    for (const mint of fresh) {
      const c = coins.get(mint);
      if (!c || c.complete || c.attempted || c.price <= 0) continue;
      if (holdings.has(mint) || pendingBuy.has(mint)) continue;
      if (c.realSol < 5 || c.realSol > 70 || c.trades < 15) continue;
      let buy = 0;
      let sell = 0;
      let windowStartPrice = 0;
      for (const t of c.ticks) {
        if (t.slot < batch.slot - WINDOW_SLOTS) continue;
        if (windowStartPrice === 0) windowStartPrice = t.price;
        buy += t.buySol;
        sell += t.sellSol;
      }
      if (windowStartPrice <= 0) continue;
      const share = buy / Math.max(buy + sell, 1e-9);
      const momentum = c.price / windowStartPrice - 1;
      if (share < 0.5 || momentum < -0.05 || momentum > 0.4) continue;
      const score = share + momentum;
      if (score > bestScore) {
        best = c;
        bestScore = score;
      }
    }
    if (best) {
      best.attempted = true;
      distinctAttempted += 1;
      fillerMints.add(best.mint);
      pendingBuy.add(best.mint);
      orders.push({
        side: 'buy',
        client_id: `f${++orderSeq}`,
        mint: best.mint,
        quote_lamports: BigInt(Math.floor(FILLER_SOL * 1e9)).toString(),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
    }
  }
  return orders;
}

// ---- wire loop ------------------------------------------------------------
async function main(): Promise<void> {
  let buffer = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) {
    buffer += chunk;
    let nl = buffer.indexOf('\n');
    while (nl !== -1) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      nl = buffer.indexOf('\n');
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.type === 'hello') {
        cash = BigInt(msg.capital.lamports);
        maxOpen = msg.caps?.max_open_positions ?? MAX_POSITIONS;
        maxOrderBps = msg.caps?.max_order_bps_of_real_reserve ?? 100;
      } else if (msg.type === 'batch') {
        if (firstSlot < 0) firstSlot = msg.slot;
        applyBatch(msg);
        const exits = exitOrders(msg.slot);
        const entries = entryOrders(msg, exits.length);
        const orders = [...exits, ...entries].slice(0, 16);
        process.stdout.write(
          JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n',
        );
      } else if (msg.type === 'done') {
        return;
      }
    }
  }
}

await main();
