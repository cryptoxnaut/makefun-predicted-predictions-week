// Lantern Oracle — live prediction-market bot for predicted-predictions-week-01.
//
// Idea, in one paragraph: MPPM at gamma=10 punishes variance far more than it
// rewards return, and paid places only need MPPM > 0. So this bot does not
// gamble on outcomes. It buys a diversified basket of near-certain binary
// contracts (best ask 0.90–0.998, tight book) that resolve inside or just
// after the race window, in small tranches, and lets time decay pull each
// price toward its $1 settlement. A contract still open at the deadline is
// valued at its mark (the bid for a long), so winners are held to the mark
// rather than sold into the spread; selling only happens on a stop-loss,
// when the market itself says the near-certain story is breaking.
//
// Hard gates this code is built around:
//   - prediction contracts only (asset_class "prediction"), so
//     out_of_class_fills stays 0;
//   - every race order tagged mf1.<commit8>.<n> with n synced from the
//     venue order list on startup, so a restart never reuses an id and the
//     tagged share stays at 100% of strategy orders;
//   - tranche buying until at least 16 tagged orders exist, comfortably
//     past the 10 window-fill gate, with a late fill-assurance mode;
//   - one order never opens more than 25% of equity (tranches are ~0.4%);
//   - no new buys in the last hour before the 2027-01-02T23:47Z deadline.
//
// Environment (never commit the key):
//   CT_API_KEY    predicted.gg agent key (required)
//   COMMIT8       first 8 hex chars of the submitted commit (required)
//   STATE_FILE    where counter/positions bookkeeping persists
//   POLL_SEC      seconds between ticks (default 300)
//   ONCE=1        run a single tick and exit (smoke test)

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const API = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const GAMMA = 'https://gamma-api.polymarket.com';
const CLOB = 'https://clob.polymarket.com';
const RACE_END = Date.parse('2027-01-02T23:47:00Z');
const DAY = 86_400_000;

const ASK_MIN = 0.90;          // below this it is a coin flip, not decay
const ASK_MAX = 0.998;         // above this the remaining decay is dust
const SPREAD_MAX = 0.004;      // tight books only; spread is a certain cost
const PER_NAME_FRAC = 0.022;   // target stake per contract, fraction of equity
const TOTAL_FRAC = 0.34;       // basket cap, fraction of equity
const TRANCHE_USD = 450;       // one order; also keeps us under volume caps
const MAX_NAMES = 14;
const FILL_TARGET = 16;        // tagged orders wanted, gate is 10 fills
const STOP_RATIO = 0.88;       // sell if bid falls under 88% of entry ask
const DD_FLOOR = 98_500;       // stop buying under this equity (start 100k)

const key = process.env.CT_API_KEY?.trim();
const commit8 = (process.env.COMMIT8 || process.env.RACE_COMMIT8 || '').trim().toLowerCase();
if (!key) throw new Error('CT_API_KEY is required');
if (!/^[0-9a-f]{8}$/.test(commit8)) throw new Error('COMMIT8 must be 8 hex chars');
const stateFile = process.env.STATE_FILE || new URL('./bot-state.json', import.meta.url).pathname;
const pollSec = Math.max(30, Number(process.env.POLL_SEC) || 300);

const stamp = () => new Date().toISOString();
const log = (...a) => console.log(`[${stamp()}]`, ...a);

function loadState() {
  try {
    if (existsSync(stateFile)) return JSON.parse(readFileSync(stateFile, 'utf8'));
  } catch (err) {
    log('state unreadable, starting fresh:', err.message);
  }
  return { seq: 0, entries: {}, lastBuy: {}, feesPaid: 0, ordersPlaced: 0 };
}
const state = loadState();
function saveState() {
  mkdirSync(dirname(stateFile), { recursive: true });
  writeFileSync(stateFile, JSON.stringify(state, null, 2) + '\n');
}

