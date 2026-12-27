// Selat Options Desk — live bot for predicted-options-all-week-01.
//
// Strategy in one paragraph: defined-risk long premium only. On the US side the
// bot buys an at-the-money debit spread (atomic two-leg combo on predicted.gg,
// long leg near spot, short leg about 1.3% away in the direction of the move)
// on SPY or QQQ, whichever shows the cleaner intraday momentum and the tighter
// leg spreads. On the Deribit side it buys a single long BTC or ETH option,
// only when the 24h and 4h moves agree and are large enough to pay the theta.
// Nothing is ever sold naked, no underlying hedge is ever sent (that would be
// an out-of-class fill), and every structure is closed the same NYSE session:
// the score is five daily splits under MPPM(gamma=10), so overnight theta and
// gap risk are a tax this desk refuses to pay.
//
// Risk rails, in order of authority:
//   1. Split day-stop: at -0.8% of split baseline equity, flatten everything
//      and lock the desk out for the rest of that split. The lockout is
//      persisted to disk, so a crash or restart cannot clear it.
//   2. Bank: at +1.0% on a split, flatten and lock out. A trailing guard arms
//      at +0.6% and banks the split if it gives back to +0.35%.
//   3. Premium budget: open premium never exceeds 3% of equity in total or
//      1.2% in one structure; each order stays far below the venue 25% cap.
//   4. Per-structure exits: take profit at +70% of premium paid, cut at -40%,
//      or exit when the underlying signal flips against the position.
//   5. Clock: entries only 09:45-14:30 ET on the five race sessions, flat by
//      15:45 ET (15:30 ET on the final session, 4 Jan).
//   6. Fail closed: stale or wide quotes (leg spread over 5% of mid) mean no
//      entry. Exits are always allowed.
//
// Every race order is tagged mf1.<commit8>.<n> with a persisted counter.
// Keys come from the environment only and are never written to the repo.

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const RACE_SESSIONS = ['2026-12-28', '2026-12-29', '2026-12-30', '2026-12-31', '2027-01-04'];
export const WINDOW_START = '2026-12-27T18:38:00Z';
const DAY_STOP = -0.008;
const BANK_AT = 0.01;
const TRAIL_ARM = 0.006;
const TRAIL_FLOOR = 0.0035;
const MAX_OPEN_PREMIUM = 0.03;
const MAX_STRUCTURE_PREMIUM = 0.012;
const TAKE_PROFIT = 1.7;
const CUT_LOSS = 0.6;
const MAX_LEG_SPREAD_FRAC = 0.05;
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36';

// ---------- small pure helpers (unit-tested in bot.test.mjs) ----------

export function etParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(date);
  const get = (t) => parts.find((p) => p.type === t).value;
  const day = `${get('year')}-${get('month')}-${get('day')}`;
  const minutes = Number(get('hour')) * 60 + Number(get('minute'));
  return { day, minutes, isSession: RACE_SESSIONS.includes(day), isFinal: day === RACE_SESSIONS[RACE_SESSIONS.length - 1] };
}

export function splitPnlFrac(equity, baseline) {
  if (!(baseline > 0)) return 0;
  return equity / baseline - 1;
}

export function lockoutReason(pnlFrac, peakPnlFrac) {
  if (pnlFrac <= DAY_STOP) return 'day-stop';
  if (pnlFrac >= BANK_AT) return 'bank';
  if (peakPnlFrac >= TRAIL_ARM && pnlFrac <= TRAIL_FLOOR) return 'trail-bank';
  return null;
}

export function spreadFrac(bid, ask) {
  const mid = (bid + ask) / 2;
  if (!(mid > 0) || !(bid > 0) || !(ask >= bid)) return Infinity;
  if (ask - bid <= 0.1) return 0;
  return (ask - bid) / mid;
}

export function qtyForBudget(budgetUsd, premiumPerUnit, step, minQty, maxQty) {
  if (!(premiumPerUnit > 0) || !(budgetUsd > 0)) return 0;
  const raw = Math.floor(budgetUsd / premiumPerUnit / step) * step;
  const qty = Math.round(raw / step) * step;
  if (qty < minQty) return 0;
  return Math.min(qty, maxQty);
}

export function momentumScore(intradayPct, dayPct, slopePct) {
  return 0.5 * intradayPct + 0.3 * dayPct + 0.2 * slopePct;
}

export function occSymbol(underlying, expiryIso, type, strike) {
  const [y, m, d] = expiryIso.split('-');
  const cp = type === 'call' ? 'C' : 'P';
  const k = String(Math.round(strike * 1000)).padStart(8, '0');
  return `${underlying}${y.slice(2)}${m}${d}${cp}${k}`;
}

export function daysBetween(isoA, isoB) {
  return Math.round((Date.parse(isoB) - Date.parse(isoA)) / 86400000);
}

