import { Feed } from './feed.js';

/** Bybit V5 linear. Orderbook: snapshot then deltas; u===1 means service-restart snapshot.
 *  Deltas must arrive with u = previous u + 1, otherwise we reconnect and re-sync. */
export class BybitFeed extends Feed {
  private lastU = 0;
  private t: any = {};
  protected url() { return 'wss://stream.bybit.com/v5/public/linear'; }
  protected pingMsg() { return '{"op":"ping"}'; }
  protected open() {
    this.lastU = 0;
    this.sink.status(this.ex, 'SYNCING');
    const s = this.sym;
    this.ws!.send(JSON.stringify({ op: 'subscribe', args: [`orderbook.200.${s}`, `publicTrade.${s}`, `tickers.${s}`, `allLiquidation.${s}`] }));
  }
  protected msg(m: any) {
    const topic: string | undefined = m.topic;
    if (!topic) return;
    const d = m.data;
    if (topic.startsWith('orderbook')) {
      const snap = m.type === 'snapshot' || d.u === 1;
      if (snap) { this.sink.bookReset(this.ex); }
      else if (!this.lastU || d.u !== this.lastU + 1) return this.resync();
      for (const [p, q] of d.b) this.sink.level(this.ex, 'bid', +p, +q);
      for (const [p, q] of d.a) this.sink.level(this.ex, 'ask', +p, +q);
      this.lastU = d.u;
      if (snap) this.sink.status(this.ex, 'LIVE');
    } else if (topic.startsWith('publicTrade')) {
      for (const x of d) this.sink.trade({ ex: this.ex, price: +x.p, qty: +x.v, side: x.S === 'Buy' ? 'buy' : 'sell', ts: x.T });
    } else if (topic.startsWith('tickers')) {
      Object.assign(this.t, d);
      const n = (v: any) => (v === undefined || !isFinite(+v) ? undefined : +v);
      this.sink.ticker(this.ex, { price: n(this.t.lastPrice), chg: n(this.t.price24hPcnt) === undefined ? undefined : +this.t.price24hPcnt * 100, vol: n(this.t.turnover24h), oiUsd: n(this.t.openInterestValue), ts: Date.now() });
    } else if (topic.startsWith('allLiquidation')) {
      for (const x of Array.isArray(d) ? d : [d]) // S = side of the liquidated position
        this.sink.liq({ ex: this.ex, price: +x.p, qty: +x.v, pos: x.S === 'Buy' ? 'long' : 'short', ts: x.T });
    }
  }
}
