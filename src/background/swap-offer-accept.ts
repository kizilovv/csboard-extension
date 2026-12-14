/*
  «Принять» on a swap's offer, on the user's press: the device half.

  The sequence, the P2P send's (p2p-trade-send.ts) with accept for send:

    1. Ask csboard what the offer must be. The page named a swap and an offer
       id and nothing else; csboard answers only for an offer of this user's
       live swap, with the sender and the sold items from its own record
       (`GET /p2p/ext/accept-task/:swapId/:offerId`). Refused there = nothing
       is accepted here (that is also the owner's off switch).
    2. Read the offer from Steam in this browser's session and apply the rule
       (shared/swap-offer-accept.ts). Anything but «accept» is answered at once.
    3. Accept it from the offer's own page, in an inactive tab closed whatever
       happens (gift-auto-accept.ts `acceptInTab`). A sale's accept then waits
       for the user's own confirmation on his phone or by email.
    4. Tell csboard what Steam took, for the record (`/p2p/ext/offer-accept-result`),
       and answer the page, which falls back to csboard's server, then to
       Steam itself, on anything this could not do.

  Nothing here runs without the press: there is no list of offers to accept
  and no schedule.
*/

import { getApiBase } from '../shared/config';
import { createLogger } from '../shared/logger';
import { GIFT_TAB_ACCEPT_COMMAND, type GiftTabAcceptCommand, type GiftTabAcceptResult } from '../shared/p2p-send-protocol';
import {
  acceptVerdict,
  readAcceptTask,
  type AcceptOfferRead,
  type AcceptTask,
  type SwapAcceptOutcome,
} from '../shared/swap-offer-accept';

const logger = createLogger('swap-offer-accept');

export interface SwapAcceptDeps {
  /** csboard's API base. */
  apiBase: () => Promise<string>;
  fetchImpl: typeof fetch;
  /**
   * Steam's read of the offer in this browser. Throws `NO_STEAM_SESSION` when
   * nobody is signed in to Steam here; any other throw is Steam not answering.
   */
  readOffer: (offerId: string) => Promise<AcceptOfferRead | null>;
  acceptInTab: (command: GiftTabAcceptCommand) => Promise<GiftTabAcceptResult>;
}

async function fetchTask(swapId: string, offerId: string, deps: SwapAcceptDeps): Promise<AcceptTask | SwapAcceptOutcome> {
  let response: Response;
  try {
    const base = await deps.apiBase();
    response = await deps.fetchImpl(`${base}/p2p/ext/accept-task/${encodeURIComponent(swapId)}/${encodeURIComponent(offerId)}`, {
      method: 'GET',
      // The user's own csboard session: without it csboard cannot know whose swap this is.
      credentials: 'include',
      cache: 'no-store',
      headers: { Accept: 'application/json' },
    });
  } catch {
    return { result: 'refused', code: 'task_unavailable' };
  }
  if (response.status === 401) return { result: 'refused', code: 'not_signed_in_csboard' };
  if (!response.ok) {
    let code = 'task_unavailable';
    try {
      const body = await response.json() as { code?: unknown };
      if (typeof body?.code === 'string' && /^[a-z_]{1,40}$/.test(body.code)) code = body.code;
    } catch { /* no body worth reading */ }
    return { result: 'refused', code };
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return { result: 'refused', code: 'task_unavailable' };
  }
  return readAcceptTask(body, offerId) ?? { result: 'refused', code: 'task_unavailable' };
}

/** Best-effort: the page already has its answer, and csboard reads Steam itself too. */
async function reportTaken(swapId: string, offerId: string, outcome: SwapAcceptOutcome, deps: SwapAcceptDeps): Promise<void> {
  try {
    const base = await deps.apiBase();
    await deps.fetchImpl(`${base}/p2p/ext/offer-accept-result`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ swapId, tradeOfferId: offerId, result: outcome.result }),
    });
  } catch {
    // Offline or signed out: nothing the user sees changes.
  }
}

export async function acceptSwapOffer(swapId: string, offerId: string, deps: SwapAcceptDeps): Promise<SwapAcceptOutcome> {
  const task = await fetchTask(swapId, offerId, deps);
  if ('result' in task) return task;

  let read: AcceptOfferRead | null;
  try {
    read = await deps.readOffer(offerId);
  } catch (error) {
    const message = String((error as Error)?.message ?? error);
    if (/NO_STEAM_SESSION|STEAM_SESSION_REQUIRED|STEAM_ACCOUNT_MISMATCH/.test(message)) return { result: 'no_session' };
    return { result: 'refused', code: 'steam_unreachable' };
  }

  const verdict = acceptVerdict(read, task);
  if (verdict.do === 'wait') return { result: 'not_active', code: 'confirming' };
  if (verdict.do === 'closed') {
    return verdict.taken ? { result: 'accepted', code: 'already_accepted' } : { result: 'not_active', code: 'offer_closed' };
  }
  if (verdict.do === 'refuse') {
    logger.warn('A swap offer is not the one csboard describes; not accepted', { offerId, side: task.side, code: verdict.code });
    return { result: 'refused', code: verdict.code };
  }

  const result = await deps.acceptInTab({
    type: GIFT_TAB_ACCEPT_COMMAND,
    steamTradeOfferId: offerId,
    partnerSteamId: read!.partnerSteamId,
  });
  let outcome: SwapAcceptOutcome;
  if (result.ok) outcome = { result: 'accepted' };
  else if (result.code === 'NEEDS_CONFIRMATION') outcome = { result: result.detail === 'email' ? 'needs_email' : 'needs_phone' };
  else if (result.code === 'NO_STEAM_SESSION') outcome = { result: 'no_session' };
  else outcome = { result: 'refused', code: result.code === 'STEAM_REFUSED' ? 'steam_refused' : 'tab_unreachable' };

  if (outcome.result === 'accepted' || outcome.result === 'needs_phone' || outcome.result === 'needs_email') {
    logger.info('Accepted a swap offer on the user\'s press', { offerId, side: task.side, result: outcome.result });
    await reportTaken(swapId, offerId, outcome, deps);
  } else {
    logger.warn('Could not accept a swap offer on the user\'s press', { offerId, code: result.ok ? null : result.code, detail: result.ok ? null : result.detail });
  }
  return outcome;
}

/** The live wiring; `readOffer` comes from the service worker, which owns the Steam reader. */
export function liveSwapAcceptDeps(
  readOffer: SwapAcceptDeps['readOffer'],
  acceptInTab: SwapAcceptDeps['acceptInTab'],
): SwapAcceptDeps {
  return { apiBase: getApiBase, fetchImpl: (input, init) => fetch(input, init), readOffer, acceptInTab };
}
