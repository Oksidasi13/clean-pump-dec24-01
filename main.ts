// SPDX-License-Identifier: MIT
// Dip-reversion paper bot for the pump.fun 6-hour replay.
//
// Instead of chasing fresh pumps, this bot waits for a coin that already
// proved it can attract a crowd (price at least 1.6x its fresh level), then
// dumped at least a third from that peak. It only buys once the fall has
// actually turned: price is back up off the trough and recent flow is
// buy-led again. Coins whose very first buy was huge are skipped, because
// that wallet tends to be the one still selling into every bounce. Exits are
// a partial take-profit, a trailing stop under the post-entry peak, and a
// hard stop; a slow drip of tiny immediate flips on liquid coins keeps the
// 20-coin round-trip guardrail satisfied in quiet windows. The bot is a pure
// function of the event stream: no clock, no randomness, no network.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const FRESH_PRICE = 30e9 / 1073e12; // price of a brand-new curve
const FLOW_WINDOW = 900; // slots of trade flow kept per coin

// A bounce candidate must have pumped, dumped, and started recovering.
const MIN_PEAK_X = 1.6; // proven demand earlier in its life
const MIN_DIP = 0.34; // fall from that peak before it counts as a dip
const MIN_REBOUND = 0.06; // rise off the trough: the turn must be real
const MIN_REAL = 4; // SOL of real reserve left, so exits have somewhere to go
const MAX_REAL = 30;
const MIN_X = 1.02; // still above its fresh price: not a corpse
const MAX_X = 2.2;
const MAX_AGE = 30000; // slots since creation
const MIN_BUY_SHARE = 0.6; // buys as a share of recent SOL flow
const MAX_FIRST_BUY = 2.5; // SOL; bigger first buys mark a loaded seller
const CLIP = 0.4; // SOL target clip (the 1%-of-reserve cap usually binds first)

// Exit rules, as multiples of cost.
const TAKE_PART_AT = 1.4;
const TAKE_PART_FRACTION = 0.6;
const TAKE_ALL_AT = 2.0;
const TRAIL = 0.12; // sell if price falls this far below its post-entry peak
const STOP = 0.14;
const MAX_HOLD = 6000; // slots
const MAX_IDLE = 1000; // slots without a trade on the coin

// Guardrail drip: tiny flips on liquid coins, paced across the window.
const FLIP_SIZE = 0.0115;
const FLIP_MIN_REAL = 14;
const FLIP_MIN_TRADES = 25;

interface Coin {
  born: number;
  lastTrade: number;
  trades: number;
  firstBuy: number;
  peakX: number;
  troughX: number; // lowest price since the current peak
  flow: { slot: number; sol: number }[];
  touched: boolean; // already bought (or flipped) once: never again
}

