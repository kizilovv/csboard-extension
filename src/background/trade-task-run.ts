/*
  Sends every offer of one trade task, one by one, and tells csboard each result.

  The page said "run task N" and nothing else. What each offer gives, asks for
  and to whom is fetched here from csboard under the user's own session, the
  same rule as P2P delivery and обмен с доплатой: a scripted page has nothing to
  substitute.

  The page is answered before any of this starts — its budget is a few seconds
  and fifteen offers take a minute — and it learns the outcome by polling its
  own backend, which is where every result below is reported.

  The server LEASES each offer it hands out for two minutes. That lease is what
  makes stopping safe: an offer this run never got to is simply not reported,
  its lease runs out, and the server queues it again. Reporting such an offer
  as failed would be a lie about an offer nobody tried.
*/

import { getApiBase } from '../shared/config';
import { createLogger } from '../shared/logger';
import { postTradeOffer } from '../shared/p2p-offer-post';
import { parseTradeUrl } from '../shared/p2p-send-protocol';
import {
  isLiveOfferState,
  isSameOffer,
  OFFER_STATE_NEEDS_CONFIRMATION,
  parseTradeTask,
  toTradeTaskFailureCode,
  type SentOfferSnapshot,
  type TradeTask,
  type TradeTaskFailureCode,
  type TradeTaskOffer,
} from '../shared/trade-task-protocol';
import { TRACK_PERIOD_FAST_MINUTES, registerP2PTrackAlarm } from './p2p-trade-tracker';
import { readSteamWebSession, type SteamWebSession } from './steam-web-session';

const logger = createLogger('trade-task-run');

/*
  2-4 s between two Steam POSTs. Steam answers a burst of create-offer calls
  with 429 for a while, and a rate-limited account cannot send its NEXT task
  either. Jittered so fifteen offers do not land on a fixed beat.
*/
const PACE_MIN_MS = 2_000;
const PACE_SPREAD_MS = 2_000;

/** Codes after which the next POST would fail the same way: stop, let the leases lapse. */
const BATCH_STOPPING_CODES = new Set<string>(['RATE_LIMITED', 'NO_STEAM_SESSION']);

export interface TradeTaskRunDeps {
  /**
   * The sender's sent offers, for the duplicate guard. Injected because this
   * file does not decide how a Steam read session is obtained; may throw.
   */
  readonly readSentOffers?: () => Promise<ReadonlyArray<SentOfferSnapshot>>;
  readonly readSession?: () => Promise<SteamWebSession | null>;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly random?: () => number;
}

export interface TradeTaskRunSummary {
  readonly sent: number;
  readonly failed: number;
  readonly duplicates: number;
  readonly stoppedOn: string | null;
}

const EMPTY_SUMMARY: TradeTaskRunSummary = { sent: 0, failed: 0, duplicates: 0, stoppedOn: null };

/** One run per task. In memory: a restarted worker forgets it, and the leases cover that. */
const runsInFlight = new Map<string, Promise<TradeTaskRunSummary>>();

/**
 * Start the run and return at once. A second request for a task whose run is
 * still going gets that run's promise and `alreadyRunning`, never a second
 * batch of POSTs.
 */
export function startTradeTaskRun(
  taskId: string,
  deps: TradeTaskRunDeps = {},
): { readonly alreadyRunning: boolean; readonly done: Promise<TradeTaskRunSummary> } {
  const existing = runsInFlight.get(taskId);
  if (existing) return { alreadyRunning: true, done: existing };
  const done = runTradeTask(taskId, deps)
    .catch((error: unknown) => {
      logger.warn('Trade task run failed', { taskId, error: String(error) });
      return EMPTY_SUMMARY;
    })
    .finally(() => {
      if (runsInFlight.get(taskId) === done) runsInFlight.delete(taskId);
    });
  runsInFlight.set(taskId, done);
  return { alreadyRunning: false, done };
}

async function fetchTask(taskId: string): Promise<TradeTask | null> {
  const base = await getApiBase();
  let response: Response;
  try {
    response = await fetch(`${base}/trade-tasks/ext/${encodeURIComponent(taskId)}`, {
      method: 'GET',
      // The user's own csboard session: the backend answers 403 `not_your_task`
      // for anybody else's task rather than guessing.
      credentials: 'include',
      cache: 'no-store',
      headers: { Accept: 'application/json' },
    });
  } catch (error) {
    logger.warn('Could not fetch the trade task', { taskId, error: String(error) });
    return null;
  }
  if (!response.ok) {
    let code: unknown = null;
    try {
      code = ((await response.json()) as { code?: unknown } | null)?.code ?? null;
    } catch { /* no body worth reading */ }
    logger.warn('Backend refused the trade task', { taskId, status: response.status, code });
    return null;
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return null;
  }
  const task = parseTradeTask(body, taskId);
  if (!task) logger.warn('Trade task is off-contract; nothing sent', { taskId });
  return task;
}

/*
  Reports are fire-and-forget. A lost `offer-sent` must never turn into a retry
  of the POST here: Steam already has the offer, and the duplicate guard on the
  next run is what finds it and reports it again.
*/
async function report(path: 'offer-sent' | 'offer-failed', body: Record<string, unknown>): Promise<void> {
  try {
    const base = await getApiBase();
    const response = await fetch(`${base}/trade-tasks/ext/${path}`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!response.ok) logger.warn('Trade task report refused', { path, status: response.status });
  } catch (error) {
    logger.warn('Trade task report failed', { path, error: String(error) });
  }
}

function reportSent(
  task: TradeTask,
  offer: TradeTaskOffer,
  steamTradeOfferId: string,
  needsMobileConfirmation: boolean,
): Promise<void> {
  return report('offer-sent', {
    taskId: task.taskId,
    offerId: offer.offerId,
    steamTradeOfferId,
    needsMobileConfirmation,
  });
}

