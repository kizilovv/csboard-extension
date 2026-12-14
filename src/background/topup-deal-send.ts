/*
  Sends the Steam trade for one обмен с доплатой.

  The same shape as `p2p-trade-send.ts`, and for the same reason — the page says
  "send deal N" and NOTHING else. What leaves the inventory, who receives it and
  which copy is asked for in return all come from csboard's own record of the
  deal, fetched here under the sender's own session. A scripted page has nothing
  to substitute.

  Two things differ from the P2P delivery:

    · The offer is TWO-SIDED and multi-asset. A deal gives the sender's pile and
      asks for the copy the recipient accepted with — or, on a deal for several
      skins from one trader (1.1.27), every one of them — which is why
      `buildTradeOfferBody` exists.
    · There is no tab fallback. The P2P path keeps one because it predates the
      background POST; here the background POST is the only route from the
      start. Every failure it can produce is already a sentence the sender can
      act on — sign in to Steam, the item is gone, they cannot receive — and a
      retry is one click inside the 12-hour window. A tab flow would add three
      more ways to fail (pop-up blocker, slow load, content script that never
      answers) to a path that does not need it.

  Nothing here decides anything about the MONEY. The cash leg settles on csboard
  after Steam's 7-day hold, gated on the skin actually arriving; reporting the
  offer id only starts the recipient's clock.
*/

import { getApiBase } from '../shared/config';
import { createLogger } from '../shared/logger';
import { parseTradeUrl, type P2PSendFailure, type P2PTabSendResult } from '../shared/p2p-send-protocol';
import { postTradeOffer } from '../shared/p2p-offer-post';
import { readSteamWebSession } from './steam-web-session';

const logger = createLogger('topup-deal-send');

export type TopUpSendOutcome =
  | { ok: true; steamTradeOfferId: string; needsMobileConfirmation: boolean }
  | { ok: false; code: P2PSendFailure; detail?: string };

/** The backend's instruction. Every field is read, none is supplied. */
interface TopUpSendTask {
  dealId: string;
  assetIdsToGive: string[];
  /** The one copy asked for. Empty on a deal for several skins — read `assetIdsToReceive`. */
  assetIdToReceive: string;
  /** Every copy asked for. Sent by the backend from 2026-10-05; absent before. */
  assetIdsToReceive?: string[];
  appId: number;
  contextId: string;
  partnerTradeUrl: string;
  partnerSteamId: string;
  message: string;
  secondsRemaining: number;
}

async function fetchTask(dealId: string): Promise<TopUpSendTask | TopUpSendOutcome> {
  const base = await getApiBase();
  let response: Response;
  try {
    response = await fetch(`${base}/top-up-deals/ext/send-task/${encodeURIComponent(dealId)}`, {
      method: 'GET',
      // The sender's own csboard session. Without it the backend cannot know
      // whose deal this is, and it refuses rather than guessing.
      credentials: 'include',
      cache: 'no-store',
      headers: { Accept: 'application/json' },
    });
  } catch (error) {
    return { ok: false, code: 'TASK_UNAVAILABLE', detail: String(error) };
  }

  if (response.status === 401) return { ok: false, code: 'NOT_SIGNED_IN_CSBOARD' };
  if (!response.ok) {
    // The backend's refusal envelope: a human sentence in `message`, a machine
    // string in `error`. Carry the sentence — it already says what to do.
    let detail: string | undefined;
    try {
      const body = (await response.json()) as { message?: string; error?: string };
      detail = body?.message ?? body?.error;
    } catch {
      detail = `HTTP ${response.status}`;
    }
    return { ok: false, code: 'TASK_UNAVAILABLE', detail };
  }

  try {
    return (await response.json()) as TopUpSendTask;
  } catch (error) {
    return { ok: false, code: 'TASK_UNAVAILABLE', detail: String(error) };
  }
}

/**
 * Tell csboard the offer exists.
 *
 * A failure here is OUR problem, never the sender's: Steam already has the
 * offer, and reporting a send failure would make him send a second one for the
 * same skins. It is logged and swallowed, exactly as in the P2P path.
 */
async function reportSent(task: TopUpSendTask, steamTradeOfferId: string): Promise<void> {
  const base = await getApiBase();
  try {
    const response = await fetch(`${base}/top-up-deals/ext/annotate-trade`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dealId: task.dealId, steamTradeOfferId }),
    });
    if (!response.ok) {
      logger.warn('Trade sent but annotate failed', { dealId: task.dealId, status: response.status });
    }
  } catch (error) {
    logger.warn('Trade sent but annotate threw', { dealId: task.dealId, error: String(error) });
  }
}

export async function sendTopUpDealTrade(dealId: string): Promise<TopUpSendOutcome> {
  const task = await fetchTask(dealId);
  if ('ok' in task) return task;

  const partner = parseTradeUrl(task.partnerTradeUrl);
  if (!partner) {
    return { ok: false, code: 'PARTNER_UNAVAILABLE', detail: 'their trade link is not usable' };
  }
  // The list when the backend sends one, the single id from older backends.
  // Never both, never neither: a trade asking for part of a bundle would pay
  // the full top-up for less than was agreed.
  const receiveAssetIds = Array.isArray(task.assetIdsToReceive) && task.assetIdsToReceive.length > 0
    ? task.assetIdsToReceive.filter((id): id is string => typeof id === 'string' && id.length > 0)
    : task.assetIdToReceive
      ? [task.assetIdToReceive]
      : [];
  if (
    !task.assetIdsToGive?.length ||
    receiveAssetIds.length === 0 ||
    (Array.isArray(task.assetIdsToReceive) && receiveAssetIds.length !== task.assetIdsToReceive.length)
  ) {
    return { ok: false, code: 'TASK_UNAVAILABLE', detail: 'the deal is missing its items' };
  }

  // The CSRF token only; who is signed in is not checked here, as before — the
  // deal's own record carries no sender account to compare against.
  const session = await readSteamWebSession();
  if (!session) return { ok: false, code: 'NO_STEAM_SESSION' };

  const result: P2PTabSendResult = await postTradeOffer({
    sessionId: session.sessionId,
    partnerSteamId: partner.partnerSteamId,
    partnerToken: partner.partnerToken,
    giveAssetIds: task.assetIdsToGive,
    receiveAssetIds,
    appId: task.appId,
    contextId: task.contextId,
    message: task.message,
    // No referer: fetch cannot set it, the declarative rule in
    // steamcommunity_ruleset.json does. Remove that rule and this fails with a
    // Steam error that reads like a session problem.
  });

  if (!result.ok) return result;

  await reportSent(task, result.steamTradeOfferId);
  return {
    ok: true,
    steamTradeOfferId: result.steamTradeOfferId,
    needsMobileConfirmation: result.needsMobileConfirmation === true,
  };
}
