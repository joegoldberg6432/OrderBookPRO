import { Ex, Status, Trade, Liq, Sink, Tick } from './types.js';
import { Feed } from './feed.js';
import { BinanceFeed } from './binance.js';
import { BybitFeed } from './bybit.js';

export type Sel = Ex | 'combined';
export const EXS: Ex[] = ['binance', 'bybit'];
const num = (k: string, d: number) => Number(process.env[k] ?? d);
const MIN_WALL = num('WALL_MIN_USD', 100000);
const WHALE_FLOOR = num('WHALE_FLOOR_USD', 50000);
export const TF: Record<string, number> = { '1m': 6e4, '3m': 18e4, '5m': 3e5, '15m': 9e5, '30m': 18e5, '1h': 36e5, '4h': 144e5 };
const BY: Record<string, string> = { '1m': '1', '3m': '3', '5m': '5', '15m': '15', '30m': '30', '1h': '60', '4h': '240' };
type Lv = [number, number];
type Candle = [number, number, number, number, number, number, number]; // t,o,h,l,c,vol,buyVol(0 if unknown)
type Comp = { n: string; s: number | null; w: number; note: string };
async function jget(url: string): Promise<any> {
  const r = await fetch(url), t = await r.text();
  try { return JSON.parse(t); } catch { throw new Error(`HTTP ${r.status} ${t.slice(0, 90).replace(/\s+/g, ' ')}`); }
}
const usd = (n: number) => (n >= 1e6 ? (n / 1e6).toFixed(2) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(0) + 'K' : n.toFixed(0));

class Book {
  bids = new Map<number, number>();
  asks = new Map<number, number>();
  set(side: 'bid' | 'ask', p: number, q: number) { const m = side === 'bid' ? this.bids : this.asks; q > 0 ? m.set(p, q) : m.delete(p); }
  clear() { this.bids.clear(); this.asks.clear(); }
  top(side: 'bid' | 'ask', n: number): Lv[] {
    const m = side === 'bid' ? this.bids : this.asks;
    return [...m].sort(side === 'bid' ? (a, b) => b[0] - a[0] : (a, b) => a[0] - b[0]).slice(0, n);
  }
  best(side: 'bid' | 'ask'): number | null {
    let b: number | null = null;
    for (const p of (side === 'bid' ? this.bids : this.asks).keys()) if (b === null || (side === 'bid' ? p > b : p < b)) b = p;
    return b;
  }
}

interface Spoof { key: string; ex: Ex; side: 'bid' | 'ask'; price: number; size: number; first: number; since: number; appear: number; cancels: number; last: number; active: boolean; dist: number; life: number }
/** Probabilistic spoof score 0-100: short lifetime, cancelled while still far from price, repeated, large. */
const spoofScore = (r: Spoof) => {
  const life = r.life ? (r.life < 5e3 ? 1 : r.life < 3e4 ? 0.7 : r.life < 12e4 ? 0.4 : 0.1) : 0.2;
  const dist = Math.min(1, r.dist / 0.05);
  const rep = Math.min(1, (r.appear - 1 + r.cancels) / 6);
  const size = Math.min(1, r.size / (MIN_WALL * 10));
  return Math.round(100 * (0.3 * life + 0.25 * dist + 0.3 * rep + 0.15 * size));
};

