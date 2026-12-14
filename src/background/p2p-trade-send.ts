/*
  Sends the trade for one P2P order, start to finish.

  The sequence, and the reason for each step:

    1. Ask OUR backend what to send. The page asked only "send order N"; the
       asset, the recipient and the order number all come from the order the
       buyer paid for. A scripted page has nothing to tamper with.
    2. POST the offer from HERE, with no window in the seller's face. The
       `sessionid` cookie is readable (it is not httpOnly), the login cookies
       ride on `credentials: 'include'`, and the Referer Steam insists on is
       set by a declarative rule — see src/shared/p2p-offer-post.ts. This step
       used to open the buyer's trade URL in a tab because a service worker was
       assumed to hold none of those three; it holds all of them.
    3. Only if that comes back with something a page could plausibly fix, open
       the tab and let the content script post it instead.
    4. Tell our backend the offer id, which refuses the report outright if the
       offer did not contain the order's asset.

  Nothing here trusts the seller's browser with the DECISION. It only borrows
  the seller's session to carry it out, which is what the seller would be doing
  by hand anyway — minus the item picker where a substitution could happen.
*/

import { getApiBase } from '../shared/config';
import { createLogger } from '../shared/logger';
import { TRACK_PERIOD_FAST_MINUTES, registerP2PTrackAlarm } from './p2p-trade-tracker';
import {
  P2P_TAB_SEND_COMMAND,
  parseTradeUrl,
  type P2PSendFailure,
  type P2PSendInstruction,
  type P2PTabSendCommand,
  type P2PTabSendResult,
} from '../shared/p2p-send-protocol';
import { postTradeOffer } from '../shared/p2p-offer-post';

const logger = createLogger('p2p-trade-send');

/** How long to wait for the trade tab to load and answer. */
const TAB_READY_TIMEOUT_MS = 20_000;
const TAB_POLL_MS = 400;

export type P2PSendOutcome =
  | { ok: true; steamTradeOfferId: string; needsMobileConfirmation: boolean }
  | { ok: false; code: P2PSendFailure; detail?: string };

async function fetchInstruction(orderId: string): Promise<P2PSendInstruction | P2PSendOutcome> {
  const base = await getApiBase();
  let response: Response;
  try {
    response = await fetch(`${base}/p2p/ext/send-task/${encodeURIComponent(orderId)}`, {
      method: 'GET',
      // The seller's own csboard session. Without it the backend cannot know
      // whose order this is, and it refuses rather than guessing.
      credentials: 'include',
      cache: 'no-store',
      headers: { Accept: 'application/json' },
    });
  } catch (error) {
    return { ok: false, code: 'TASK_UNAVAILABLE', detail: String(error) };
  }

  if (response.status === 401) return { ok: false, code: 'NOT_SIGNED_IN_CSBOARD' };
  if (!response.ok) {
    let detail: string | undefined;
    let code: string | undefined;
    try {
      const body = await response.json();
      // The backend's refusal envelope: a human sentence in `error`, a machine
      // string in `code`. Carry both — the sentence already says what to do, and
      // the code is what lets the site say it in the reader's language.
      detail = typeof body?.error === 'string' ? body.error : undefined;
      code = typeof body?.code === 'string' && body.code.length > 0 && body.code.length <= 64
        ? body.code
        : undefined;
    } catch { /* no body worth reading */ }
    /*
      The backend's own code wins. `send_in_progress` and `trade_already_sent`
      are not "we could not build the trade" — they are states with their own
      advice, and TASK_UNAVAILABLE told the seller to reload the page for both.
      Without a code we fall back to the old one, which is what a genuinely
      unexplained refusal deserves.
    */
    return { ok: false, code: code ?? 'TASK_UNAVAILABLE', detail };
  }

  try {
    return (await response.json()) as P2PSendInstruction;
  } catch (error) {
    return { ok: false, code: 'TASK_UNAVAILABLE', detail: String(error) };
  }
}

/** Open the partner's trade page. The tab is the seller's own browser. */
async function openTradeTab(tradeUrl: string): Promise<number | null> {
  const tab = await chrome.tabs.create({ url: tradeUrl, active: true });
  return typeof tab.id === 'number' ? tab.id : null;
}

/*
  Talk to the tab by RETRYING the message rather than by watching tab.status.

  Reading a tab's load state means asking for the "tabs" permission, and a new
  permission on a published extension is a slower Google review for something we
  do not need: a content script that has not booted yet simply does not answer,
  and one that has answers immediately. Retrying until it replies measures the
  same thing without widening what this extension may see.

  A tab that never answers is also meaningful on its own — it means Steam served
  a sign-in wall instead of the trade page, which is a session problem and is
  reported as one.
*/
async function commandTab(tabId: number, command: P2PTabSendCommand): Promise<P2PTabSendResult> {
  const deadline = Date.now() + TAB_READY_TIMEOUT_MS;
  let lastError = '';
  while (Date.now() < deadline) {
    try {
      const result = await chrome.tabs.sendMessage(tabId, command);
      if (result && typeof result === 'object') return result as P2PTabSendResult;
      lastError = 'empty reply';
    } catch (error) {
      lastError = String(error);
    }
    await new Promise((resolve) => { setTimeout(resolve, TAB_POLL_MS); });
  }
  return { ok: false, code: 'TAB_UNREACHABLE', detail: lastError };
}

