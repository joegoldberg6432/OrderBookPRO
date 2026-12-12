export type Ex = 'binance' | 'bybit';
export type Status = 'CONNECTING' | 'SYNCING' | 'LIVE' | 'DISCONNECTED';
export interface Trade { ex: Ex; price: number; qty: number; side: 'buy' | 'sell'; ts: number }
/** pos = which position was liquidated */
export interface Liq { ex: Ex; price: number; qty: number; pos: 'long' | 'short'; ts: number }
export interface Tick { price?: number; chg?: number; vol?: number; oiUsd?: number; ts: number }
export interface Sink {
  status(ex: Ex, s: Status, msg?: string): void;
  bookReset(ex: Ex): void;
  level(ex: Ex, side: 'bid' | 'ask', price: number, qty: number): void;
  trade(t: Trade): void;
  liq(l: Liq): void;
  ticker(ex: Ex, t: Tick): void;
}
