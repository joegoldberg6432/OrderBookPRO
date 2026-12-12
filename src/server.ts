import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { WebSocketServer, WebSocket } from 'ws';
import { Engine, Sel, TF, EXS } from './engine.js';
import { Ex } from './types.js';

const PORT = Number(process.env.PORT || 3000);
let symbols = new Map<string, Ex[]>();

async function loadSymbols() {
  const m = new Map<string, Ex[]>();
  const add = (s: string, e: Ex) => m.set(s, [...(m.get(s) || []), e]);
  try {
    const r: any = await (await fetch('https://fapi.binance.com/fapi/v1/exchangeInfo')).json();
    for (const s of r.symbols) if (s.contractType === 'PERPETUAL' && s.quoteAsset === 'USDT' && s.status === 'TRADING') add(s.symbol, 'binance');
  } catch (e: any) { console.error('binance symbols', e.message); }
  try {
    const r: any = await (await fetch('https://api.bybit.com/v5/market/instruments-info?category=linear&limit=1000')).json();
    for (const s of r.result.list) if (s.contractType === 'LinearPerpetual' && s.quoteCoin === 'USDT' && s.status === 'Trading') add(s.symbol, 'bybit');
  } catch (e: any) { console.error('bybit symbols', e.message); }
  if (m.size) symbols = m;
}
void loadSymbols();
setInterval(loadSymbols, 30 * 60 * 1000);

const reg = new Map<string, { eng: Engine; refs: number; kill?: NodeJS.Timeout }>();
function acquire(sym: string) {
  let r = reg.get(sym);
  if (!r) {
    const listed = symbols.get(sym) ?? (symbols.size ? null : EXS);
    if (!listed) return null;
    r = { eng: new Engine(sym, listed), refs: 0 }; reg.set(sym, r);
  }
  if (r.kill) { clearTimeout(r.kill); r.kill = undefined; }
  r.refs++; return r;
}
function release(sym: string) {
  const r = reg.get(sym); if (!r) return;
  if (--r.refs <= 0) r.kill = setTimeout(() => { r.eng.dispose(); reg.delete(sym); }, 30000);
}

const html = () => fs.readFileSync(path.join(process.cwd(), 'public', 'index.html'));
const server = http.createServer((req, res) => {
  if (req.url === '/healthz') { res.end('ok'); return; }
  if (req.url === '/api/symbols') {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify([...symbols].map(([s, e]) => ({ s, e })))); return;
  }
  res.setHeader('content-type', 'text/html; charset=utf-8'); res.end(html());
});

interface Client { ws: WebSocket; sym?: string; o: { ex: Sel; depth: number; tf: string; whaleUsd: number; decay: number } }
const clients = new Set<Client>();
const wss = new WebSocketServer({ server, path: '/stream' });
wss.on('connection', (ws) => {
  const c: Client = { ws, o: { ex: 'combined', depth: 20, tf: '1m', whaleUsd: 250000, decay: 0.002 } };
  clients.add(c);
  ws.on('message', (d) => {
    try {
      const m = JSON.parse(d.toString());
      if (m.type !== 'sub') return;
      const sym = String(m.symbol || '').toUpperCase();
      if (!/^[A-Z0-9]{2,24}USDT$/.test(sym)) throw new Error('invalid symbol');
      if (c.sym !== sym) { if (c.sym) release(c.sym); if (!acquire(sym)) throw new Error(sym + ' is not a listed USDT perpetual'); c.sym = sym; }
      c.o = {
        ex: ['binance', 'bybit', 'combined'].includes(m.ex) ? m.ex : 'combined',
        depth: [5, 10, 20, 50, 100, 200].includes(+m.depth) ? +m.depth : 20,
        tf: m.tf in TF ? m.tf : '1m',
        whaleUsd: Math.min(1e8, Math.max(1e4, +m.whaleUsd || 250000)),
        decay: Math.min(0.05, Math.max(0.0005, +m.decay || 0.002)),
      };
    } catch (e: any) { ws.send(JSON.stringify({ err: e.message })); }
  });
  ws.on('close', () => { clients.delete(c); if (c.sym) release(c.sym); });
});
setInterval(() => {
  for (const c of clients) {
    const r = c.sym ? reg.get(c.sym) : null;
    if (!r || c.ws.readyState !== 1 || c.ws.bufferedAmount > 1e6) continue;
    try { c.ws.send(JSON.stringify(r.eng.snapshot(c.o))); } catch (e: any) { console.error('snapshot', e.message); }
  }
}, 500);
server.listen(PORT, () => console.log(`NORDVEX ORDERFLOW PRO on :${PORT}`));
process.on('uncaughtException', (e) => console.error('uncaught', e));
process.on('unhandledRejection', (e) => console.error('unhandled', e));