async function reportSent(
  instruction: P2PSendInstruction,
  result: Extract<P2PTabSendResult, { ok: true }>,
): Promise<void> {
  const base = await getApiBase();
  const batch = batchOf(instruction);
  // The backend refuses a report if the order's own asset is not in the list,
  // which is the check that survives even a compromised extension. One offer
  // holding several orders sends the WHOLE list, so every order finds its own.
  const givenAssetIds = batch.map((entry) => entry.assetId);
  const single = batch.length === 1;
  const response = await fetch(
    `${base}/p2p/ext/${single ? 'annotate-trade' : 'annotate-trade-batch'}`,
    {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...(single
          ? { orderId: instruction.orderId }
          : { orderIds: batch.map((entry) => entry.orderId) }),
        steamTradeOfferId: result.steamTradeOfferId,
        givenAssetIds,
        partnerSteamId: instruction.partnerSteamId,
        needsMobileConfirmation: result.needsMobileConfirmation,
        needsEmailConfirmation: result.needsEmailConfirmation,
      }),
    },
  );
  if (!response.ok) {
    // The offer IS sent — Steam has it. Failing to record that is our problem,
    // not the seller's, and it must not be reported to him as a send failure:
    // he would send a second one.
    logger.warn('Trade sent but annotate failed', {
      orderId: instruction.orderId,
      status: response.status,
    });
  }
}

/**
 * Steam's CSRF token, without a page and without the `cookies` permission.
 *
 * `chrome.cookies.get` would do it too, and is not used: this build may or may
 * not hold the `cookies` permission (the manifest's line, the owner's call; see
 * steam-login-cookie.ts), and the send must work either way. Where it is held,
 * it is for one cookie only, and this is not that one.
 *
 * Until 1.1.48 this note said `cookies` reads to the user as «read your cookies
 * on all sites» and disables the extension for every seller until re-approved,
 * and that CSFloat does not hold it. Chrome's permission list shows no warning
 * for `cookies`, and CSFloat has held it since 29.11.2026.
 *
 * Steam prints the same token into every signed-in page as `g_sessionID`, so
 * one authenticated GET yields it. A signed-OUT browser gets a page without the
 * variable, which is the answer we want anyway: no session, and the seller is
 * told exactly that rather than "the offer was refused".
 */
const SESSION_ID_PAGE = 'https://steamcommunity.com/market/';

async function readSessionId(): Promise<string | null> {
  try {
    const response = await fetch(SESSION_ID_PAGE, {
      credentials: 'include',
      cache: 'no-store',
    });
    if (!response.ok) return null;
    const html = await response.text();
    const match = /g_sessionID\s*=\s*"([^"]+)"/.exec(html);
    return match?.[1] ?? null;
  } catch {
    return null;
  }
}

/*
  Send it from here, with no window in the seller's face.

  The tab flow below still exists and still works, but it is the fallback now.
  It needs a pop-up to survive the browser, a page to finish loading, and a
  content script to boot and answer inside twenty seconds; miss any of those and
  the seller gets `TAB_UNREACHABLE` on an offer Steam would have taken. That is
  what he actually sees: a Steam page opening for no clear reason, then a
  failure telling him to check his pop-up blocker.

  The background POST needs none of it — the cookies ride on the request and the
  Referer comes from the declarative rule. It is what CSFloat does, and the only
  reason we did not was the assumption, written into this file's header, that a
  service worker could not hold those three things convincingly. It can.
*/
/**
 * Every order this offer carries, primary first.
 *
 * The backend decides the grouping — same seller, same buyer, same trade URL,
 * each one locked — so this only reads it, and falls back to the single order
 * when talking to a backend that predates the field.
 */
function batchOf(instruction: P2PSendInstruction): Array<{ orderId: string; assetId: string }> {
  const batch = instruction.batch?.length
    ? instruction.batch
    : [{ orderId: instruction.orderId, assetId: instruction.assetId }];
  // The primary order's asset must be in the offer whatever the backend said:
  // it is the one the annotate check will look for, and an offer without it is
  // refused after the items have already left.
  return batch.some((entry) => entry.assetId === instruction.assetId)
    ? batch
    : [{ orderId: instruction.orderId, assetId: instruction.assetId }, ...batch];
}