function reportFailed(
  task: TradeTask,
  offer: TradeTaskOffer,
  code: TradeTaskFailureCode,
  detail?: string,
): Promise<void> {
  return report('offer-failed', {
    taskId: task.taskId,
    offerId: offer.offerId,
    code,
    ...(detail ? { detail: detail.slice(0, 500) } : {}),
  });
}

/*
  MV3 suspends an idle worker after 30 s, and a fetch in flight does not count
  as activity — an extension API call does. A fifteen-offer batch runs about a
  minute, so each pause touches one cheap API to keep the run alive to its end.
*/
async function keepWorkerAwake(): Promise<void> {
  try {
    await chrome.runtime.getPlatformInfo();
  } catch {
    // Not available (tests, an odd host): the run continues; at worst a long
    // batch is cut short and its leases lapse, which the server handles.
  }
}

async function readSentOffersForGuard(deps: TradeTaskRunDeps): Promise<SentOfferSnapshot[]> {
  if (!deps.readSentOffers) return [];
  try {
    return [...await deps.readSentOffers()];
  } catch (error) {
    /*
      Without the list the guard cannot look, and the run goes on without it.
      Refusing to send would break every task for a user whose Steam read is
      down while posting still works; the cost is a duplicate only when an
      earlier run posted and then lost its report, which the server sees as two
      offers for one lease and the tracker reports both.
    */
    logger.warn('Duplicate guard could not read sent offers; sending without it', { error: String(error) });
    return [];
  }
}

export async function runTradeTask(taskId: string, deps: TradeTaskRunDeps = {}): Promise<TradeTaskRunSummary> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); }));
  const random = deps.random ?? Math.random;
  const summary = { sent: 0, failed: 0, duplicates: 0, stoppedOn: null as string | null };

  const task = await fetchTask(taskId);
  if (!task || task.offers.length === 0) return summary;

  const session = await (deps.readSession ?? readSteamWebSession)();
  const first = task.offers[0];
  if (!session?.steamId) {
    // Signed out of Steam in this browser. The first offer carries the reason so
    // the page can say "sign in to Steam"; the rest lapse and come back.
    if (first) await reportFailed(task, first, 'NO_STEAM_SESSION');
    summary.failed += 1;
    summary.stoppedOn = 'NO_STEAM_SESSION';
    return summary;
  }
  if (session.steamId !== task.senderSteamId) {
    /*
      Signed into a different Steam account than the one the task belongs to.
      Every offer fails, and nothing is posted: from this account the offers
      would give away the wrong inventory, or fail item by item with a reason
      that hides the real one.
    */
    for (const offer of task.offers) await reportFailed(task, offer, 'WRONG_STEAM_ACCOUNT');
    summary.failed += task.offers.length;
    summary.stoppedOn = 'WRONG_STEAM_ACCOUNT';
    return summary;
  }

  const sentOffers = await readSentOffersForGuard(deps);
  let posted = false;

  for (const offer of task.offers) {
    const partner = parseTradeUrl(offer.partnerTradeUrl);
    if (!partner || partner.partnerSteamId !== offer.partnerSteamId) {
      // The trade link points at somebody other than the partner the task
      // names. Posting would send the items to whoever owns that link.
      await reportFailed(task, offer, 'PARTNER_MISMATCH');
      summary.failed += 1;
      continue;
    }

    const existing = sentOffers.find((sent) => isLiveOfferState(sent.state) && isSameOffer(offer, sent));
    if (existing) {
      // Already in Steam — an earlier run posted it and its report never
      // landed. The existing id is the truth; a second offer for the same items
      // would only leave one of the two to die as InvalidItems.
      await reportSent(task, offer, existing.offerId, existing.state === OFFER_STATE_NEEDS_CONFIRMATION);
      summary.duplicates += 1;
      continue;
    }

    if (posted) {
      await keepWorkerAwake();
      await sleep(PACE_MIN_MS + Math.floor(random() * PACE_SPREAD_MS));
    }
    posted = true;

    const result = await postTradeOffer({
      sessionId: session.sessionId,
      partnerSteamId: partner.partnerSteamId,
      partnerToken: partner.partnerToken,
      giveAssetIds: offer.assetIdsToGive,
      receiveAssetIds: offer.assetIdsToReceive,
      allowEmptyGive: true,
      appId: offer.appId,
      contextId: offer.contextId,
      message: offer.message ?? '',
      // No referer: fetch cannot set it, the declarative rule does.
    });

    if (result.ok) {
      await reportSent(task, offer, result.steamTradeOfferId, result.needsMobileConfirmation === true);
      summary.sent += 1;
      sentOffers.push({
        offerId: result.steamTradeOfferId,
        state: result.needsMobileConfirmation ? OFFER_STATE_NEEDS_CONFIRMATION : 2,
        partnerSteamId: offer.partnerSteamId,
        givenAssetIds: offer.assetIdsToGive,
        receivedAssetIds: offer.assetIdsToReceive,
      });
      // A fresh offer is exactly when the partner may accept within seconds;
      // an hourly tracker would leave the site behind it.
      registerP2PTrackAlarm(TRACK_PERIOD_FAST_MINUTES);
      continue;
    }

    await reportFailed(task, offer, toTradeTaskFailureCode(result.code), result.detail);
    summary.failed += 1;
    if (BATCH_STOPPING_CODES.has(result.code)) {
      summary.stoppedOn = result.code;
      logger.warn('Trade task stopped; the rest lapse and are re-queued', { taskId, code: result.code });
      break;
    }
  }

  logger.info('Trade task run', { taskId, ...summary });
  return summary;
}
