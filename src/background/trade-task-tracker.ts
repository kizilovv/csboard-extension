/*
  Watches the offers trade tasks sent, reports what Steam says about them, and
  cancels the ones csboard has given up on.

  One step of the existing tracking pass, not a loop of its own: it rides the
  same alarm, the same Steam read session and — where the pass already read the
  sender's sent offers for P2P — the same list.

  What the reports are worth is spelled out on the server: a client's word
  about an offer state is never proof of delivery, nor of its absence, for
  money. The server checks inventories itself. These reports make the page
  catch up faster and drive the cancels, and that is all.
*/

import { getApiBase } from '../shared/config';
import { createLogger } from '../shared/logger';
import type { P2PTabCancelResult } from '../shared/p2p-send-protocol';
import {
  isLiveOfferState,
  parseTradeTaskWatchList,
  type SentOfferSnapshot,
  type TradeTaskWatchEntry,
  type TradeTaskWatchList,
} from '../shared/trade-task-protocol';
import { cancelOfferInTab } from './p2p-trade-cancel';
import { TRACK_PERIOD_FAST_MINUTES, registerP2PTrackAlarm } from './p2p-trade-tracker';

const logger = createLogger('trade-task-tracker');

/** Same ceiling as the P2P queue: a long backlog drains over passes, not twenty tabs at once. */
export const MAX_TRADE_TASK_CANCELS_PER_PASS = 5;
/** Single `GetTradeOffer` reads for ids the list did not contain, before the cancels. */
const MAX_SINGLE_READS_PER_PASS = 10;

/*
  A cancel Steam keeps refusing must not open a tab every three minutes for as
  long as the browser runs. Same budget and backoff as the P2P queue; the
  server still lists the offer and still has its own view of it.
*/
const CANCEL_ATTEMPTS_KEY = 'csboard_trade_task_cancel_attempts';
const MAX_CANCEL_ATTEMPTS = 6;
const CANCEL_BACKOFF_BASE_MS = 3 * 60_000;
const CANCEL_BACKOFF_CAP_MS = 6 * 60 * 60_000;

interface AttemptRecord { n: number; nextAt: number }
type AttemptMap = Record<string, AttemptRecord>;

export interface TradeTaskTrackerDeps {
  /** The pass's sent-offer list; memoized by the caller so P2P and this share one read. */
  readonly readSentOffers: () => Promise<ReadonlyArray<SentOfferSnapshot>>;
  /** A FRESH read, for the proof after cancelling. */
  readonly rereadSentOffers: () => Promise<ReadonlyArray<SentOfferSnapshot>>;
  /** One offer by id (`GetTradeOffer`); null or a throw means "not read". */
  readonly readOfferState: (steamTradeOfferId: string) => Promise<number | null>;
  readonly cancelOffer?: (steamTradeOfferId: string, ref: string) => Promise<P2PTabCancelResult>;
}

export interface TradeTaskTrackOutcome {
  readonly watched: number;
  readonly reported: number;
  readonly cancelled: number;
}

interface StateRow {
  offerId: string;
  steamTradeOfferId: string;
  state: number;
  timeUpdated?: number;
}

async function readWatchList(): Promise<TradeTaskWatchList> {
  const base = await getApiBase();
  let response: Response;
  try {
    response = await fetch(`${base}/trade-tasks/ext/watch`, {
      credentials: 'include',
      cache: 'no-store',
      headers: { Accept: 'application/json' },
    });
  } catch {
    return { watch: [], cancel: [] };
  }
  // 401 is a browser whose owner is not signed in to csboard. Silent: a timer runs this.
  if (!response.ok) return { watch: [], cancel: [] };
  try {
    return parseTradeTaskWatchList(await response.json());
  } catch {
    return { watch: [], cancel: [] };
  }
}

async function reportStates(states: readonly StateRow[]): Promise<void> {
  if (states.length === 0) return;
  try {
    const base = await getApiBase();
    const response = await fetch(`${base}/trade-tasks/ext/offer-state`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ states }),
    });
    if (!response.ok) logger.warn('Offer-state report refused', { status: response.status });
  } catch (error) {
    // The server is idempotent and the next pass reports every id again.
    logger.warn('Offer-state report failed', { error: String(error) });
  }
}

async function readAttempts(): Promise<AttemptMap> {
  try {
    const stored = await chrome.storage.local.get(CANCEL_ATTEMPTS_KEY);
    const value = stored?.[CANCEL_ATTEMPTS_KEY];
    return (value && typeof value === 'object') ? value as AttemptMap : {};
  } catch {
    return {};
  }
}

/** Pruned to what the server still lists, so a finished offer stops costing a row. */
async function writeAttempts(map: AttemptMap, live: ReadonlySet<string>): Promise<void> {
  const pruned: AttemptMap = {};
  for (const [id, record] of Object.entries(map)) if (live.has(id)) pruned[id] = record;
  try {
    await chrome.storage.local.set({ [CANCEL_ATTEMPTS_KEY]: pruned });
  } catch {
    // Unavailable storage only means a hopeless cancel is retried on the pass's pace.
  }
}

function backoffMs(attempt: number): number {
  return Math.min(CANCEL_BACKOFF_BASE_MS * (2 ** attempt), CANCEL_BACKOFF_CAP_MS);
}