// ESTIMATION MODEL (not real positions): assumed leverage mix and entries at recent candle typical prices.
const LEV: [number, number][] = [[5, 0.1], [10, 0.25], [25, 0.3], [50, 0.2], [100, 0.15]];
const MMR = 0.005;
function estLiq(c: Candle[], price: number) {
  if (c.length < 10 || !price) return [];
  const n = c.length, minL = new Array(n + 1).fill(Infinity), maxH = new Array(n + 1).fill(-Infinity);
  for (let i = n - 1; i >= 0; i--) { minL[i] = Math.min(minL[i + 1], c[i][3]); maxH[i] = Math.max(maxH[i + 1], c[i][2]); }
  const band = price * 0.001, m = new Map<string, number>();
  for (let i = 0; i < n; i++) {
    const e = (c[i][2] + c[i][3] + c[i][4]) / 3, w = c[i][5];
    for (const [L, lw] of LEV) {
      const ll = e * (1 - 1 / L + MMR), sl = e * (1 + 1 / L - MMR);
      if (ll < price && minL[i + 1] > ll) { const k = 'l' + Math.round(ll / band); m.set(k, (m.get(k) || 0) + w * lw); } // not yet traded through
      if (sl > price && maxH[i + 1] < sl) { const k = 's' + Math.round(sl / band); m.set(k, (m.get(k) || 0) + w * lw); }
    }
  }
  const mx = Math.max(...m.values(), 1);
  const out = [...m].map(([k, v]) => ({ p: +k.slice(1) * band, side: k[0] === 'l' ? 'long' : 'short', i: v / mx, mag: false })).filter((x) => x.i > 0.08);
  for (const s of ['long', 'short']) out.filter((x) => x.side === s).sort((a, b) => b.i - a.i).slice(0, 2).forEach((x) => (x.mag = true)); // potential magnets
  return out;
}

function finish(cs: Comp[], pen: number, L: [string, string, string]) {
  const av = cs.filter((c) => c.s != null), W = av.reduce((a, c) => a + c.w, 0);
  if (W < 0.3) return { label: 'N/A', buyer: null, seller: null, conf: null, comps: cs };
  const t = av.reduce((a, c) => a + c.w * c.s!, 0) / W, sg = Math.sign(t);
  const ag = av.filter((c) => Math.sign(c.s!) === sg).reduce((a, c) => a + c.w, 0) / W;
  const tw = cs.reduce((a, c) => a + c.w, 0);
  const conf = (100 * (0.6 * Math.min(1, Math.abs(t) / 0.4) + 0.4 * ag)) * (1 - pen) * (W / tw); // less data = less confidence
  return { label: t > 0.12 ? L[0] : t < -0.12 ? L[1] : L[2], buyer: Math.round(50 + 50 * t), seller: Math.round(50 - 50 * t), conf: Math.round(conf), comps: cs };
}

export class Engine implements Sink {
  books: Record<Ex, Book> = { binance: new Book(), bybit: new Book() };
  st: Record<Ex, { s: Status; ts: number; msg?: string }> = { binance: { s: 'DISCONNECTED', ts: 0 }, bybit: { s: 'DISCONNECTED', ts: 0 } };
  tk: Record<Ex, Tick> = { binance: { ts: 0 }, bybit: { ts: 0 } };
  lp: Partial<Record<Ex, number>> = {};
  oiH: Record<Ex, [number, number][]> = { binance: [], bybit: [] };
  trades: Trade[] = []; whaleT: Trade[] = []; liqs: Liq[] = []; events: any[] = [];
  cvd: Record<Ex, number> = { binance: 0, bybit: 0 };
  cvdS: [number, number, number][] = []; px: [number, number][] = [];
  hits = new Map<string, number>(); spoof = new Map<string, Spoof>(); cl = new Map<string, { ts: number; miss: number }>();
  candles = new Map<string, { c: Candle[]; loading: boolean; err?: string }>();
  feeds: Feed[] = []; timers: NodeJS.Timeout[] = []; born = Date.now(); lastClr = Date.now();

  constructor(public sym: string, public listed: Ex[]) {
    for (const e of EXS) if (!listed.includes(e)) this.st[e] = { s: 'DISCONNECTED', ts: Date.now(), msg: 'not listed on this exchange' };
    if (listed.includes('binance')) this.feeds.push(new BinanceFeed('binance', sym, this));
    if (listed.includes('bybit')) this.feeds.push(new BybitFeed('bybit', sym, this));
    this.feeds.forEach((f) => f.start());
    this.timers.push(setInterval(() => this.tick(), 250), setInterval(() => this.sample(), 1000));
  }
  dispose() { this.feeds.forEach((f) => f.stop()); this.timers.forEach(clearInterval); }
  ev(type: string, text: string, ex?: Ex) { this.events.unshift({ ts: Date.now(), type, text, ex }); if (this.events.length > 200) this.events.pop(); }

