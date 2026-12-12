import { Feed } from './feed.js';
const REST = 'https://fapi.binance.com';

/** Binance USDT-M futures. Sync follows the official procedure: buffer events, fetch snapshot,
 *  drop u < lastUpdateId, require U <= lastUpdateId <= u on the first event, then pu == previous u. */
export class BinanceFeed extends Feed {
  private buf: any[] = [];
  private synced = false;
  private prevU = 0;
  private gen = 0;
  protected url() {
    const s = this.sym.toLowerCase();
    return `wss://fstream.binance.com/stream?streams=${s}@depth@100ms/${s}@aggTrade/${s}@forceOrder`;
  }
  protected open() { this.synced = false; this.buf = []; this.prevU = 0; this.sink.status(this.ex, 'SYNCING'); void this.snapshot(); }
  private async snapshot() {
    const g = ++this.gen;
    try {
      await new Promise((r) => setTimeout(r, 500)); // let events buffer first
      const r = await fetch(`${REST}/fapi/v1/depth?symbol=${this.sym}&limit=1000`);
      if (!r.ok) throw new Error('depth HTTP ' + r.status);
      const s: any = await r.json();
      if (g !== this.gen) return;
      this.sink.bookReset(this.ex);
      for (const [p, q] of s.bids) this.sink.level(this.ex, 'bid', +p, +q);
      for (const [p, q] of s.asks) this.sink.level(this.ex, 'ask', +p, +q);
      const lid = s.lastUpdateId;
      const evs = this.buf.filter((e) => e.u >= lid);
      this.buf = [];
      let first = true;
      for (const e of evs) {
        if (first) { if (e.U > lid) return this.resync(); first = false; }
        else if (e.pu !== this.prevU) return this.resync();
        this.apply(e);
      }
      this.synced = true;
      this.sink.status(this.ex, 'LIVE');
    } catch (e: any) {
      console.error('binance snapshot', e.message);
      setTimeout(() => g === this.gen && !this.stopped && void this.snapshot(), 2000);
    }
  }
  private apply(e: any) {
    for (const [p, q] of e.b) this.sink.level(this.ex, 'bid', +p, +q);
    for (const [p, q] of e.a) this.sink.level(this.ex, 'ask', +p, +q);
    this.prevU = e.u;
  }
  protected msg(m: any) {
    const d = m.data;
    if (!d) return;
    if (d.e === 'depthUpdate') {
      if (!this.synced) { this.buf.push(d); if (this.buf.length > 5000) this.buf.shift(); return; }
      if (this.prevU && d.pu !== this.prevU) return this.resync(); // sequence gap
      this.apply(d);
    } else if (d.e === 'aggTrade') {
      this.sink.trade({ ex: this.ex, price: +d.p, qty: +d.q, side: d.m ? 'sell' : 'buy', ts: d.T });
    } else if (d.e === 'forceOrder') {
      const o = d.o; // SELL order = long position liquidated
      this.sink.liq({ ex: this.ex, price: +o.ap || +o.p, qty: +o.z || +o.q, pos: o.S === 'SELL' ? 'long' : 'short', ts: o.T });
    }
  }
  protected startPollers() {
    this.every(async () => {
      try {
        const [o, t]: any[] = await Promise.all([
          fetch(`${REST}/fapi/v1/openInterest?symbol=${this.sym}`).then((r) => r.json()),
          fetch(`${REST}/fapi/v1/ticker/24hr?symbol=${this.sym}`).then((r) => r.json()),
        ]);
        const price = +t.lastPrice;
        if (!isFinite(price)) return;
        this.sink.ticker(this.ex, { price, chg: +t.priceChangePercent, vol: +t.quoteVolume, oiUsd: +o.openInterest * price, ts: Date.now() });
      } catch (e: any) { console.error('binance poll', e.message); }
    }, 5000);
  }
}