function dedupe(entries: readonly TradeTaskWatchEntry[]): TradeTaskWatchEntry[] {
  const seen = new Set<string>();
  return entries.filter((entry) => {
    const key = `${entry.offerId}:${entry.steamTradeOfferId}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function listOf(offers: ReadonlyArray<SentOfferSnapshot>): Map<string, SentOfferSnapshot> {
  return new Map(offers.map((offer) => [offer.offerId, offer]));
}

export async function runTradeTaskTracking(deps: TradeTaskTrackerDeps): Promise<TradeTaskTrackOutcome> {
  const list = await readWatchList();
  const all = dedupe([...list.watch, ...list.cancel]);
  if (all.length === 0) return { watched: 0, reported: 0, cancelled: 0 };

  /*
    Anything out there keeps the pass fast. The P2P step re-registers the alarm
    from its own work earlier in the pass, so this runs after it and wins: a
    super offer's partners can accept at any second, and its leftovers are one
    tap from going through after csboard has stopped wanting them.
  */
  registerP2PTrackAlarm(TRACK_PERIOD_FAST_MINUTES);

  let byId: Map<string, SentOfferSnapshot>;
  try {
    byId = listOf(await deps.readSentOffers());
  } catch (error) {
    // The single reads below still settle up to their budget.
    logger.warn('Could not read sent offers for trade tasks', { error: String(error) });
    byId = new Map();
  }

  /*
    The list's state, or the offer read on its own when the list lacks it (it
    stops at the historical cutoff, and a read can come back partial). Still
    unknown after that: skipped, never guessed — an invented state about an
    offer is a claim this browser cannot support.
  */
  let singleReads = 0;
  const stateOf = async (
    entry: TradeTaskWatchEntry,
    from: Map<string, SentOfferSnapshot>,
    budgeted: boolean,
  ): Promise<StateRow | null> => {
    const listed = from.get(entry.steamTradeOfferId);
    if (listed && listed.state > 0) {
      return {
        offerId: entry.offerId,
        steamTradeOfferId: entry.steamTradeOfferId,
        state: listed.state,
        ...(listed.updatedAt ? { timeUpdated: listed.updatedAt } : {}),
      };
    }
    if (budgeted) {
      if (singleReads >= MAX_SINGLE_READS_PER_PASS) return null;
      singleReads += 1;
    }
    try {
      const state = await deps.readOfferState(entry.steamTradeOfferId);
      return state === null ? null : { offerId: entry.offerId, steamTradeOfferId: entry.steamTradeOfferId, state };
    } catch {
      return null;
    }
  };

  const states: StateRow[] = [];
  for (const entry of all) {
    const row = await stateOf(entry, byId, true);
    if (row) states.push(row);
  }
  await reportStates(states);

  const stateByKey = new Map(states.map((row) => [`${row.offerId}:${row.steamTradeOfferId}`, row.state]));
  const attempts = await readAttempts();
  const liveCancelIds = new Set(list.cancel.map((entry) => entry.offerId));
  const due = dedupe(list.cancel).filter((entry) => {
    if (!isLiveOfferState(stateByKey.get(`${entry.offerId}:${entry.steamTradeOfferId}`))) return false;
    const record = attempts[entry.offerId];
    return !record || (record.n < MAX_CANCEL_ATTEMPTS && Date.now() >= record.nextAt);
  });
  const batch = due.slice(0, MAX_TRADE_TASK_CANCELS_PER_PASS);
  if (batch.length === 0) {
    await writeAttempts(attempts, liveCancelIds);
    return { watched: all.length, reported: states.length, cancelled: 0 };
  }

  const cancel = deps.cancelOffer ?? cancelOfferInTab;
  let cancelled = 0;
  for (const entry of batch) {
    const result = await cancel(entry.steamTradeOfferId, entry.offerId);
    if (result.ok) {
      cancelled += 1;
      continue;
    }
    const n = (attempts[entry.offerId]?.n ?? 0) + 1;
    attempts[entry.offerId] = { n, nextAt: Date.now() + backoffMs(n) };
    logger.warn('Trade task cancel refused', {
      offerId: entry.offerId,
      code: result.code,
      attempt: n,
      givingUp: n >= MAX_CANCEL_ATTEMPTS,
    });
  }

  /*
    The proof: Steam's own state after the cancels, read fresh — not this
    browser's word that its POST went through. Whatever it says (Canceled,
    still Active, or Accepted because the partner was quicker) is what the
    server hears.
  */
  let after: Map<string, SentOfferSnapshot>;
  try {
    after = listOf(await deps.rereadSentOffers());
  } catch (error) {
    logger.warn('Could not re-read offers after cancelling', { error: String(error) });
    after = new Map();
  }
  const proof: StateRow[] = [];
  for (const entry of batch) {
    const row = await stateOf(entry, after, false);
    if (!row) continue;
    proof.push(row);
    if (isLiveOfferState(row.state) && !attempts[entry.offerId]) {
      // Steam took the call and the offer lives on: that counts against the
      // budget too, or an offer that swallows every cancel keeps its tab forever.
      attempts[entry.offerId] = { n: 1, nextAt: Date.now() + backoffMs(1) };
    } else if (!isLiveOfferState(row.state)) {
      delete attempts[entry.offerId];
    }
  }
  await reportStates(proof);
  await writeAttempts(attempts, liveCancelIds);

  logger.info('Trade task tracking', {
    watched: all.length,
    reported: states.length,
    cancelled,
    proven: proof.length,
  });
  return { watched: all.length, reported: states.length, cancelled };
}
