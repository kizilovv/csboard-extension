/*
  Accepting offers that take nothing, while this browser is running.

  ── WHAT IT IS ────────────────────────────────────────────────────────────

  The user's own switch, «Принимать подарки», OFF by default. When it is on,
  every tracker pass looks at the incoming offers that ask for nothing back and
  accepts the ones csboard is delivering to this account: a marketplace
  delivery, a P2P purchase arriving, skins a sale gives back. A purchase then
  lands while nobody is at the screen, as long as the PC and the browser are on
  (owner, 2026-10-08: the app's server-side receiver covers phone users;
  desktop users have no token on our side to do it for).

  Since 1.1.39 a gift from anyone else — a friend, a stranger — is left in the
  inbox for the user (`shared/gift-offers.ts` says why). csboard is asked which
  offers are its own (`POST /p2p/ext/gift-check`); signed out, offline or
  refused, nothing is accepted this pass.

  ── WHAT IT MUST NEVER DO ─────────────────────────────────────────────────

  Send an item away. The rule is checked here on Steam's own read — state
  Active, `items_to_give` empty, something to receive, no escrow — and Steam is
  the second check: accepting an offer that gives items answers
  `needs_mobile_confirmation`, and nothing in this extension can confirm it.

  ── HOW ───────────────────────────────────────────────────────────────────

  The accept wants the `sessionid` token and a same-origin POST, so it runs in a
  background tab on the offer's own page, exactly like the cancel
  (`p2p-trade-cancel.ts`): opened inactive, closed whatever happens. A few per
  pass, a couple of tries per offer, so a stuck offer cannot open a tab every
  three minutes for ever.
*/
import {
  GIFT_TAB_ACCEPT_COMMAND,
  type GiftTabAcceptCommand,
  type GiftTabAcceptResult,
} from '../shared/p2p-send-protocol';
import { createLogger } from '../shared/logger';
import { getSettings } from '../shared/storage';
import { getApiBase } from '../shared/config';
import {
  giftCheckOffers,
  giftOffers,
  readGiftCheckAnswer,
  steamId64FromAccountId,
  type GiftCheckAnswer,
  type GiftCheckOffer,
  type ReceivedOfferView,
} from '../shared/gift-offers';
import { TRACK_PERIOD_FAST_MINUTES, registerP2PTrackAlarm } from './p2p-trade-tracker';

const logger = createLogger('gift-accept');

const MAX_ACCEPTS_PER_PASS = 3;
const MAX_TRIES_PER_OFFER = 2;
const ATTEMPTS_KEY = 'csboard_gift_accept_attempts';
const TAB_READY_TIMEOUT_MS = 20_000;
const TAB_POLL_MS = 400;

type Attempts = Record<string, number>;

async function readAttempts(): Promise<Attempts> {
  try {
    const stored = await chrome.storage.local.get(ATTEMPTS_KEY);
    const value = stored?.[ATTEMPTS_KEY];
    return value && typeof value === 'object' ? (value as Attempts) : {};
  } catch {
    return {};
  }
}

/** Pruned to the offers still in the inbox, so a settled offer stops costing a row. */
async function writeAttempts(map: Attempts, live: ReadonlySet<string>): Promise<void> {
  const pruned: Attempts = {};
  for (const [offerId, n] of Object.entries(map)) if (live.has(offerId)) pruned[offerId] = n;
  try {
    await chrome.storage.local.set({ [ATTEMPTS_KEY]: pruned });
  } catch {
    // Worst case a stuck offer is tried again next pass.
  }
}

/**
 * Accept one offer from its own page, in an inactive tab closed whatever
 * happens. Also the device half of «Принять» on a swap (swap-offer-accept.ts).
 */
export async function acceptInTab(command: GiftTabAcceptCommand): Promise<GiftTabAcceptResult> {
  const tab = await chrome.tabs.create({
    url: `https://steamcommunity.com/tradeoffer/${encodeURIComponent(command.steamTradeOfferId)}/`,
    active: false,
  });
  if (typeof tab.id !== 'number') return { ok: false, code: 'TAB_UNREACHABLE' };
  const tabId = tab.id;
  try {
    const deadline = Date.now() + TAB_READY_TIMEOUT_MS;
    let lastError = '';
    while (Date.now() < deadline) {
      try {
        const result = await chrome.tabs.sendMessage(tabId, command);
        if (result && typeof result === 'object') return result as GiftTabAcceptResult;
        lastError = 'empty reply';
      } catch (error) {
        lastError = String(error);
      }
      await new Promise((resolve) => { setTimeout(resolve, TAB_POLL_MS); });
    }
    return { ok: false, code: 'TAB_UNREACHABLE', detail: lastError };
  } finally {
    try {
      await chrome.tabs.remove(tabId);
    } catch {
      // Already gone.
    }
  }
}

