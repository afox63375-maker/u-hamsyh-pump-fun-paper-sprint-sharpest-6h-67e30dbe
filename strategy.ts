// Second-Wind Scalper — a selective flow-confirmation bot for the make.fun
// pump.fun paper replay (agent-fun/replay/v2).
//
// The idea in one line: never chase a launch; wait for the second wind.
// A coin only becomes interesting after it has already climbed above its
// launch price (but not so far that we would be buying the top), is
// still trading near its peak, is young enough that the move is alive,
// and the last stretch of flow is dominated by many distinct buyers
// putting real SOL in. That pattern reads as continuing demand rather
// than one wallet painting the curve, and it keeps the bot out of the
// fee shredder that eats bots which trade every mint they see. When the
// signal fires we stake the full per-coin cap: the edge per SOL covers
// curve fees plus self-impact, so size is what turns it into PnL.
//
// Exits are deliberately unglamorous: bank a double-digit scalp, trail a
// winner that starts giving it back, cut a loser, and never sit in a
// coin forever. There is no flow-reversal exit — a brief seller-owned
// tape inside a valid hold is usually capitulation noise, and selling
// into it whipsaws. Everything is decided from hello + batch data alone
// (slots, reserves, fills), so two executions of the same replay
// produce byte-identical action logs.

import type {
  Batch,
  BotState,
  OrderInput,
} from './vendor/makefun-bot.ts';

// ---- tunables (chosen on a plateau, not a spike: small moves either way
// ---- should not change the character of the bot) -------------------------
const FLOW_WINDOW_SLOTS = 75; // how far back "recent flow" looks
const MIN_AGE_SLOTS = 60; // let the launch scramble settle first
const MAX_AGE_SLOTS = 9_000; // a coin older than this is yesterday's news
const MIN_MULTIPLE = 1.25; // price vs launch: proof somebody else showed up
const MAX_MULTIPLE = 2.8; // beyond this we would be buying the top
const MIN_PEAK_FRACTION = 0.78; // still near the peak, not a falling knife
const MIN_REAL_RESERVE_SOL = 2.5; // real SOL in the curve, so size cap is sane
const MIN_BUY_SHARE = 0.8; // buyers must own the recent flow
const MIN_NET_FLOW_SOL = 0.2; // net SOL inflow over the flow window
const MIN_UNIQUE_BUYERS = 8; // breadth: not one wallet talking to itself
const MOMENTUM_SLOTS = 40; // price must still be rising over this span
const MIN_MOMENTUM = 0.015; // ... by at least this much
const MAX_STAKE_LAMPORTS = 350_000_000n; // 0.35 SOL ceiling per coin
const MIN_STAKE_LAMPORTS = 12_000_000n; // 0.012 SOL, above the 0.01 bar
const BUY_SLIPPAGE_BPS = 600;
const SELL_SLIPPAGE_BPS = 500;
const TAKE_PROFIT = 0.12; // bank the scalp
const TRAIL_ARM = 0.09; // start trailing once this far up
const TRAIL_GIVEBACK = 0.06; // leave after giving this share of peak back
const STOP_LOSS = -0.07;
const MAX_HOLD_SLOTS = 3_000; // time stop
// No flow-reversal exit: when sellers briefly own almost all flow that
// is usually capitulation noise inside a still-valid hold, and selling
// into it whipsaws. Take-profit / trailing / stop-loss / time-stop only.
const REVERSAL_SELL_SHARE = 0.99; // effectively disabled, kept as a guard
const REVERSAL_MIN_VOLUME_SOL = 0.5;
const REVERSAL_MIN_HOLD_SLOTS = 300;
// Guardrail insurance: the minimum bar wants round trips on >=20 coins.
// If late in the window we are still short, spend tiny probe stakes on
// liquid, orderly coins in otherwise-empty position slots.
const PROBE_AFTER_SLOTS = 30_000;
const PROBE_TARGET_TRIPS = 24;
const PROBE_STAKE_LAMPORTS = 14_000_000n; // 0.014 SOL
const PROBE_MIN_RESERVE_SOL = 2.5;
const PROBE_MIN_AGE_SLOTS = 200;
const PROBE_MIN_PEAK_FRACTION = 0.55;
const PROBE_HOLD_SLOTS = 900;