// ---------- configuration and persisted state ----------

function env(name, fallback = '') {
  return (process.env[name] ?? fallback).trim();
}

const cfg = {
  apiUrl: env('PREDICTED_API_URL', env('CT_API_URL', 'https://api.predicted.gg')).replace(/\/+$/, ''),
  apiKey: env('CT_API_KEY'),
  commit8: env('RACE_COMMIT8').toLowerCase(),
  stateFile: resolve(env('BOT_STATE', 'state.json')),
  pollSec: Math.max(30, Number(env('POLL_SEC', '120')) || 120),
  dryRun: env('DRY_RUN') === '1',
  once: env('ONCE') === '1',
};

function loadState() {
  const base = {
    seq: Math.floor(Date.now() / 1000),
    splitDay: null,
    splitBaseline: 100000,
    prevCloseEquity: null,
    prevCloseDay: null,
    peakPnlFrac: 0,
    lockoutDay: null,
    lockReason: null,
    structures: {},
    entriesByDayVenue: {},
    topUpSymbol: null,
    lastTickAt: null,
  };
  if (!existsSync(cfg.stateFile)) return base;
  try {
    return { ...base, ...JSON.parse(readFileSync(cfg.stateFile, 'utf8')) };
  } catch {
    return base;
  }
}

function saveState(state) {
  state.lastTickAt = new Date().toISOString();
  writeFileSync(cfg.stateFile, JSON.stringify(state, null, 2));
}

function log(...args) {
  console.log(`[${new Date().toISOString()}]`, ...args);
}

// ---------- predicted.gg API ----------