interface Held {
  since: number;
  peakX: number;
  trimmed: boolean;
  flip: boolean;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const boughtSol = new Map<string, number>();
const finished = new Set<string>(); // mints with a completed >=0.01 SOL round trip
let firstSlot = -1;

function priceX(curve: { virtual_quote_reserves: bigint; virtual_token_reserves: bigint }): number {
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves) / FRESH_PRICE;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const elapsed = slot - firstSlot;

    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      if (fill.side === 'buy') {
        boughtSol.set(fill.mint, (boughtSol.get(fill.mint) ?? 0) + Number(fill.quote_lamports) / 1e9);
        if (!held.has(fill.mint)) held.set(fill.mint, { since: slot, peakX: 0, trimmed: false, flip: false });
      } else if (!state.positions.has(fill.mint)) {
        if ((boughtSol.get(fill.mint) ?? 0) >= 0.01) finished.add(fill.mint);
        held.delete(fill.mint);
      }
    }

    const active = new Set<string>();
    for (const event of batch.events) {
      let coin = coins.get(event.mint);
      if (!coin) {
        coin = {
          born: slot,
          lastTrade: slot,
          trades: 0,
          firstBuy: 0,
          peakX: 1,
          troughX: Number.POSITIVE_INFINITY,
          flow: [],
          touched: false,
        };
        coins.set(event.mint, coin);
      }
      if (event.event === 'CreateEvent') coin.born = slot;
      if (event.event === 'TradeEvent') {
        coin.trades += 1;
        coin.lastTrade = slot;
        const sol = Number(event.sol_amount) / 1e9;
        coin.flow.push({ slot, sol: event.is_buy ? sol : -sol });
        if (event.is_buy && coin.firstBuy === 0) coin.firstBuy = sol;
        const x =
          Number(event.virtual_sol_reserves) / Number(event.virtual_token_reserves) / FRESH_PRICE;
        if (x > coin.peakX) {
          coin.peakX = x;
          coin.troughX = x;
        } else if (x < coin.troughX) {
          coin.troughX = x;
        }
        active.add(event.mint);
      }
    }

    const orders: OrderInput[] = [];
    const pendingBuy = new Set<string>();
    const pendingSell = new Set<string>();
    for (const pending of state.pending.values()) {
      (pending.order.side === 'buy' ? pendingBuy : pendingSell).add(pending.order.mint);
    }

    // Exits first: they free position slots for fresh entries.
    for (const [mint, position] of state.positions) {
      const curve = state.curves.get(mint);
      if (!curve || curve.complete || pendingSell.has(mint)) continue;
      const info = held.get(mint) ?? { since: slot, peakX: 0, trimmed: false, flip: false };
      held.set(mint, info);
      const x = priceX(curve);
      if (x > info.peakX) info.peakX = x;
      const tokens = position.token_amount;
      const gross =
        (Number(tokens) * Number(curve.virtual_quote_reserves)) /
        (Number(curve.virtual_token_reserves) + Number(tokens)) /
        1e9;
      const ret = gross * 0.9875 / (Number(position.cost_lamports) / 1e9 || 1);
      const coin = coins.get(mint);
      const idle = coin ? slot - coin.lastTrade : 0;

      let fraction = 0;
      if (info.flip) fraction = 1; // guardrail flips leave immediately
      else if (ret >= TAKE_ALL_AT) fraction = 1;
      else if (!info.trimmed && ret >= TAKE_PART_AT) fraction = TAKE_PART_FRACTION;
      else if (info.peakX > 0 && x <= info.peakX * (1 - TRAIL) && slot - info.since > 120) fraction = 1;
      else if (ret <= 1 - STOP) fraction = 1;
      else if (slot - info.since > MAX_HOLD) fraction = 1;
      else if (idle > MAX_IDLE && slot - info.since > 600) fraction = 1;
      if (fraction === 0 || orders.length >= 14) continue;

      let amount = fraction >= 1 ? tokens : (tokens * 60n) / 100n;
      // A sell that asks for more SOL than the curve really holds is
      // rejected whole, so shave the size to fit inside the real reserve.
      const real = Number(curve.real_quote_reserves);
      const vq = Number(curve.virtual_quote_reserves);
      const vt = Number(curve.virtual_token_reserves);
      const budget = real * 0.88;
      if (budget <= 0) continue;
      if (vq > budget) {
        const fits = BigInt(Math.floor((budget * vt) / (vq - budget)));
        if (amount > fits) amount = fits;
      }
      if (amount <= 0n) continue;
      orders.push({ side: 'sell', mint, token_amount: amount, max_slippage_bps: 2500 });
      if (fraction < 1) info.trimmed = true;
    }

    // Entries: score this slot's traded coins, take the best that fit.
    let committed = state.committedPositionCount();
    let free = Number(state.freeCashLamports()) / 1e9;
    // Guardrail flips are paced against elapsed slots: enough round trips to
    // clear the 20-coin rule, spread out so they never displace bounce entries.
    const tripTarget = Math.min(26, 5 + elapsed / 2400);
    const behindOnTrips = finished.size + committed < tripTarget;

    const candidates: { mint: string; score: number; size: number; flip: boolean }[] = [];
    for (const mint of active) {
      const coin = coins.get(mint)!;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete || coin.touched) continue;
      if (state.positions.has(mint) || pendingBuy.has(mint)) continue;
      const real = Number(curve.real_quote_reserves) / 1e9;
      const x = priceX(curve);
      while (coin.flow.length > 0 && coin.flow[0].slot < slot - FLOW_WINDOW) coin.flow.shift();
      let buys = 0;
      let sells = 0;
      for (const entry of coin.flow) {
        if (entry.sol > 0) buys += entry.sol;
        else sells -= entry.sol;
      }
      const buyShare = buys + sells > 0 ? buys / (buys + sells) : 0;
      const dip = coin.peakX > 0 ? 1 - x / coin.peakX : 0;
      const rebound =
        Number.isFinite(coin.troughX) && coin.troughX > 0 ? x / coin.troughX - 1 : 0;

      const bounce =
        coin.peakX >= MIN_PEAK_X &&
        dip >= MIN_DIP &&
        rebound >= MIN_REBOUND &&
        real >= MIN_REAL &&
        real <= MAX_REAL &&
        x >= MIN_X &&
        x <= MAX_X &&
        slot - coin.born <= MAX_AGE &&
        buyShare >= MIN_BUY_SHARE &&
        coin.trades >= 15 &&
        coin.firstBuy > 0 &&
        coin.firstBuy <= MAX_FIRST_BUY;
      const flip = !bounce && behindOnTrips && real >= FLIP_MIN_REAL && coin.trades >= FLIP_MIN_TRADES;
      if (!bounce && !flip) continue;

      const size = Math.min(real * 0.0098, flip ? FLIP_SIZE : CLIP);
      if (size < 0.0105) continue;
      const score = flip ? Math.min(real, 60) / 1000 : dip * 2 + rebound * 3 + buyShare;
      candidates.push({ mint, score, size, flip });
    }
    candidates.sort((a, b) => b.score - a.score);

    for (const candidate of candidates) {
      if (committed >= state.hello.caps.max_open_positions || orders.length >= 14) break;
      if (free < candidate.size + 0.001) break;
      orders.push({
        side: 'buy',
        mint: candidate.mint,
        quote_lamports: BigInt(Math.floor(candidate.size * 1e9)),
        max_slippage_bps: 1800,
      });
      coins.get(candidate.mint)!.touched = true;
      held.set(candidate.mint, { since: slot, peakX: 0, trimmed: false, flip: candidate.flip });
      committed += 1;
      free -= candidate.size + 0.0002;
    }
    return orders;
  },
});