  // ---- Sink ----
  status(ex: Ex, s: Status, msg?: string) { const p = this.st[ex].s; this.st[ex] = { s, ts: Date.now(), msg }; if (p !== s) this.ev(s === 'LIVE' ? 'conn' : 'warn', `${ex} ${s}${msg ? ' ' + msg : ''}`, ex); }
  bookReset(ex: Ex) { this.books[ex].clear(); }
  level(ex: Ex, side: 'bid' | 'ask', p: number, q: number) { this.books[ex].set(side, p, q); }
  trade(t: Trade) {
    const n = t.price * t.qty;
    this.trades.push(t); this.lp[t.ex] = t.price;
    this.cvd[t.ex] += t.side === 'buy' ? n : -n;
    const hk = `${t.ex}:${t.price}`; this.hits.set(hk, (this.hits.get(hk) || 0) + n);
    if (n >= WHALE_FLOOR) { this.whaleT.unshift(t); if (this.whaleT.length > 300) this.whaleT.pop(); if (n >= 250000) this.ev('whale', `${t.ex} market ${t.side} $${usd(n)} @ ${t.price}`, t.ex); }
    for (const [key, v] of this.candles) {
      const [ex, tf] = key.split(':');
      if (ex !== t.ex || v.loading) continue;
      const bt = Math.floor(t.ts / TF[tf]) * TF[tf];
      if (!v.c.length) { v.c.push([bt, t.price, t.price, t.price, t.price, t.qty, t.side === 'buy' ? t.qty : 0]); continue; } // history unavailable: build live
      const k = v.c[v.c.length - 1];
      if (k[0] === bt) { k[2] = Math.max(k[2], t.price); k[3] = Math.min(k[3], t.price); k[4] = t.price; k[5] += t.qty; if (k[6] || t.side === 'buy') k[6] += t.side === 'buy' ? t.qty : 0; }
      else if (bt > k[0]) { v.c.push([bt, t.price, t.price, t.price, t.price, t.qty, t.side === 'buy' ? t.qty : 0]); if (v.c.length > 400) v.c.shift(); }
    }
  }
  liq(l: Liq) { this.liqs.push(l); if (this.liqs.length > 500) this.liqs.shift(); this.ev('liq', `${l.ex} ${l.pos.toUpperCase()} liquidated $${usd(l.price * l.qty)} @ ${l.price}`, l.ex); }
  ticker(ex: Ex, t: Tick) {
    const c = this.tk[ex];
    for (const k of ['price', 'chg', 'vol', 'oiUsd'] as const) if (t[k] !== undefined) c[k] = t[k];
    c.ts = t.ts;
    if (t.oiUsd) { const h = this.oiH[ex]; if (!h.length || t.ts - h[h.length - 1][0] >= 5000) h.push([t.ts, t.oiUsd]); while (h.length && h[0][0] < t.ts - 36e5) h.shift(); }
  }