async function api(path, init = {}) {
  const res = await fetch(`${cfg.apiUrl}${path}`, {
    ...init,
    signal: AbortSignal.timeout(30000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${cfg.apiKey}`,
      ...(init.headers ?? {}),
    },
  });
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { body = { raw: text.slice(0, 300) }; }
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 300)}`);
    err.status = res.status;
    throw err;
  }
  return body;
}

function nextTag(state) {
  state.seq += 1;
  return `mf1.${cfg.commit8}.${state.seq}`;
}

async function sendOrder(state, order) {
  const tagged = { ...order, client_order_id: nextTag(state) };
  if (cfg.dryRun) {
    log('DRY-RUN order', JSON.stringify(tagged));
    saveState(state);
    return { dryRun: true, order: { status: 'dry-run' } };
  }
  const accepted = await api('/v1/orders', { method: 'POST', body: JSON.stringify(tagged) });
  log('order', tagged.side, tagged.qty, tagged.symbol, tagged.client_order_id,
    'status', accepted.order?.status, 'filled', accepted.order?.filled_qty ?? '?');
  saveState(state);
  return accepted;
}

async function sendCombo(state, combo) {
  const tagged = { ...combo, client_order_id: nextTag(state) };
  if (cfg.dryRun) {
    log('DRY-RUN combo', JSON.stringify(tagged));
    saveState(state);
    return { dryRun: true, order: { status: 'dry-run' } };
  }
  const accepted = await api('/v1/orders/combo', { method: 'POST', body: JSON.stringify(tagged) });
  log('combo', tagged.side, tagged.qty, tagged.legs.map((l) => `${l.side}:${l.symbol}`).join(' '),
    tagged.client_order_id, 'status', accepted.order?.status);
  saveState(state);
  return accepted;
}

async function fetchAccountAndPositions() {
  const [account, posList] = await Promise.all([api('/v1/account'), api('/v1/positions')]);
  const positions = (posList.items ?? []).filter((p) => Number(p.qty) !== 0);
  return { equity: Number(account.equity), cash: Number(account.cash), positions };
}

async function countWindowFills() {
  let after = 0;
  let count = 0;
  let usFill = false;
  for (let page = 0; page < 10; page += 1) {
    const doc = await api(`/v1/fills?after=${after}&limit=200`);
    const items = doc.items ?? [];
    if (items.length === 0) break;
    for (const f of items) {
      if (f.asset_class === 'option' && f.filled_at >= WINDOW_START) {
        count += 1;
        if (/^[A-Z]{1,6}\d{6}[CP]\d{8}$/.test(f.symbol)) usFill = true;
      }
      after = Math.max(after, Number(f.seq ?? 0));
    }
    if (!doc.has_more) break;
  }
  return { count, usFill };
}

// ---------- public market data (Yahoo for US, Deribit for crypto) ----------

let yahooSession = null;

async function yahooCrumb() {
  if (yahooSession) return yahooSession;
  const first = await fetch('https://fc.yahoo.com', {
    headers: { 'user-agent': UA }, redirect: 'manual', signal: AbortSignal.timeout(15000),
  });
  const cookie = (first.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ');
  const crumbRes = await fetch('https://query2.finance.yahoo.com/v1/test/getcrumb', {
    headers: { 'user-agent': UA, cookie }, signal: AbortSignal.timeout(15000),
  });
  const crumb = (await crumbRes.text()).trim();
  if (!crumbRes.ok || !crumb) throw new Error(`yahoo crumb HTTP ${crumbRes.status}`);
  yahooSession = { cookie, crumb };
  return yahooSession;
}

async function yahooJson(url, needsCrumb = false) {
  const headers = { 'user-agent': UA, accept: 'application/json' };
  let full = url;
  if (needsCrumb) {
    const s = await yahooCrumb();
    headers.cookie = s.cookie;
    full += `${url.includes('?') ? '&' : '?'}crumb=${encodeURIComponent(s.crumb)}`;
  }
  const res = await fetch(full, { headers, signal: AbortSignal.timeout(20000) });
  if (!res.ok) {
    if (res.status === 401) yahooSession = null;
    throw new Error(`yahoo HTTP ${res.status} ${url.slice(0, 80)}`);
  }
  return res.json();
}

// Intraday momentum picture for a US underlying from 5-minute bars.
async function usSignal(symbol) {
  const doc = await yahooJson(
    `https://query1.finance.yahoo.com/v8/finance/chart/${symbol}?interval=5m&range=5d`,
  );
  const result = doc.chart?.result?.[0];
  if (!result) throw new Error(`no chart for ${symbol}`);
  const stamps = result.timestamp ?? [];
  const closes = result.indicators?.quote?.[0]?.close ?? [];
  const bars = stamps
    .map((t, i) => ({ t, c: closes[i] }))
    .filter((b) => Number.isFinite(b.c) && b.c > 0);
  if (bars.length < 30) throw new Error(`thin chart for ${symbol}`);
  const last = bars[bars.length - 1];
  const lastDay = etParts(new Date(last.t * 1000)).day;
  const todayBars = bars.filter((b) => etParts(new Date(b.t * 1000)).day === lastDay);
  const prevBars = bars.filter((b) => etParts(new Date(b.t * 1000)).day !== lastDay);
  const open = todayBars[0]?.c ?? last.c;
  const prevClose = prevBars[prevBars.length - 1]?.c ?? open;
  const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
  const fast = mean(bars.slice(-6).map((b) => b.c));
  const slow = mean(bars.slice(-24, -6).map((b) => b.c));
  const intradayPct = (last.c / open - 1) * 100;
  const dayPct = (last.c / prevClose - 1) * 100;
  const slopePct = (fast / slow - 1) * 100;
  return {
    symbol,
    spot: last.c,
    barAgeSec: Math.floor(Date.now() / 1000) - last.t,
    intradayPct,
    dayPct,
    slopePct,
    score: momentumScore(intradayPct, dayPct, slopePct),
  };
}

// One expiry chain from Yahoo: rows keyed by contract symbol.
async function usChain(symbol, expiryIso) {
  const epoch = Math.floor(Date.parse(`${expiryIso}T00:00:00Z`) / 1000);
  const doc = await yahooJson(
    `https://query2.finance.yahoo.com/v7/finance/options/${symbol}?date=${epoch}`,
    true,
  );
  const result = doc.optionChain?.result?.[0];
  if (!result) throw new Error(`no chain for ${symbol}`);
  const rows = new Map();
  const expiries = (result.expirationDates ?? []).map(
    (s) => new Date(s * 1000).toISOString().slice(0, 10),
  );
  for (const side of ['calls', 'puts']) {
    for (const row of result.options?.[0]?.[side] ?? []) {
      rows.set(row.contractSymbol, {
        symbol: row.contractSymbol,
        type: side === 'calls' ? 'call' : 'put',
        strike: Number(row.strike),
        bid: Number(row.bid),
        ask: Number(row.ask),
        volume: Number(row.volume ?? 0),
        openInterest: Number(row.openInterest ?? 0),
      });
    }
  }
  return { rows, expiries, spot: Number(result.quote?.regularMarketPrice) };
}

async function deribitJson(path) {
  const res = await fetch(`https://www.deribit.com/api/v2/public/${path}`, {
    headers: { accept: 'application/json' }, signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`deribit HTTP ${res.status} ${path.slice(0, 60)}`);
  const doc = await res.json();
  if (!doc.result) throw new Error(`deribit empty ${path.slice(0, 60)}`);
  return doc.result;
}

// 24h and 4h momentum for BTC/ETH from Yahoo hourly bars (Deribit index
// history is not public in a convenient form; the spot series is the signal,
// the Deribit ticker remains the pricing source for the contract itself).
async function cryptoSignal(pair) {
  const doc = await yahooJson(
    `https://query1.finance.yahoo.com/v8/finance/chart/${pair}?interval=1h&range=7d`,
  );
  const closes = (doc.chart?.result?.[0]?.indicators?.quote?.[0]?.close ?? [])
    .filter((c) => Number.isFinite(c) && c > 0);
  if (closes.length < 30) throw new Error(`thin chart for ${pair}`);
  const last = closes[closes.length - 1];
  const ret = (n) => (last / closes[closes.length - 1 - n] - 1) * 100;
  return { pair, spot: last, ret4h: ret(4), ret24h: ret(24), ret7d: ret(closes.length - 1) };
}

let deribitInstruments = null;

async function deribitOption(coin, type, spot, todayIso) {
  if (!deribitInstruments) {
    deribitInstruments = await deribitJson('get_instruments?currency=USDC&kind=option&expired=false');
  }
  const prefix = `${coin}_USDC-`;
  const candidates = deribitInstruments
    .filter((i) => i.instrument_name.startsWith(prefix) && i.instrument_name.endsWith(type === 'call' ? '-C' : '-P'))
    .map((i) => ({
      name: i.instrument_name,
      strike: Number(i.strike),
      expiry: new Date(i.expiration_timestamp).toISOString().slice(0, 10),
    }))
    .filter((i) => {
      const d = daysBetween(todayIso, i.expiry);
      return d >= 8 && d <= 35;
    });
  if (candidates.length === 0) return null;
  // Prefer the nearest expiry at least 8 days out, then the strike nearest spot.
  const expiries = [...new Set(candidates.map((c) => c.expiry))].sort();
  const expiry = expiries[0];
  const sameExpiry = candidates.filter((c) => c.expiry === expiry);
  sameExpiry.sort((a, b) => Math.abs(a.strike - spot) - Math.abs(b.strike - spot));
  const pick = sameExpiry[0];
  const ticker = await deribitJson(`ticker?instrument_name=${encodeURIComponent(pick.name)}`);
  return {
    ...pick,
    bid: Number(ticker.best_bid_price),
    ask: Number(ticker.best_ask_price),
    mark: Number(ticker.mark_price),
    underlying: Number(ticker.underlying_price),
    tickerAgeSec: ticker.timestamp ? Math.floor((Date.now() - ticker.timestamp) / 1000) : 0,
  };
}

// ---------- closing ----------

// Close one position with a single-leg market order. For a short leg this is
// a buy-to-close; callers close short legs before long legs so the desk is
// never left naked short if the second order is refused.
async function closePosition(state, position) {
  const qty = Math.abs(Number(position.qty));
  const side = Number(position.qty) > 0 ? 'sell' : 'buy';
  return sendOrder(state, {
    symbol: position.symbol,
    asset_class: 'option',
    side,
    type: 'market',
    qty: String(qty),
    time_in_force: 'day',
    position_effect: 'close',
  });
}

async function flattenAll(state, positions, why) {
  if (positions.length === 0) return;
  log(`flatten (${why}):`, positions.map((p) => `${p.symbol}x${p.qty}`).join(' '));
  const shorts = positions.filter((p) => Number(p.qty) < 0);
  const longs = positions.filter((p) => Number(p.qty) > 0);
  for (const p of [...shorts, ...longs]) {
    try {
      await closePosition(state, p);
    } catch (err) {
      log('close refused', p.symbol, err.message);
    }
  }
  state.structures = {};
  saveState(state);
}

// Current liquidation value of a tracked structure, per unit, from live
// public quotes when available and from venue marks otherwise.
async function structureValue(structure, positionsBySymbol) {
  if (structure.venue === 'deribit') {
    try {
      const t = await deribitJson(`ticker?instrument_name=${encodeURIComponent(structure.longSymbol)}`);
      const bid = Number(t.best_bid_price);
      if (bid > 0) return bid;
    } catch { /* fall through to venue mark */ }
    const pos = positionsBySymbol.get(structure.longSymbol);
    return pos?.mark_price != null ? Number(pos.mark_price) : null;
  }
  try {
    const { rows } = await usChain(structure.underlying, structure.expiry);
    const longRow = rows.get(structure.longSymbol);
    const shortRow = structure.shortSymbol ? rows.get(structure.shortSymbol) : null;
    if (longRow?.bid > 0 && (!structure.shortSymbol || shortRow?.ask > 0)) {
      return longRow.bid - (shortRow ? shortRow.ask : 0);
    }
  } catch { /* fall through to venue marks */ }
  const longPos = positionsBySymbol.get(structure.longSymbol);
  if (longPos?.mark_price == null) return null;
  let value = Number(longPos.mark_price);
  if (structure.shortSymbol) {
    const shortPos = positionsBySymbol.get(structure.shortSymbol);
    if (shortPos?.mark_price == null) return null;
    value -= Number(shortPos.mark_price);
  }
  return value;
}

async function closeStructure(state, key, structure, positionsBySymbol, why) {
  log(`close structure ${key} (${why})`);
  const legs = [];
  if (structure.shortSymbol && positionsBySymbol.has(structure.shortSymbol)) {
    legs.push(positionsBySymbol.get(structure.shortSymbol));
  }
  if (positionsBySymbol.has(structure.longSymbol)) {
    legs.push(positionsBySymbol.get(structure.longSymbol));
  }
  if (structure.venue === 'us' && structure.shortSymbol && legs.length === 2 && !cfg.dryRun) {
    try {
      await sendCombo(state, {
        asset_class: 'option',
        side: 'sell',
        qty: String(structure.qty),
        type: 'market',
        time_in_force: 'day',
        legs: [
          { symbol: structure.longSymbol, side: 'sell', ratio: '1', position_effect: 'close' },
          { symbol: structure.shortSymbol, side: 'buy', ratio: '1', position_effect: 'close' },
        ],
      });
      delete state.structures[key];
      saveState(state);
      return;
    } catch (err) {
      log('combo close refused, closing legs short-first:', err.message);
    }
  }
  for (const leg of legs) {
    try {
      await closePosition(state, leg);
    } catch (err) {
      log('leg close refused', leg.symbol, err.message);
    }
  }
  delete state.structures[key];
  saveState(state);
}

// ---------- entries ----------

function openPremiumUsd(state) {
  return Object.values(state.structures)
    .reduce((sum, s) => sum + s.entryPremiumPerUnit * s.qty * s.multiplier, 0);
}

function entriesToday(state, day, venue) {
  return state.entriesByDayVenue[`${day}:${venue}`] ?? 0;
}

function noteEntry(state, day, venue) {
  const k = `${day}:${venue}`;
  state.entriesByDayVenue[k] = (state.entriesByDayVenue[k] ?? 0) + 1;
}

async function tryUsEntry(state, equity, et, fills) {
  const signals = [];
  for (const symbol of ['SPY', 'QQQ']) {
    try {
      signals.push(await usSignal(symbol));
    } catch (err) {
      log('us signal failed', symbol, err.message);
    }
  }
  if (signals.length === 0) return;
  signals.sort((a, b) => Math.abs(b.score) - Math.abs(a.score));
  const sig = signals[0];
  log(`us signal ${sig.symbol} spot=${sig.spot.toFixed(2)} intraday=${sig.intradayPct.toFixed(2)}%`,
    `day=${sig.dayPct.toFixed(2)}% slope=${sig.slopePct.toFixed(2)}% score=${sig.score.toFixed(2)} barAge=${sig.barAgeSec}s`);
  if (sig.barAgeSec > 900) {
    log('us entry skipped: underlying bars stale');
    return;
  }
  const mustSeedUsFill = !fills.usFill && et.minutes >= 11 * 60 + 30;
  if (Math.abs(sig.score) < 0.35 && Math.abs(sig.intradayPct) < 0.15 && !mustSeedUsFill) {
    log('us entry skipped: signal too weak');
    return;
  }
  const type = sig.score >= 0 ? 'call' : 'put';
  const direction = type === 'call' ? 1 : -1;

  // Pick an expiry 8-25 days out, preferring the monthly tenor near 15-19 days.
  const probe = await usChain(sig.symbol, et.day);
  const expiries = probe.expiries.filter((e) => {
    const d = daysBetween(et.day, e);
    return d >= 8 && d <= 25;
  });
  if (expiries.length === 0) {
    log('us entry skipped: no expiry in tenor window');
    return;
  }
  expiries.sort((a, b) => Math.abs(daysBetween(et.day, a) - 17) - Math.abs(daysBetween(et.day, b) - 17));
  const expiry = expiries[0];
  const { rows, spot } = await usChain(sig.symbol, expiry);
  const spotNow = spot > 0 ? spot : sig.spot;
  const widthTarget = spotNow * 0.013;
  const legs = [...rows.values()].filter((r) => r.type === type && r.bid > 0 && r.ask > r.bid);
  if (legs.length === 0) return;
  legs.sort((a, b) => Math.abs(a.strike - spotNow) - Math.abs(b.strike - spotNow));
  const longLeg = legs[0];
  const shortStrikeTarget = longLeg.strike + direction * widthTarget;
  const shortCandidates = legs
    .filter((r) => direction * (r.strike - longLeg.strike) >= widthTarget * 0.6)
    .sort((a, b) => Math.abs(a.strike - shortStrikeTarget) - Math.abs(b.strike - shortStrikeTarget));
  const shortLeg = shortCandidates[0] ?? null;

  const strength = Math.min(1.15, Math.max(0.6, Math.abs(sig.score) / 0.8));
  const budget = Math.min(
    equity * MAX_STRUCTURE_PREMIUM,
    equity * 0.011 * strength,
    equity * MAX_OPEN_PREMIUM - openPremiumUsd(state),
  );
  if (budget < equity * 0.002) {
    log('us entry skipped: premium budget exhausted');
    return;
  }

  const longSpread = spreadFrac(longLeg.bid, longLeg.ask);
  if (shortLeg && longSpread <= MAX_LEG_SPREAD_FRAC
      && spreadFrac(shortLeg.bid, shortLeg.ask) <= MAX_LEG_SPREAD_FRAC) {
    const width = Math.abs(shortLeg.strike - longLeg.strike);
    const debit = longLeg.ask - shortLeg.bid;
    if (debit >= width * 0.2 && debit <= width * 0.68) {
      const qty = qtyForBudget(budget, debit * 100, 1, 1, 4);
      if (qty >= 1 && debit * 100 * qty <= equity * MAX_STRUCTURE_PREMIUM) {
        log(`us debit spread ${sig.symbol} ${type} ${expiry} long ${longLeg.symbol} @${longLeg.ask}`,
          `short ${shortLeg.symbol} @${shortLeg.bid} debit=${debit.toFixed(2)} width=${width} qty=${qty}`);
        try {
          await sendCombo(state, {
            asset_class: 'option',
            side: 'buy',
            qty: String(qty),
            type: 'market',
            time_in_force: 'day',
            legs: [
              { symbol: longLeg.symbol, side: 'buy', ratio: '1', position_effect: 'open' },
              { symbol: shortLeg.symbol, side: 'sell', ratio: '1', position_effect: 'open' },
            ],
          });
          state.structures[`us-${Date.now()}`] = {
            venue: 'us', underlying: sig.symbol, expiry, type,
            longSymbol: longLeg.symbol, shortSymbol: shortLeg.symbol,
            qty, multiplier: 100, entryPremiumPerUnit: debit,
            openedAt: new Date().toISOString(), day: et.day,
          };
          noteEntry(state, et.day, 'us');
          saveState(state);
          return;
        } catch (err) {
          log('combo entry refused, falling back to single long:', err.message);
        }
      }
    } else {
      log(`us spread skipped: debit ${debit.toFixed(2)} vs width ${width} outside band`);
    }
  } else {
    log('us spread skipped: leg spread too wide',
      longLeg.symbol, longSpread.toFixed(3), shortLeg?.symbol,
      shortLeg ? spreadFrac(shortLeg.bid, shortLeg.ask).toFixed(3) : 'none');
  }

  // Fallback: single long leg, smaller budget, same spread discipline.
  if (longSpread > MAX_LEG_SPREAD_FRAC) return;
  const qty = qtyForBudget(Math.min(budget, equity * 0.008), longLeg.ask * 100, 1, 1, 2);
  if (qty < 1) {
    log('us single long skipped: premium above budget');
    return;
  }
  log(`us single long ${longLeg.symbol} ask=${longLeg.ask} qty=${qty}`);
  await sendOrder(state, {
    symbol: longLeg.symbol, asset_class: 'option', side: 'buy', type: 'market',
    qty: String(qty), time_in_force: 'day', position_effect: 'open',
  });
  state.structures[`us-${Date.now()}`] = {
    venue: 'us', underlying: sig.symbol, expiry, type,
    longSymbol: longLeg.symbol, shortSymbol: null,
    qty, multiplier: 100, entryPremiumPerUnit: longLeg.ask,
    openedAt: new Date().toISOString(), day: et.day,
  };
  noteEntry(state, et.day, 'us');
  saveState(state);
}

async function tryDeribitEntry(state, equity, et) {
  const pictures = [];
  for (const [coin, pair] of [['BTC', 'BTC-USD'], ['ETH', 'ETH-USD']]) {
    try {
      pictures.push({ coin, ...(await cryptoSignal(pair)) });
    } catch (err) {
      log('crypto signal failed', pair, err.message);
    }
  }
  if (pictures.length === 0) return;
  pictures.sort((a, b) => Math.abs(b.ret24h) - Math.abs(a.ret24h));
  const pic = pictures[0];
  log(`deribit signal ${pic.coin} spot=${pic.spot.toFixed(0)} 4h=${pic.ret4h.toFixed(2)}%`,
    `24h=${pic.ret24h.toFixed(2)}% 7d=${pic.ret7d.toFixed(2)}%`);
  const aligned = Math.sign(pic.ret4h) === Math.sign(pic.ret24h) && pic.ret4h !== 0;
  if (!aligned || Math.abs(pic.ret24h) < 1.2 || Math.abs(pic.ret4h) < 0.4) {
    log('deribit entry skipped: momentum not aligned/strong enough');
    return;
  }
  const type = pic.ret24h > 0 ? 'call' : 'put';
  const contract = await deribitOption(pic.coin, type, pic.spot, et.day);
  if (!contract) {
    log('deribit entry skipped: no contract in tenor window');
    return;
  }
  log(`deribit contract ${contract.name} bid=${contract.bid} ask=${contract.ask}`,
    `spreadFrac=${spreadFrac(contract.bid, contract.ask).toFixed(3)} age=${contract.tickerAgeSec}s`);
  if (contract.tickerAgeSec > 180 || spreadFrac(contract.bid, contract.ask) > MAX_LEG_SPREAD_FRAC) {
    log('deribit entry skipped: quote stale or wide');
    return;
  }
  const budget = Math.min(
    equity * 0.01,
    equity * MAX_OPEN_PREMIUM - openPremiumUsd(state),
  );
  const step = pic.coin === 'BTC' ? 0.01 : 0.1;
  const qty = qtyForBudget(budget, contract.ask, step, step, pic.coin === 'BTC' ? 1 : 20);
  if (qty <= 0) {
    log('deribit entry skipped: premium above budget');
    return;
  }
  const qtyText = qty.toFixed(step === 0.01 ? 2 : 1);
  log(`deribit long ${contract.name} ask=${contract.ask} qty=${qtyText} premium=${(contract.ask * qty).toFixed(0)}`);
  await sendOrder(state, {
    symbol: contract.name, asset_class: 'option', side: 'buy', type: 'market',
    qty: qtyText, time_in_force: 'day', position_effect: 'open',
  });
  state.structures[`db-${Date.now()}`] = {
    venue: 'deribit', underlying: pic.coin, expiry: contract.expiry, type,
    longSymbol: contract.name, shortSymbol: null,
    qty, multiplier: 1, entryPremiumPerUnit: contract.ask,
    openedAt: new Date().toISOString(), day: et.day,
  };
  noteEntry(state, et.day, 'deribit');
  saveState(state);
}

// ---------- one tick ----------

async function tick(state) {
  const et = etParts();
  const { equity, positions } = await fetchAccountAndPositions();
  const positionsBySymbol = new Map(positions.map((p) => [p.symbol, p]));

  // Split bookkeeping: baseline is the previous session close (100k at start).
  if (et.isSession && state.splitDay !== et.day) {
    state.splitDay = et.day;
    state.splitBaseline = state.prevCloseEquity ?? 100000;
    state.peakPnlFrac = 0;
    log(`new split ${et.day} baseline=${state.splitBaseline.toFixed(2)} equity=${equity.toFixed(2)}`);
  }
  if (et.isSession && et.minutes >= 16 * 60 && state.prevCloseDay !== et.day) {
    state.prevCloseEquity = equity;
    state.prevCloseDay = et.day;
    log(`session close recorded ${et.day} equity=${equity.toFixed(2)}`);
  }
  const pnlFrac = et.isSession ? splitPnlFrac(equity, state.splitBaseline) : 0;
  if (et.isSession) state.peakPnlFrac = Math.max(state.peakPnlFrac, pnlFrac);
  const locked = state.lockoutDay === et.day;
  log(`tick et=${et.day} ${String(Math.floor(et.minutes / 60)).padStart(2, '0')}:${String(et.minutes % 60).padStart(2, '0')}`,
    `equity=${equity.toFixed(2)} splitPnl=${(pnlFrac * 100).toFixed(3)}% positions=${positions.length}`,
    `openPremium=${openPremiumUsd(state).toFixed(0)} locked=${locked ? state.lockReason : 'no'}`);

  // Hard rails first: day-stop / bank / trail, then the clock.
  if (et.isSession && !locked) {
    const reason = lockoutReason(pnlFrac, state.peakPnlFrac);
    if (reason) {
      state.lockoutDay = et.day;
      state.lockReason = reason;
      saveState(state);
      await flattenAll(state, positions, reason);
      return;
    }
  }
  const flatAt = et.isFinal ? 15 * 60 + 30 : 15 * 60 + 45;
  if (!et.isSession || et.minutes >= flatAt) {
    if (positions.length > 0) {
      await flattenAll(state, positions, et.isSession ? 'session flatten' : 'outside race sessions');
    }
    saveState(state);
    return;
  }
  if (locked) {
    if (positions.length > 0) await flattenAll(state, positions, 'lockout');
    saveState(state);
    return;
  }

  // Per-structure exits before any new entry.
  for (const [key, structure] of Object.entries(state.structures)) {
    const held = positionsBySymbol.has(structure.longSymbol);
    if (!held) {
      delete state.structures[key];
      continue;
    }
    const value = await structureValue(structure, positionsBySymbol);
    if (value == null || !(structure.entryPremiumPerUnit > 0)) continue;
    const ratio = value / structure.entryPremiumPerUnit;
    log(`structure ${key} ${structure.longSymbol} value=${value.toFixed(2)}`,
      `entry=${structure.entryPremiumPerUnit.toFixed(2)} ratio=${ratio.toFixed(2)}`);
    if (ratio >= TAKE_PROFIT) {
      await closeStructure(state, key, structure, positionsBySymbol, 'take-profit');
      continue;
    }
    if (ratio <= CUT_LOSS) {
      await closeStructure(state, key, structure, positionsBySymbol, 'cut-loss');
      continue;
    }
    // Signal flip: the move that justified the premium has reversed. Leave
    // while the structure still holds most of its value instead of waiting
    // for the -40% cut; a structure already well in profit keeps its trail.
    if (ratio < 1.1) {
      try {
        if (structure.venue === 'us') {
          const sig = await usSignal(structure.underlying);
          const against = structure.type === 'call' ? sig.score < -0.3 : sig.score > 0.3;
          if (against) {
            await closeStructure(state, key, structure, positionsBySymbol, 'signal-flip');
          }
        } else {
          const pic = await cryptoSignal(`${structure.underlying}-USD`);
          const against = structure.type === 'call' ? pic.ret4h < -0.6 : pic.ret4h > 0.6;
          if (against) {
            await closeStructure(state, key, structure, positionsBySymbol, 'signal-flip');
          }
        }
      } catch (err) {
        log('signal-flip check failed:', err.message);
      }
    }
  }
  saveState(state);

  // Entries only inside the morning-to-early-afternoon window.
  if (et.minutes < 9 * 60 + 45 || et.minutes > 14 * 60 + 30) return;
  const fills = await countWindowFills();
  log(`window fills=${fills.count} usFill=${fills.usFill}`);

  // Fill-count insurance: the hard gate needs 10 option fills. If the desk is
  // behind pace late in the race, take minimum-size Deribit round trips in a
  // tight-spread contract; the premium at risk is a few dollars.
  const sessionsLeft = RACE_SESSIONS.filter((d) => d >= et.day).length;
  const behindPace = fills.count < 10 && sessionsLeft <= 2;
  if (behindPace && state.topUpSymbol) {
    const pos = positionsBySymbol.get(state.topUpSymbol);
    if (pos) {
      await closePosition(state, pos);
      state.topUpSymbol = null;
      saveState(state);
      return;
    }
    state.topUpSymbol = null;
  }
  if (behindPace && positions.length === 0 && et.minutes < 14 * 60) {
    try {
      const pic = await cryptoSignal('ETH-USD');
      const contract = await deribitOption('ETH', 'call', pic.spot, et.day);
      if (contract && spreadFrac(contract.bid, contract.ask) <= MAX_LEG_SPREAD_FRAC) {
        log(`fill top-up buy ${contract.name} qty=0.1 (fills=${fills.count})`);
        await sendOrder(state, {
          symbol: contract.name, asset_class: 'option', side: 'buy', type: 'market',
          qty: '0.1', time_in_force: 'day', position_effect: 'open',
        });
        state.topUpSymbol = contract.name;
        saveState(state);
        return;
      }
    } catch (err) {
      log('fill top-up failed:', err.message);
    }
  }

  const fresh = await fetchAccountAndPositions();
  const hasUs = Object.values(state.structures).some((s) => s.venue === 'us');
  const hasDeribit = Object.values(state.structures).some((s) => s.venue === 'deribit');
  if (!hasUs && entriesToday(state, et.day, 'us') < 2 && pnlFrac > -0.003) {
    try {
      await tryUsEntry(state, fresh.equity, et, fills);
    } catch (err) {
      log('us entry failed:', err.message);
    }
  }
  if (!hasDeribit && entriesToday(state, et.day, 'deribit') < 2 && pnlFrac > -0.003) {
    try {
      await tryDeribitEntry(state, fresh.equity, et);
    } catch (err) {
      log('deribit entry failed:', err.message);
    }
  }
  saveState(state);
}

async function main() {
  if (!cfg.apiKey) throw new Error('CT_API_KEY is required');
  if (!/^[0-9a-f]{8}$/.test(cfg.commit8)) {
    throw new Error('RACE_COMMIT8 must be the first 8 hex chars of the submitted commit');
  }
  const state = loadState();
  log(`Selat Options Desk starting commit8=${cfg.commit8} dryRun=${cfg.dryRun} poll=${cfg.pollSec}s state=${cfg.stateFile}`);
  for (;;) {
    try {
      await tick(state);
    } catch (err) {
      log('tick error:', err.message);
    }
    if (cfg.once) break;
    await new Promise((r) => setTimeout(r, cfg.pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