/** Ask csboard which of these gift offers are its deliveries. Null when it could not be asked. */
async function askCsboard(offers: readonly GiftCheckOffer[]): Promise<GiftCheckAnswer | null> {
  try {
    const base = await getApiBase();
    const response = await fetch(`${base}/p2p/ext/gift-check`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ offers }),
    });
    if (!response.ok) return null;
    return readGiftCheckAnswer(await response.json());
  } catch {
    return null;
  }
}

/**
 * The gift offers csboard recognises. Ids and senders first; the item names
 * are read from Steam (a second, heavier inbox read) only when csboard says it
 * is still waiting for something it can recognise no other way.
 */
async function csboardGifts(
  gifts: readonly ReceivedOfferView[],
  readGiftNames: () => Promise<ReadonlyMap<string, readonly string[]>>,
): Promise<ReadonlySet<string> | null> {
  const first = await askCsboard(giftCheckOffers(gifts));
  if (!first) return null;
  const unmatched = gifts.filter((offer) => !first.allowed.has(offer.offerId));
  if (unmatched.length === 0 || !first.awaiting) return first.allowed;
  let names: ReadonlyMap<string, readonly string[]>;
  try {
    names = await readGiftNames();
  } catch {
    return first.allowed;
  }
  const named = unmatched.filter((offer) => names.has(offer.offerId));
  if (named.length === 0) return first.allowed;
  const second = await askCsboard(giftCheckOffers(named, names));
  if (!second) return first.allowed;
  return new Set([...first.allowed, ...second.allowed]);
}

export async function runGiftAutoAccept(
  readReceived: () => Promise<readonly ReceivedOfferView[]>,
  readGiftNames: () => Promise<ReadonlyMap<string, readonly string[]>>,
): Promise<void> {
  const settings = await getSettings();
  if (settings.autoAcceptGifts !== true) return;

  // Waiting for a gift is a reason to keep the fast pace on its own: with no
  // sale to watch the tracker would otherwise drop to once an hour.
  registerP2PTrackAlarm(TRACK_PERIOD_FAST_MINUTES);

  const offers = await readReceived();
  const gifts = giftOffers(offers);
  const attempts = await readAttempts();
  const tally = { gifts: gifts.length, accepted: 0, failed: 0, skipped: 0, notCsboard: 0 };

  // Only what csboard is delivering. Not asked, or not answered: nothing.
  const ours = gifts.length > 0 ? await csboardGifts(gifts, readGiftNames) : new Set<string>();
  if (ours === null) {
    logger.warn('csboard could not be asked which gift offers are its own; none accepted this pass', { gifts: gifts.length });
    return;
  }

  let done = 0;
  for (const offer of gifts) {
    if (!ours.has(offer.offerId)) {
      tally.notCsboard += 1;
      continue;
    }
    if (done >= MAX_ACCEPTS_PER_PASS) break;
    const tries = attempts[offer.offerId] ?? 0;
    const partnerSteamId = steamId64FromAccountId(offer.partnerAccountId);
    if (tries >= MAX_TRIES_PER_OFFER || !partnerSteamId) {
      tally.skipped += 1;
      continue;
    }
    attempts[offer.offerId] = tries + 1;
    done += 1;
    const result = await acceptInTab({
      type: GIFT_TAB_ACCEPT_COMMAND,
      steamTradeOfferId: offer.offerId,
      partnerSteamId,
    });
    if (result.ok) {
      tally.accepted += 1;
      logger.info('Accepted a csboard delivery', { offerId: offer.offerId, items: offer.receivedCount });
    } else {
      tally.failed += 1;
      // An offer that turns out to need a confirmation is not a gift: never again.
      if (result.code === 'NEEDS_CONFIRMATION') attempts[offer.offerId] = MAX_TRIES_PER_OFFER;
      logger.warn('Could not accept an offer that takes nothing', {
        offerId: offer.offerId,
        code: result.code,
        detail: result.detail,
      });
    }
  }

  await writeAttempts(attempts, new Set(offers.map((offer) => offer.offerId)));
  if (tally.gifts > 0) logger.info('Gift pass', tally);
}