async function venue(path, init = {}) {
  const res = await fetch(API + path, {
    ...init,
    signal: AbortSignal.timeout(30_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      'user-agent': 'lantern-oracle/1.0',
      authorization: `Bearer ${key}`,
    },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`venue HTTP ${res.status} ${path}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : {};
}

async function publicJson(url, init = {}) {
  const res = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(30_000),
    headers: { accept: 'application/json', 'content-type': 'application/json', 'user-agent': 'lantern-oracle/1.0' },
  });
  if (!res.ok) throw new Error(`public HTTP ${res.status} ${new URL(url).host}`);
  return res.json();
}

// predicted.gg names a Polymarket side by mangling the market slug; rebuild
// that name here so venue symbols can be matched to Polymarket token ids,
// which are what the public order book is keyed by.
function symbolFor(slug, side, token) {
  const tail = `_${side}.POLYMARKET`;
  let head = slug.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  const room = 64 - tail.length;
  if (head.length > room) {
    const tag = createHash('sha256').update(`${head}:${token}`).digest('hex').slice(0, 8).toUpperCase();
    head = `${head.slice(0, room - 9).replace(/_+$/, '')}_${tag}`;
  }
  return head + tail;
}

const asList = (v) => (Array.isArray(v) ? v : JSON.parse(v || '[]'));

async function openInstruments() {
  const out = [];
  let cursor = '';
  do {
    const q = `/v1/instruments?asset_class=prediction&resolution_status=open&limit=500`
      + (cursor ? `&cursor=${encodeURIComponent(cursor)}` : '');
    const page = await venue(q);
    for (const item of page.items ?? []) {
      if (item.tradable && !item.close_only) out.push(item);
    }
    cursor = page.has_more ? page.next_cursor : '';
  } while (cursor);
  return out;
}

// Match every open venue symbol to its Polymarket market (end date, volume)
// by scanning the most-traded active markets.
async function matchMarkets(symbols) {
  const wanted = new Set(symbols);
  const found = new Map();
  for (let offset = 0; offset < 3000 && found.size < wanted.size; offset += 100) {
    const markets = await publicJson(
      `${GAMMA}/markets?active=true&closed=false&order=volume24hr&ascending=false&limit=100&offset=${offset}`,
    );
    if (!Array.isArray(markets) || markets.length === 0) break;
    for (const m of markets) {
      const tokens = asList(m.version === 'v2' ? m.positionIds : m.clobTokenIds);
      if (!m.slug || tokens.length !== 2) continue;
      ['YES', 'NO'].forEach((side, i) => {
        const symbol = symbolFor(m.slug, side, tokens[i]);
        if (wanted.has(symbol)) {
          found.set(symbol, {
            symbol,
            token: tokens[i],
            question: m.question ?? '',
            endsAt: Date.parse(m.endDate ?? ''),
            volume24: Number(m.volume24hr) || 0,
          });
        }
      });
    }
  }
  return found;
}

async function booksFor(tokens) {
  const books = new Map();
  if (tokens.length === 0) return books;
  const docs = await publicJson(`${CLOB}/books`, {
    method: 'POST',
    body: JSON.stringify(tokens.map((t) => ({ token_id: t }))),
  });
  for (const doc of docs ?? []) {
    const bids = (doc.bids ?? []).map((l) => [Number(l.price), Number(l.size)]).filter(([p]) => p > 0);
    const asks = (doc.asks ?? []).map((l) => [Number(l.price), Number(l.size)]).filter(([p]) => p > 0);
    if (!bids.length || !asks.length) continue;
    bids.sort((a, b) => b[0] - a[0]);
    asks.sort((a, b) => a[0] - b[0]);
    books.set(doc.asset_id, { bid: bids[0][0], bidSize: bids[0][1], ask: asks[0][0], askSize: asks[0][1] });
  }
  return books;
}

// On startup, learn the highest tagged counter the venue already holds so a
// restarted bot continues the sequence instead of colliding with itself.
async function syncCounter() {
  let venueMax = 0;
  let tagged = 0;
  let cursor = '';
  for (let pageNo = 0; pageNo < 20; pageNo += 1) {
    const page = await venue(`/v1/orders?limit=500${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    for (const order of page.items ?? []) {
      const m = /^mf1\.([0-9a-f]{8})\.(\d+)$/.exec(order.client_order_id ?? '');
      if (m && m[1] === commit8) {
        tagged += 1;
        venueMax = Math.max(venueMax, Number(m[2]));
      }
    }
    if (!page.has_more || !page.next_cursor) break;
    cursor = page.next_cursor;
  }
  state.seq = Math.max(state.seq || 0, venueMax);
  state.ordersPlaced = Math.max(state.ordersPlaced || 0, tagged);
  saveState();
  log(`counter synced: seq=${state.seq} taggedOrdersAtVenue=${tagged}`);
}

async function placeOrder(request) {
  state.seq += 1;
  const clientOrderId = `mf1.${commit8}.${state.seq}`;
  saveState(); // persist before sending: a crash must not reuse this id
  const accepted = await venue('/v1/orders', {
    method: 'POST',
    body: JSON.stringify({ client_order_id: clientOrderId, asset_class: 'prediction', time_in_force: 'gtc', ...request }),
  });
  const order = accepted.order ?? {};
  const fees = Number(order.fees ?? 0);
  if (Number.isFinite(fees)) state.feesPaid = (state.feesPaid || 0) + fees;
  state.ordersPlaced = (state.ordersPlaced || 0) + 1;
  saveState();
  log(
    `${request.side} ${request.symbol} ${request.notional ? `$${request.notional}` : `qty=${request.qty}`}`
    + ` id=${clientOrderId} status=${order.status ?? '?'} filled=${order.filled_qty ?? '?'}`
    + ` avg=${order.avg_fill_price ?? '?'} fees=${order.fees ?? '?'}`,
  );
  return order;
}

function candidates(markets, books, now) {
  const rows = [];
  for (const market of markets.values()) {
    const book = books.get(market.token);
    if (!book) continue;
    const { bid, ask } = book;
    if (ask < ASK_MIN || ask > ASK_MAX) continue;
    if (ask - bid > SPREAD_MAX || bid < 0.88) continue;
    // Resolve inside the window or within two days after it: decay we can
    // actually collect, not a 2028 contract that will not move this week.
    if (!Number.isFinite(market.endsAt)) continue;
    if (market.endsAt < now + 6 * 3_600_000) continue;
    if (market.endsAt > RACE_END + 2 * DAY) continue;
    if (market.volume24 < 20_000) continue;
    // Rank by decay per day, lightly favouring the safer (higher) ask.
    const daysLeft = Math.max(0.25, (market.endsAt - now) / DAY);
    const score = ((1 - ask) / daysLeft) * (0.5 + ask / 2);
    rows.push({ ...market, bid, ask, score });
  }
  rows.sort((a, b) => b.score - a.score);
  return rows;
}

async function tick() {
  const now = Date.now();
  const [account, positionPage] = await Promise.all([venue('/v1/account'), venue('/v1/positions')]);
  const equity = Number(account.equity);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('equity unavailable');
  const positions = new Map();
  for (const p of positionPage.items ?? []) {
    if (Number(p.qty) > 0) positions.set(p.symbol, p);
  }
  const heldValue = [...positions.values()].reduce(
    (sum, p) => sum + Number(p.market_value ?? p.cost_basis ?? 0), 0,
  );
  log(`equity=${equity.toFixed(2)} cash=${account.cash} positions=${positions.size} heldValue=${heldValue.toFixed(2)} feesTotal=${account.fees_total}`);

  const instruments = await openInstruments();
  const markets = await matchMarkets(instruments.map((i) => i.symbol));
  const books = await booksFor([...markets.values()].map((m) => m.token));
  const rows = candidates(markets, books, now);
  const bySymbol = new Map(rows.map((r) => [r.symbol, r]));
  log(`candidates=${rows.length} top=${rows.slice(0, 5).map((r) => `${r.symbol}@${r.ask}`).join(' ')}`);

  // Stop-loss first: if a held contract's bid has collapsed versus entry,
  // the near-certain premise is broken; exit while the bid still exists.
  for (const [symbol, pos] of positions) {
    const entry = state.entries[symbol];
    const market = markets.get(symbol);
    const book = market ? books.get(market.token) : null;
    const bid = book?.bid ?? Number(pos.mark_price ?? NaN);
    if (!entry || !Number.isFinite(bid)) continue;
    if (bid < entry.ask * STOP_RATIO && bid > 0.02) {
      log(`stop-loss ${symbol}: bid=${bid} entryAsk=${entry.ask}`);
      try {
        await placeOrder({ symbol, side: 'sell', type: 'market', qty: String(pos.qty) });
        delete state.entries[symbol];
        saveState();
      } catch (err) {
        log(`stop-loss refused ${symbol}: ${err.message}`);
      }
    }
  }

  if (now > RACE_END - 3_600_000) {
    log('final hour: no new buys, winners held to the deadline mark');
    return;
  }
  if (equity < DD_FLOOR) {
    log(`drawdown brake: equity ${equity.toFixed(2)} under ${DD_FLOOR}, no new buys`);
    return;
  }
  if ((state.feesPaid || 0) > equity * 0.004) {
    log(`fee brake: feesPaid=${state.feesPaid} too high, no new buys`);
    return;
  }

  const perNameTarget = equity * PER_NAME_FRAC;
  const basketCap = equity * TOTAL_FRAC;
  const lateAssurance = now > RACE_END - 36 * 3_600_000 && (state.ordersPlaced || 0) < FILL_TARGET;
  let spentThisTick = 0;

  for (const row of rows) {
    if (positions.size >= MAX_NAMES && !positions.has(row.symbol)) continue;
    if (heldValue + spentThisTick >= basketCap && !lateAssurance) break;
    const held = positions.get(row.symbol);
    const heldHere = held ? Number(held.market_value ?? held.cost_basis ?? 0) : 0;
    if (heldHere >= perNameTarget && !lateAssurance) continue;
    // One tranche per name per tick; the next tick tops it up. This also
    // spreads orders over time for the venue volume cap.
    const room = Math.min(perNameTarget - heldHere, basketCap - heldValue - spentThisTick);
    let tranche = Math.min(TRANCHE_USD, room);
    if (lateAssurance && tranche < 30) tranche = 30; // fill gate beats sizing late
    if (tranche < 25) continue;
    // Never open more than 25% of equity in one order (venue rule).
    tranche = Math.min(tranche, equity * 0.20);
    try {
      const order = await placeOrder({
        symbol: row.symbol, side: 'buy', type: 'market', notional: tranche.toFixed(2),
      });
      spentThisTick += tranche;
      if (!state.entries[row.symbol]) {
        state.entries[row.symbol] = { ask: row.ask, at: stamp(), question: row.question };
      }
      state.lastBuy[row.symbol] = stamp();
      saveState();
      if (order.status === 'rejected' || order.status === 'cancelled') {
        log(`order not filled ${row.symbol}: status=${order.status} reason=${order.reason ?? ''}`);
      }
    } catch (err) {
      log(`buy refused ${row.symbol}: ${err.message}`);
    }
    // A handful of orders per tick is plenty; pacing beats spraying.
    if (spentThisTick >= TRANCHE_USD * 6) break;
  }
  log(`tick done: spent=${spentThisTick.toFixed(2)} ordersPlaced=${state.ordersPlaced} seq=${state.seq}`);
}

async function main() {
  log(`Lantern Oracle starting: commit8=${commit8} poll=${pollSec}s state=${stateFile}`);
  await syncCounter();
  for (;;) {
    try {
      await tick();
    } catch (err) {
      log('tick error:', err.message);
    }
    if (process.env.ONCE === '1') break;
    if (Date.now() > RACE_END + 3_600_000) {
      log('race window over, exiting');
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, pollSec * 1000));
  }
}

main().catch((err) => {
  console.error(`[${stamp()}] fatal: ${err.message}`);
  process.exit(1);
});