  // ---- background analytics ----
  private sample() {
    const now = Date.now();
    this.cvdS.push([now, this.cvd.binance, this.cvd.bybit]); if (this.cvdS.length > 900) this.cvdS.shift();
    const p = this.lp.binance ?? this.lp.bybit ?? this.tk.binance.price ?? this.tk.bybit.price;
    if (p) { this.px.push([now, p]); while (this.px.length && this.px[0][0] < now - 6e5) this.px.shift(); }
    const i = this.trades.findIndex((t) => t.ts >= now - 3e5); if (i > 0) this.trades.splice(0, i);
    if (now - this.lastClr > 12e4) { this.hits.clear(); this.lastClr = now; }
  }
  private tick() {
    const now = Date.now();
    for (const e of EXS) {
      if (this.st[e].s !== 'LIVE') continue;
      const bk = this.books[e], bb = bk.best('bid'), ba = bk.best('ask');
      if (!bb || !ba) continue;
      const mid = (bb + ba) / 2;
      for (const side of ['bid', 'ask'] as const) {
        const m = side === 'bid' ? bk.bids : bk.asks, lv = bk.top(side, 100);
        const ns = lv.map(([p, q]) => p * q).sort((a, b) => a - b);
        const th = Math.max(MIN_WALL, 6 * (ns[ns.length >> 1] || 0)); // wall = >=6x median level, above floor
        const seen = new Set<string>();
        for (const [p, q] of lv) {
          const u = p * q; if (u < th) continue;
          const k = `${e}:${side}:${p}`; seen.add(k);
          const r = this.spoof.get(k);
          if (!r) this.spoof.set(k, { key: k, ex: e, side, price: p, size: u, first: now, since: now, appear: 1, cancels: 0, last: 0, active: true, dist: Math.abs(p - mid) / mid * 100, life: 0 });
          else { if (!r.active) { r.active = true; r.appear++; r.since = now; } r.size = Math.max(r.size, u); r.dist = Math.abs(p - mid) / mid * 100; }
        }
        for (const r of this.spoof.values()) {
          if (r.ex !== e || r.side !== side || !r.active || seen.has(r.key)) continue;
          if ((m.get(r.price) || 0) * r.price >= th * 0.5) continue; // still resting
          r.active = false; r.last = now; r.life = now - r.since;
          if ((this.hits.get(`${e}:${r.price}`) || 0) >= r.size * 0.5) { this.spoof.delete(r.key); this.ev('whale', `${e} ${side} wall $${usd(r.size)} @ ${r.price} consumed by executed trades`, e); continue; }
          r.cancels++;
          const s = spoofScore(r);
          if (s >= 60 && r.dist >= 0.01) this.ev('spoof', `Suspected spoof (probabilistic ${s}): ${side} wall $${usd(r.size)} @ ${r.price} withdrawn after ${(r.life / 1e3).toFixed(1)}s, ${r.dist.toFixed(2)}% from price`, e);
        }
      }
    }
    for (const [k, r] of this.spoof) if (!r.active && now - r.last > 18e5) this.spoof.delete(k);
    // cluster formation / disappearance (combined live book)
    const live = EXS.filter((e) => this.st[e].s === 'LIVE'), c = live.length ? this.clusters(live) : null;
    if (c && now - this.born > 10000) {
      const cur = new Set<string>();
      for (const s of ['bid', 'ask'] as const) for (const x of c[s]) if (x.str >= 2.5) {
        const k = `${s}:${x.k}`; cur.add(k);
        if (!this.cl.has(k)) this.ev('cluster', `${s} cluster formed ~${x.p.toPrecision(7)} $${usd(x.usd)} (${x.dist.toFixed(2)}% away)`);
        this.cl.set(k, { ts: now, miss: 0 });
      }
      for (const [k, v] of this.cl) if (!cur.has(k) && ++v.miss > 8) { this.cl.delete(k); this.ev('cluster', `${k.split(':')[0]} cluster dissolved`); }
    }
  }
  private lv(exs: Ex[], side: 'bid' | 'ask', n: number): Lv[] {
    if (exs.length === 1) return this.books[exs[0]].top(side, n);
    const m = new Map<number, number>();
    for (const e of exs) for (const [p, q] of (side === 'bid' ? this.books[e].bids : this.books[e].asks)) m.set(p, (m.get(p) || 0) + q);
    return [...m].sort(side === 'bid' ? (a, b) => b[0] - a[0] : (a, b) => a[0] - b[0]).slice(0, n);
  }
  private clusters(live: Ex[]) {
    const b = this.lv(live, 'bid', 200), a = this.lv(live, 'ask', 200);
    if (!b.length || !a.length) return null;
    const mid = (b[0][0] + a[0][0]) / 2, band = mid * 0.0005;
    const f = (arr: Lv[]) => {
      const m = new Map<number, number>();
      for (const [p, q] of arr) { const k = Math.round(p / band); m.set(k, (m.get(k) || 0) + p * q); }
      const avg = [...m.values()].reduce((x, y) => x + y, 0) / (m.size || 1);
      return [...m].sort((x, y) => y[1] - x[1]).slice(0, 5).map(([k, u]) => ({ k, p: k * band, usd: u, dist: ((k * band - mid) / mid) * 100, str: u / avg }));
    };
    return { bid: f(b), ask: f(a), mid };
  }
  private candlesFor(ex: Ex, tf: string) {
    const key = `${ex}:${tf}`; let v = this.candles.get(key);
    if (!v) { v = { c: [], loading: true }; this.candles.set(key, v); void this.seed(ex, tf, key, v); }
    return v;
  }
  private async seed(ex: Ex, tf: string, key: string, v: { c: Candle[]; loading: boolean; err?: string }) {
    try {
      if (ex === 'binance') {
        const r: any = await jget(`https://fapi.binance.com/fapi/v1/klines?symbol=${this.sym}&interval=${tf}&limit=300`);
        if (!Array.isArray(r)) throw new Error(r?.msg || 'unexpected response (region blocked?)');
        v.c = r.map((k: any) => [k[0], +k[1], +k[2], +k[3], +k[4], +k[5], +k[9]]);
      } else {
        const r: any = await jget(`https://api.bybit.com/v5/market/kline?category=linear&symbol=${this.sym}&interval=${BY[tf]}&limit=300`);
        if (!Array.isArray(r?.result?.list)) throw new Error(r?.retMsg || 'unexpected response');
        v.c = r.result.list.reverse().map((k: any) => [+k[0], +k[1], +k[2], +k[3], +k[4], +k[5], 0]);
      }
    } catch (e: any) { v.err = 'candle history failed: ' + e.message; console.error(ex, v.err); }
    v.loading = false;
  }

