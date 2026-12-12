import WebSocket from 'ws';
import { Ex, Sink } from './types.js';

/** Base WebSocket feed: exponential-backoff reconnect + silence watchdog (heartbeat). */
export abstract class Feed {
  protected ws?: WebSocket;
  protected stopped = false;
  private attempt = 0;
  private last = 0;
  private timers: NodeJS.Timeout[] = [];
  constructor(protected ex: Ex, protected sym: string, protected sink: Sink) {}
  protected abstract url(): string;
  protected abstract open(): void;
  protected abstract msg(m: any): void;
  protected pingMsg(): string | undefined { return undefined; }
  protected startPollers(): void {}
  protected every(fn: () => void, ms: number) { fn(); this.timers.push(setInterval(fn, ms)); }
  start() {
    this.connect();
    this.timers.push(setInterval(() => {
      if (this.stopped || !this.ws) return;
      if (Date.now() - this.last > 15000) { this.ws.terminate(); return; } // silent socket -> reconnect
      const p = this.pingMsg();
      if (p && this.ws.readyState === 1) this.ws.send(p);
    }, 10000));
    this.startPollers();
  }
  private connect() {
    this.sink.status(this.ex, 'CONNECTING');
    const ws = (this.ws = new WebSocket(this.url()));
    ws.on('open', () => { this.last = Date.now(); this.attempt = 0; this.open(); });
    ws.on('message', (d) => {
      this.last = Date.now();
      try { this.msg(JSON.parse(d.toString())); } catch (e: any) { console.error(this.ex, 'message error', e.message); }
    });
    ws.on('error', (e) => console.error(this.ex, 'ws error', e.message));
    ws.on('close', () => {
      this.sink.status(this.ex, 'DISCONNECTED');
      this.sink.bookReset(this.ex); // never show a stale book
      if (this.stopped) return;
      setTimeout(() => !this.stopped && this.connect(), Math.min(30000, 500 * 2 ** this.attempt++));
    });
  }
  /** Drop the socket; the close handler reconnects and re-syncs from a fresh snapshot. */
  protected resync() { this.ws?.terminate(); }
  stop() { this.stopped = true; this.timers.forEach(clearInterval); this.ws?.terminate(); }
}