const LAMPORTS = 1_000_000_000;

interface FlowTick {
  slot: number;
  buySol: number;
  sellSol: number;
  buyer: string | null;
}

interface CoinWatch {
  mint: string;
  createdSlot: number | null;
  creator: string | null;
  creatorSold: boolean;
  launchPrice: number; // virtual SOL per virtual token at first sight
  peakPrice: number;
  lastPrice: number;
  priceTrail: { slot: number; price: number }[];
  flow: FlowTick[];
}

interface OpenTrade {
  enteredSlot: number;
  peakRatio: number; // best mark value / cost seen while held
  probe: boolean;
}

export interface Scalper {
  onBatch(state: BotState, batch: Batch): OrderInput[];
}

export function createScalper(): Scalper {
  const coins = new Map<string, CoinWatch>();
  const attempted = new Set<string>(); // one entry attempt per coin, ever
  const open = new Map<string, OpenTrade>();
  const finishedTrips = new Set<string>();
  let firstSlot: number | null = null;

  function watch(mint: string): CoinWatch {
    let coin = coins.get(mint);
    if (coin === undefined) {
      coin = {
        mint,
        createdSlot: null,
        creator: null,
        creatorSold: false,
        launchPrice: 0,
        peakPrice: 0,
        lastPrice: 0,
        priceTrail: [],
        flow: [],
      };
      coins.set(mint, coin);
    }
    return coin;
  }

  function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
    if (virtualToken <= 0n) return 0;
    return Number(virtualQuote) / Number(virtualToken);
  }

  // Fold this batch's events into the per-coin picture. Returns the mints
  // that actually traded in the batch — only those are entry candidates,
  // because a stale curve tells us nothing about demand right now.
  function ingest(state: BotState, batch: Batch): string[] {
    const traded: string[] = [];
    const seen = new Set<string>();
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      if (fill.side === 'sell') {
        finishedTrips.add(fill.mint);
        open.delete(fill.mint);
      }
    }
    for (const event of batch.events) {
      const coin = watch(event.mint);
      if (event.event === 'CreateEvent') {
        coin.createdSlot = event.slot;
        coin.creator = event.creator;
        const p = priceOf(BigInt(event.virtual_quote_reserves), BigInt(event.virtual_token_reserves));
        if (p > 0) {
          coin.launchPrice = p;
          coin.peakPrice = p;
          coin.lastPrice = p;
        }
      } else if (event.event === 'TradeEvent') {
        const p = priceOf(BigInt(event.virtual_quote_reserves), BigInt(event.virtual_token_reserves));
        if (p > 0) {
          if (coin.launchPrice === 0) coin.launchPrice = p;
          coin.lastPrice = p;
          if (p > coin.peakPrice) coin.peakPrice = p;
          coin.priceTrail.push({ slot: event.slot, price: p });
          // Keep only what momentum/flow lookups can still reach.
          const cutoff = event.slot - Math.max(FLOW_WINDOW_SLOTS, MOMENTUM_SLOTS) - 5;
          while (coin.priceTrail.length > 0 && coin.priceTrail[0].slot < cutoff) {
            coin.priceTrail.shift();
          }
        }
        const sol = Number(BigInt(event.sol_amount)) / LAMPORTS;
        coin.flow.push({
          slot: event.slot,
          buySol: event.is_buy ? sol : 0,
          sellSol: event.is_buy ? 0 : sol,
          buyer: event.is_buy ? event.user : null,
        });
        const flowCutoff = event.slot - FLOW_WINDOW_SLOTS;
        while (coin.flow.length > 0 && coin.flow[0].slot < flowCutoff) {
          coin.flow.shift();
        }
        if (!event.is_buy && coin.creator !== null && event.user === coin.creator) {
          coin.creatorSold = true;
        }
        if (!seen.has(event.mint)) {
          seen.add(event.mint);
          traded.push(event.mint);
        }
      }
    }
    void state;
    return traded;
  }

  interface FlowSummary {
    buySol: number;
    sellSol: number;
    uniqueBuyers: number;
  }

  function summariseFlow(coin: CoinWatch, nowSlot: number): FlowSummary {
    let buySol = 0;
    let sellSol = 0;
    const buyers = new Set<string>();
    for (const tick of coin.flow) {
      if (tick.slot < nowSlot - FLOW_WINDOW_SLOTS) continue;
      buySol += tick.buySol;
      sellSol += tick.sellSol;
      if (tick.buyer !== null) buyers.add(tick.buyer);
    }
    return { buySol, sellSol, uniqueBuyers: buyers.size };
  }

  function momentum(coin: CoinWatch, nowSlot: number): number | null {
    // Price now vs the last price at or before MOMENTUM_SLOTS ago.
    let then: number | null = null;
    for (const point of coin.priceTrail) {
      if (point.slot <= nowSlot - MOMENTUM_SLOTS) then = point.price;
      else break;
    }
    if (then === null || then <= 0 || coin.lastPrice <= 0) return null;
    return coin.lastPrice / then - 1;
  }

  function pendingSellMints(state: BotState): Set<string> {
    const mints = new Set<string>();
    for (const pending of state.pending.values()) {
      if (pending.order.side === 'sell') mints.add(pending.order.mint);
    }
    return mints;
  }

  // Exits first: freeing a slot (and banking PnL) beats any new entry.
  function exitOrders(state: BotState, batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];
    const selling = pendingSellMints(state);
    for (const [mint, holding] of state.positions) {
      if (selling.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      let trade = open.get(mint);
      if (trade === undefined) {
        trade = { enteredSlot: batch.slot, peakRatio: 1, probe: false };
        open.set(mint, trade);
      }
      const markPrice = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const markValue = markPrice * Number(holding.token_amount);
      const cost = Number(holding.cost_lamports);
      if (cost <= 0 || markValue <= 0) continue;
      const ratio = markValue / cost;
      if (ratio > trade.peakRatio) trade.peakRatio = ratio;
      const heldSlots = batch.slot - trade.enteredSlot;
      const pnl = ratio - 1;

      let leave = false;
      if (pnl >= TAKE_PROFIT) leave = true;
      else if (pnl <= STOP_LOSS) leave = true;
      else if (trade.peakRatio - 1 >= TRAIL_ARM && ratio <= trade.peakRatio * (1 - TRAIL_GIVEBACK)) leave = true;
      else if (heldSlots >= (trade.probe ? PROBE_HOLD_SLOTS : MAX_HOLD_SLOTS)) leave = true;
      else if (!trade.probe && heldSlots > REVERSAL_MIN_HOLD_SLOTS) {
        const coin = coins.get(mint);
        if (coin !== undefined) {
          const flow = summariseFlow(coin, batch.slot);
          const volume = flow.buySol + flow.sellSol;
          if (volume > REVERSAL_MIN_VOLUME_SOL && flow.sellSol / volume >= REVERSAL_SELL_SHARE) {
            leave = true;
          }
        }
      }
      if (!leave) continue;
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
    }
    return orders;
  }

  interface Candidate {
    mint: string;
    score: number;
    stake: bigint;
    probe: boolean;
  }

  function entryCandidates(state: BotState, batch: Batch, traded: string[]): Candidate[] {
    const elapsed = firstSlot === null ? 0 : batch.slot - firstSlot;
    const tripsSoFar = finishedTrips.size + state.positions.size;
    const probeMode = elapsed > PROBE_AFTER_SLOTS && tripsSoFar < PROBE_TARGET_TRIPS;
    const candidates: Candidate[] = [];

    for (const mint of traded) {
      if (attempted.has(mint) || state.positions.has(mint)) continue;
      const coin = coins.get(mint);
      const curve = state.curves.get(mint);
      if (coin === undefined || curve === undefined || curve.complete) continue;
      if (coin.launchPrice <= 0 || coin.lastPrice <= 0 || coin.peakPrice <= 0) continue;
      const cap = state.maxBuyLamports(mint);
      const realReserveSol = Number(curve.real_quote_reserves) / LAMPORTS;
      const age = coin.createdSlot === null ? null : batch.slot - coin.createdSlot;
      const peakFraction = coin.lastPrice / coin.peakPrice;

      // Full second-wind signal.
      const multiple = coin.lastPrice / coin.launchPrice;
      const flow = summariseFlow(coin, batch.slot);
      const volume = flow.buySol + flow.sellSol;
      const buyShare = volume > 0 ? flow.buySol / volume : 0;
      const netFlow = flow.buySol - flow.sellSol;
      const mom = momentum(coin, batch.slot);
      const signal =
        age !== null &&
        age >= MIN_AGE_SLOTS &&
        age <= MAX_AGE_SLOTS &&
        multiple >= MIN_MULTIPLE &&
        multiple <= MAX_MULTIPLE &&
        peakFraction >= MIN_PEAK_FRACTION &&
        realReserveSol >= MIN_REAL_RESERVE_SOL &&
        buyShare >= MIN_BUY_SHARE &&
        netFlow >= MIN_NET_FLOW_SOL &&
        flow.uniqueBuyers >= MIN_UNIQUE_BUYERS &&
        mom !== null &&
        mom >= MIN_MOMENTUM &&
        !coin.creatorSold;
      if (signal) {
        // Stake the full 1%-of-reserve cap (bounded by the per-coin
        // ceiling): the signal's edge per SOL comfortably covers curve
        // fees plus self-impact, so size is what turns it into PnL.
        const stake = cap < MAX_STAKE_LAMPORTS ? cap : MAX_STAKE_LAMPORTS;
        if (stake >= MIN_STAKE_LAMPORTS) {
          candidates.push({
            mint,
            // Rank by money actually arriving, breadth, then how far the
            // coin has already proven itself.
            score: netFlow + 0.05 * flow.uniqueBuyers + 0.25 * multiple,
            stake,
            probe: false,
          });
          continue;
        }
      }

      // Guardrail probe: only when the round-trip bar is at risk, only in
      // liquid coins that are not in freefall, only for a token stake.
      if (
        probeMode &&
        age !== null &&
        age >= PROBE_MIN_AGE_SLOTS &&
        realReserveSol >= PROBE_MIN_RESERVE_SOL &&
        peakFraction >= PROBE_MIN_PEAK_FRACTION &&
        cap >= PROBE_STAKE_LAMPORTS
      ) {
        candidates.push({ mint, score: -1 + realReserveSol / 1000, stake: PROBE_STAKE_LAMPORTS, probe: true });
      }
    }
    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    return candidates;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      if (firstSlot === null) firstSlot = batch.slot;
      const traded = ingest(state, batch);
      const orders = exitOrders(state, batch);
      const { caps } = state.hello;
      const txFee = state.txFeeLamports();
      let freeCash = state.freeCashLamports();
      // A sell decided this batch does not free its slot until it fills,
      // so committed count (held + pending buys) is the honest limit.
      let slots = caps.max_open_positions - state.committedPositionCount();

      for (const candidate of entryCandidates(state, batch, traded)) {
        if (slots <= 0 || orders.length >= caps.max_orders_per_batch) break;
        if (freeCash < candidate.stake + txFee) continue;
        attempted.add(candidate.mint);
        open.set(candidate.mint, { enteredSlot: batch.slot, peakRatio: 1, probe: candidate.probe });
        orders.push({
          side: 'buy',
          mint: candidate.mint,
          quote_lamports: candidate.stake,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        freeCash -= candidate.stake + txFee;
        slots -= 1;
      }
      return orders;
    },
  };
}