  snapshot(o: { ex: Sel; depth: number; tf: string; whaleUsd: number; decay: number }) {
    const now = Date.now(), exs: Ex[] = o.ex === 'combined' ? EXS : [o.ex];
    const live = exs.filter((e) => this.st[e].s === 'LIVE');
    const bids = this.lv(live, 'bid', 200), asks = this.lv(live, 'ask', 200);
    const mid = bids.length && asks.length ? (bids[0][0] + asks[0][0]) / 2 : null;
    const lpx = live.map((e) => this.lp[e]).find((x) => x) ?? live.map((e) => this.tk[e].price).find((x) => x) ?? mid;
    const out: any = { ts: now, sym: this.sym, ex: o.ex, up: Math.round((now - this.born) / 1000), status: this.st, price: live.length ? lpx : null,
      chg: live.map((e) => this.tk[e].chg).find((x) => x !== undefined) ?? null,
      vol: live.some((e) => this.tk[e].vol !== undefined) ? live.reduce((a, e) => a + (this.tk[e].vol || 0), 0) : null };
    const rows = (a: Lv[]) => { let c = 0; return a.slice(0, o.depth).map(([p, q]) => { const u = p * q; c += u; return [p, q, u, c]; }); };
    out.book = { bids: rows(bids), asks: rows(asks) };
    let imb: number | null = null;
    if (mid) {
      const w = (a: Lv[]) => a.slice(0, o.depth).reduce((s, [p, q]) => s + (p * q) / (1 + (Math.abs(p - mid) / mid) / o.decay), 0);
      const wb = w(bids), wa = w(asks);
      imb = (wb - wa) / (wb + wa);
      out.power = { buy: Math.round((wb / (wb + wa)) * 100), sell: Math.round((wa / (wb + wa)) * 100) };
      const tick = mid * 0.0002, lad = new Map<number, [number, number]>();
      bids.forEach(([p, q]) => { const k = Math.round(p / tick), v = lad.get(k) || [0, 0]; v[0] += p * q; lad.set(k, v); });
      asks.forEach(([p, q]) => { const k = Math.round(p / tick), v = lad.get(k) || [0, 0]; v[1] += p * q; lad.set(k, v); });
      const c0 = Math.round(mid / tick), lr: number[][] = [];
      for (let k = c0 + 30; k >= c0 - 30; k--) { const v = lad.get(k) || [0, 0]; lr.push([k * tick, v[0], v[1]]); }
      out.ladder = { rows: lr };
    }
    const clu = live.length ? this.clusters(live) : null;
    out.clusters = clu;
    // whales: resting vs executed kept separate
    const resting: any[] = [];
    for (const e of live) for (const side of ['bid', 'ask'] as const) for (const [p, q] of this.books[e].top(side, 200)) if (p * q >= o.whaleUsd) resting.push({ ex: e, side, p, usd: p * q });
    out.whales = { resting: resting.sort((a, b) => b.usd - a.usd).slice(0, 25), trades: this.whaleT.filter((t) => exs.includes(t.ex) && t.price * t.qty >= o.whaleUsd).slice(0, 40).map((t) => ({ ts: t.ts, ex: t.ex, side: t.side, p: t.price, usd: t.price * t.qty })) };
    // executed flow
    const win = (ms: number) => { let b = 0, s = 0; for (let i = this.trades.length - 1; i >= 0; i--) { const t = this.trades[i]; if (t.ts < now - ms) break; if (!live.includes(t.ex)) continue; t.side === 'buy' ? (b += t.price * t.qty) : (s += t.price * t.qty); } return [b, s]; };
    const [b1, s1] = win(6e4), [b5, s5] = win(3e5), warm = (now - this.born) / 1000 < 300;
    const prev4 = b5 + s5 - (b1 + s1);
    out.flow = { b1, s1, b5, s5, warm, acc: !warm && prev4 > 0 ? (b1 + s1) / (prev4 / 4) - 1 : null,
      cvd: live.length ? live.reduce((a, e) => a + this.cvd[e], 0) : null,
      series: this.cvdS.slice(-300).map(([t, b, y]) => [t, live.reduce((a, e) => a + (e === 'binance' ? b : y), 0)]) };
    // open interest
    const oiNow = (e: Ex) => this.tk[e].oiUsd ?? null;
    const oiOld = (e: Ex) => { const h = this.oiH[e]; for (let i = h.length - 1; i >= 0; i--) if (h[i][0] <= now - 3e5) return h[i][1]; return null; };
    const cur = live.length && live.every((e) => oiNow(e) !== null) ? live.reduce((a, e) => a + oiNow(e)!, 0) : null;
    const old = live.length && live.every((e) => oiOld(e) !== null) ? live.reduce((a, e) => a + oiOld(e)!, 0) : null;
    const oichg = cur !== null && old ? (cur / old - 1) * 100 : null;
    const pAt = (ms: number) => { for (let i = this.px.length - 1; i >= 0; i--) if (this.px[i][0] <= now - ms) return this.px[i][1]; return null; };
    const p5 = pAt(3e5), p1 = pAt(6e4);
    const pchg5 = p5 && lpx ? (lpx / p5 - 1) * 100 : null, pchg1 = p1 && lpx ? (lpx / p1 - 1) * 100 : null;
    const mkey = pchg5 !== null && oichg !== null && Math.abs(pchg5) >= 0.01 && Math.abs(oichg) >= 0.001 ? (pchg5 > 0 ? 'UP' : 'DN') + '_' + (oichg > 0 ? 'UP' : 'DN') : null;
    out.oi = { usd: cur, chg: oichg, pchg: pchg5, per: Object.fromEntries(EXS.map((e) => [e, oiNow(e)])) };
    out.matrix = mkey;
    // scoring
    const dl = (b: number, s: number) => (b + s > 0 ? (b - s) / (b + s) : null);
    const d1 = dl(b1, s1), d5 = dl(b5, s5);
    let wB = 0, wS = 0; for (const t of this.whaleT) if (t.ts >= now - 3e5 && live.includes(t.ex)) (t.side === 'buy' ? (wB += t.price * t.qty) : (wS += t.price * t.qty));
    let lL = 0, lS = 0; for (const l of this.liqs) if (l.ts >= now - 3e5 && live.includes(l.ex)) (l.pos === 'long' ? (lL += l.price * l.qty) : (lS += l.price * l.qty));
    const oiS = mkey ? { UP_UP: 0.5, UP_DN: 0.2, DN_UP: -0.5, DN_DN: -0.2 }[mkey as 'UP_UP'] : null;
    const abs = d1 !== null && pchg1 !== null ? (d1 < -0.3 && pchg1 >= -0.01 ? 0.6 : d1 > 0.3 && pchg1 <= 0.01 ? -0.6 : null) : null;
    const base: Comp[] = [
      { n: 'Weighted book imbalance', s: imb, w: 0.15, note: 'resting liquidity only; can be spoofed' },
      { n: 'Aggressive delta 1m', s: d1, w: 0.2, note: 'executed market buys vs sells' },
      { n: 'Aggressive delta 5m', s: d5, w: 0.2, note: warm ? 'partial window (warming up)' : 'executed market buys vs sells' },
      { n: 'Price vs OI (5m)', s: oiS, w: 0.15, note: mkey ? mkey.replace('_', ' / OI ') : 'needs 5m of OI and price history' },
      { n: 'Liquidations 5m', s: lS + lL > 0 ? (lS - lL) / (lS + lL) : null, w: 0.1, note: 'shorts liquidated = buy pressure' },
      { n: 'Executed whale flow 5m', s: wB + wS > 0 ? (wB - wS) / (wB + wS) : null, w: 0.1, note: `trades >= $${usd(WHALE_FLOOR)}` },
      { n: 'Absorption', s: abs, w: 0.1, note: abs === null ? 'not triggered' : abs > 0 ? 'sell flow absorbed, price holds' : 'buy flow absorbed, price stalls' },
    ];
    let cs: number | null = null;
    if (clu) { const nb = clu.bid.filter((x) => Math.abs(x.dist) <= 1).reduce((a, x) => a + x.usd, 0), na = clu.ask.filter((x) => Math.abs(x.dist) <= 1).reduce((a, x) => a + x.usd, 0); cs = nb + na > 0 ? (nb - na) / (nb + na) : null; }
    const ce: Ex = o.ex === 'combined' ? (this.listed.includes('binance') && (this.st.binance.s === 'LIVE' || !this.listed.includes('bybit')) ? 'binance' : 'bybit') : o.ex;
    const cv = this.candlesFor(ce, o.tf);
    const est = lpx ? estLiq(cv.c, lpx) : [];
    let up = 0, dn = 0; for (const x of est) { const d = Math.abs(x.p - lpx!) / lpx! * 100 + 0.1; x.side === 'short' ? (up += x.i / d) : (dn += x.i / d); }
    const spoofActive = [...this.spoof.values()].filter((r) => live.includes(r.ex) && r.active && r.cancels > 0 && r.dist >= 0.01 && spoofScore(r) >= 50).length;
    const pen = Math.min(0.3, 0.1 * spoofActive);
    out.control = finish(base, pen, ['BUYERS IN CONTROL', 'SELLERS IN CONTROL', 'BALANCED / NO CLEAR CONTROL']);
    out.intel = finish([...base,
      { n: 'Liquidity clusters (+-1%)', s: cs, w: 0.1, note: 'bid vs ask cluster size near price' },
      { n: 'Liquidation proximity (est.)', s: up + dn > 0 ? (up - dn) / (up + dn) : null, w: 0.1, note: 'modelled liq magnets above vs below' }], pen, ['BUYERS DOMINANT', 'SELLERS DOMINANT', 'NEUTRAL / MIXED']);
    out.intel.spoofPenalty = pen;
    // spoof table
    out.spoof = [...this.spoof.values()].filter((r) => exs.includes(r.ex) && r.cancels > 0 && r.dist >= 0.01).sort((a, b) => b.last - a.last).slice(0, 25).map((r) => ({
      ex: r.ex, side: r.side, p: r.price, usd: r.size, first: r.first, last: r.last, n: r.appear, cancels: r.cancels, freq: r.cancels / Math.max(1, r.appear), dist: r.dist, score: spoofScore(r), active: r.active,
      why: `Wall of $${usd(r.size)} seen ${r.appear}x, withdrawn ${r.cancels}x (last lifetime ${(r.life / 1e3).toFixed(1)}s) at ${r.dist.toFixed(2)}% from price without matching executed volume. Probabilistic signal, not confirmed manipulation.` }));
    out.events = this.events.filter((e) => !e.ex || exs.includes(e.ex)).slice(0, 60);
    // chart
    out.chart = { ex: ce, tf: o.tf, candles: cv.c.slice(-120), err: cv.err, loading: cv.loading, est,
      liq: this.liqs.filter((l) => exs.includes(l.ex)).slice(-150).map((l) => ({ ts: l.ts, p: l.price, usd: l.price * l.qty, pos: l.pos, ex: l.ex, recent: now - l.ts < 3e5 })) };
    return out;
  }
}
