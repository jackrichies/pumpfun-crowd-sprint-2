// Crowd Sprint, second running: the same selective crowd rule that was
// backtested for the first Pump.fun paper sprint, rewritten for this window.
// A mint earns a real stake only when at least eleven distinct wallets other
// than its creator buy inside its first three slots. Everything else is
// ignored until the halfway guardrail, which spends tiny probes so the
// twenty-coin minimum bar stays reachable in a quiet tape.
import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000n;
const MAIN_STAKE = LAMPORTS / 5n; // 0.2 SOL
const PROBE_STAKE = 11_000_000n; // 0.011 SOL, just over the 0.01 round-trip bar
const CROWD_NEEDED = 11;
const CROWD_WINDOW_SLOTS = 3;
const TAKE_PROFIT_BPS = 11_500n; // exit at +15% of cost
const STOP_LOSS_BPS = 8_800n; // exit at -12% of cost
const MAX_HOLD_SLOTS = 120;
const HALF_WINDOW_SLOTS = 27_000; // about half of a six-hour replay
const COIN_TARGET = 24;
const SLIPPAGE_BPS = 1_500;

interface MintWatch {
  bornSlot: number;
  creator: string;
  earlyBuyers: Set<string>;
  entered: boolean;
}

const watched = new Map<string, MintWatch>();
const entrySlot = new Map<string, number>();
const exiting = new Set<string>();
let firstSlot: number | null = null;
let enteredCount = 0;

function watchFor(mint: string, slot: number, creator: string): MintWatch {
  let watch = watched.get(mint);
  if (!watch) {
    watch = { bornSlot: slot, creator, earlyBuyers: new Set(), entered: false };
    watched.set(mint, watch);
  }
  return watch;
}

function positionValue(state: BotState, mint: string): bigint | null {
  const holding = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (!holding || !curve || curve.virtual_token_reserves === 0n) return null;
  return (holding.token_amount * curve.virtual_quote_reserves) / curve.virtual_token_reserves;
}

function shouldExit(state: BotState, mint: string, creatorSold: Set<string>): boolean {
  const holding = state.positions.get(mint);
  if (!holding || exiting.has(mint)) return false;
  if (creatorSold.has(mint)) return true;
  const since = entrySlot.get(mint);
  if (since !== undefined && state.slot - since >= MAX_HOLD_SLOTS) return true;
  const value = positionValue(state, mint);
  if (value === null || holding.cost_lamports === 0n) return false;
  const scaled = value * 10_000n;
  if (scaled >= holding.cost_lamports * TAKE_PROFIT_BPS) return true;
  if (scaled <= holding.cost_lamports * STOP_LOSS_BPS) return true;
  return false;
}

function tryBuy(
  state: BotState,
  orders: OrderInput[],
  mint: string,
  stake: bigint,
): boolean {
  const cap = state.maxBuyLamports(mint);
  const amount = stake < cap ? stake : cap;
  if (amount < PROBE_STAKE) return false;
  if (state.freeCashLamports() < amount + state.txFeeLamports()) return false;
  if (state.committedPositionCount() + orders.length >= state.hello.caps.max_open_positions) {
    return false;
  }
  orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: SLIPPAGE_BPS });
  entrySlot.set(mint, state.slot);
  enteredCount += 1;
  return true;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  if (firstSlot === null) firstSlot = batch.slot;
  const orders: OrderInput[] = [];
  const creatorSold = new Set<string>();

  for (const fill of batch.fills) {
    if (fill.side === 'sell') exiting.delete(fill.mint);
  }

  for (const event of batch.events) {
    if (event.event === 'CreateEvent') {
      watchFor(event.mint, event.slot, event.creator);
    } else if (event.event === 'TradeEvent') {
      const watch = watchFor(event.mint, event.slot, event.creator);
      if (!event.is_buy && event.user === watch.creator) creatorSold.add(event.mint);
      if (
        event.is_buy &&
        event.user !== watch.creator &&
        event.slot - watch.bornSlot < CROWD_WINDOW_SLOTS
      ) {
        watch.earlyBuyers.add(event.user);
      }
    }
  }

  for (const mint of [...state.positions.keys()]) {
    if (!shouldExit(state, mint, creatorSold)) continue;
    const holding = state.positions.get(mint);
    if (!holding) continue;
    orders.push({
      side: 'sell',
      mint,
      token_amount: holding.token_amount,
      max_slippage_bps: SLIPPAGE_BPS,
    });
    exiting.add(mint);
  }

  const halfway = batch.slot - firstSlot >= HALF_WINDOW_SLOTS;
  for (const [mint, watch] of watched) {
    if (watch.entered || state.positions.has(mint)) continue;
    const crowd = watch.earlyBuyers.size >= CROWD_NEEDED;
    const probe =
      halfway &&
      enteredCount < COIN_TARGET &&
      watch.earlyBuyers.size >= 3 &&
      batch.slot - watch.bornSlot <= 30;
    if (!crowd && !probe) continue;
    if (tryBuy(state, orders, mint, crowd ? MAIN_STAKE : PROBE_STAKE)) {
      watch.entered = true;
    }
  }

  return orders.slice(0, state.hello.caps.max_orders_per_batch);
}

await runBot({ onBatch });