async function sendFromBackground(
  instruction: P2PSendInstruction,
  partner: { partnerSteamId: string; partnerToken: string },
): Promise<P2PTabSendResult> {
  const sessionId = await readSessionId();
  if (!sessionId) return { ok: false, code: 'NO_STEAM_SESSION' };

  return postTradeOffer({
    sessionId,
    partnerSteamId: partner.partnerSteamId,
    partnerToken: partner.partnerToken,
    giveAssetIds: batchOf(instruction).map((entry) => entry.assetId),
    appId: instruction.appId,
    contextId: instruction.contextId,
    message: instruction.message,
    // No referer: fetch cannot set it, the declarative rule does.
  });
}

/**
 * Tell the backend why a send did not go out.
 *
 * The classifier folds every Steam refusal it does not recognise into
 * STEAM_REFUSED and keeps the original wording in `detail` — and that wording
 * used to die in this browser. A seller then reports "it will not send", and the
 * only party who ever saw Steam's reason is the one who cannot read code.
 *
 * Fire-and-forget on purpose: this is a note about a failure, and it must never
 * turn one failure into two.
 */
async function reportFailure(orderId: string, outcome: { code: string; detail?: string }): Promise<void> {
  try {
    const base = await getApiBase();
    await fetch(`${base}/p2p/ext/send-failed`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orderId, code: outcome.code, detail: outcome.detail?.slice(0, 1000) }),
    });
  } catch {
    // Offline, signed out, backend down — none of it changes what the seller sees.
  }
}

export async function sendP2PTradeForOrder(orderId: string): Promise<P2PSendOutcome> {
  const instruction = await fetchInstruction(orderId);
  if ('ok' in instruction) return instruction;

  const partner = parseTradeUrl(instruction.partnerTradeUrl);
  if (!partner) {
    return { ok: false, code: 'TASK_UNAVAILABLE', detail: 'buyer trade url is not usable' };
  }

  const direct = await sendFromBackground(instruction, partner);
  if (direct.ok) {
    await reportSent(instruction, direct);
    registerP2PTrackAlarm(TRACK_PERIOD_FAST_MINUTES);
    return {
      ok: true,
      steamTradeOfferId: direct.steamTradeOfferId,
      needsMobileConfirmation: direct.needsMobileConfirmation,
    };
  }

  /*
    Only a refusal that a PAGE could plausibly fix is worth a tab.

    Steam saying the item is gone, the partner cannot receive, or the account is
    trade-banned is a verdict, not a transport problem: opening a window changes
    nothing and costs the seller a tab plus twenty seconds. A missing session or
    a rejected request might genuinely be the header rule or a cookie the worker
    could not see, and the page has those first-hand — so those, and only those,
    fall through.
  */
  const worthATab = direct.code === 'NO_STEAM_SESSION' || direct.code === 'UNKNOWN';
  if (!worthATab) {
    await reportFailure(instruction.orderId, direct);
    return direct;
  }
  logger.warn('Background send did not go through, falling back to the trade tab', {
    orderId,
    code: direct.code,
  });

  const tabId = await openTradeTab(instruction.partnerTradeUrl);
  if (tabId === null) return { ok: false, code: 'TAB_UNREACHABLE' };

  try {
    const result = await commandTab(tabId, {
      type: P2P_TAB_SEND_COMMAND,
      orderId: instruction.orderId,
      assetId: instruction.assetId,
      assetIds: batchOf(instruction).map((entry) => entry.assetId),
      appId: instruction.appId,
      contextId: instruction.contextId,
      partnerSteamId: partner.partnerSteamId,
      partnerToken: partner.partnerToken,
      message: instruction.message,
    });

    if (!result.ok) {
      await reportFailure(instruction.orderId, result);
      return result;
    }

    await reportSent(instruction, result);

    /*
      A fresh send overrides the slow pace, for the same reason a queued
      cancellation does.

      The pace follows the watch list, and a seller with nothing in flight has
      left the tracker parked at hourly — which is exactly the state he is in
      one second before he sends his only sale. An offer waiting on Steam Guard
      sits at `trade_pending` until someone reports it Active, and until that
      report the site keeps telling him his item still needs sending. Waiting up
      to an hour to look at an offer created just now is the whole complaint.

      Chrome replaces a same-named alarm, so this only pulls the next pass
      forward; the pass itself re-decides the pace from what it finds.
    */
    registerP2PTrackAlarm(TRACK_PERIOD_FAST_MINUTES);

    return {
      ok: true,
      steamTradeOfferId: result.steamTradeOfferId,
      needsMobileConfirmation: result.needsMobileConfirmation,
    };
  } finally {
    /*
      Close the tab we opened, whatever happened.

      Left open, a seller clearing ten sales ends up with ten Steam trade pages
      and no idea which of them did anything. In `finally` because a failed send
      leaves a tab behind just as surely as a successful one — and the failure
      is already reported through the return value, not through the tab.
    */
    try {
      await chrome.tabs.remove(tabId);
    } catch {
      // Already gone: the seller closed it, or Steam navigated it away.
    }
  }
}
