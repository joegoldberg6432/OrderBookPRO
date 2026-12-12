# NORDVEX | ORDERFLOW PRO

Live crypto order-flow terminal for Binance USDT-M and Bybit V5 linear perpetuals.
Node/TypeScript backend (persistent WebSockets, analytics) + single-page canvas UI served by the same process.

## Run
```bash
npm install
npm run dev            # http://localhost:3000
npm run build && npm start   # production
```
Requires Node >= 20 and outbound access to `fstream.binance.com`, `fapi.binance.com`, `stream.bybit.com`, `api.bybit.com`.
**No API keys are used** (public endpoints only). If you ever add keys, put them in server env vars with READ-ONLY permission; never in `public/`.

## Env (see `.env.example`)
`PORT`, `WALL_MIN_USD`, `WHALE_FLOOR_USD`.

## Deploy (SUGA.APP)
Deploy as a long-running Node service (needs persistent WebSocket support, not serverless):
build `npm install && npm run build`, start `npm start`, listen on `$PORT`, health check `/healthz`.

## Architecture
- `src/feed.ts` reconnect with backoff, 15 s silence watchdog, ping.
- `src/binance.ts` / `src/bybit.ts` snapshot + delta sync with sequence validation (Binance `U/u/pu`, Bybit `u` continuity); any gap triggers reconnect and a fresh snapshot. A disconnected exchange clears its book and shows DISCONNECTED.
- `src/engine.ts` one engine per symbol (shared by clients): books, trades/CVD, OI, liquidations, spoof tracker, clusters, whale tracker, scoring, estimated-liquidation model.
- `src/server.ts` HTTP + `/stream` WebSocket (state pushed every 500 ms), `/api/symbols`, `/healthz`.

## Methodology notes
- Buyer/seller power = distance-weighted resting liquidity (configurable decay). It is NOT dominance.
- Market control uses executed-trade delta (1m/5m), price-vs-OI, liquidations, executed whale flow, absorption. Intelligence adds clusters and modelled liquidation proximity. Unavailable inputs show N/A and are excluded from the score; spoof activity lowers confidence.
- Spoof score (0-100) is probabilistic: short lifetime, withdrawn while still far from price, repeated appearances, size. Walls consumed by executed trades are excluded.
- Estimated liquidation levels are a MODEL (assumed leverage mix 5-100x, entries at recent candle prices, levels not yet traded through). They are not real positions.
- State is in memory: CVD is since the process/symbol session started; there is no database yet.
