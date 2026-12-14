// ============================================================
// CSBOARD — Steam offers between the user and his chat partners
// ============================================================
//
// csboard shows the Steam trade offers two chat partners send each other inside
// their chat thread (owner, 05.12.2026, task 218). When neither of them has the
// CSBoard app signed in to Steam, this extension is the only thing that can see
// those offers, so it reports them: read-only history in the thread.
//
// THE PRIVACY LINE, and the reason this file is separate from the portfolio
// reader (which deliberately keeps live, declined and cancelled offers out of
// everything it sends): csboard first says WHO this user chats with
// (`/chat/ext/peers`, Steam ids of his chat partners of the last 30 days), and
// only offers whose other party is one of them leave the browser. Offers with
// anybody else are read and dropped here, never sent, never counted. The server
// checks the same thing again and only files an offer into a thread whose two
// people are exactly the offer's two parties.
//
// Behind its own switch (`chatSteamOffers`, popup), like every feature
// (owner 25.11). On by default: it shows the user's own offers to the person he
// made them with, nothing else.

import { getApiBase } from '../shared/config';
import { getSettings } from '../shared/storage';
import { createLogger } from '../shared/logger';
import type { SteamOfferDisplayItem, SteamOfferDisplayOffer, SteamOffersDisplayReadOptions, SteamOffersDisplayReadResult } from './steam-read-session-provider';

const logger = createLogger('chat-steam-offers');

const STEAM64_BASE = 76561197960265728n;
/** On the pass's own clock, at most this often. */
export const CHAT_SYNC_EVERY_MS = 10 * 60_000;
/** When the csboard page asks (the user opened a thread), at most this often. */
export const CHAT_SYNC_FORCED_EVERY_MS = 60_000;
const MAX_OFFERS = 100;
const MAX_ITEMS = 60;
const LAST_RUN_KEY = 'csboard_chat_steam_offers_last_run_v1';

export interface ChatOffersReader {
  readTradeOffersForDisplay(options?: SteamOffersDisplayReadOptions): Promise<SteamOffersDisplayReadResult>;
}

export interface ChatOffersDeps {
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
  readonly apiBase?: () => Promise<string>;
  readonly enabled?: () => Promise<boolean>;
  readonly lastRun?: { get(): Promise<number>; set(at: number): Promise<void> };
}

export function steam64FromAccountId(accountId: string): string | null {
  return /^\d{1,12}$/.test(accountId) ? (STEAM64_BASE + BigInt(accountId)).toString() : null;
}

function rarityTag(item: SteamOfferDisplayItem): string | undefined {
  const tags = Array.isArray(item.tags) ? (item.tags as Array<Record<string, unknown>>) : [];
  const tag = tags.find((t) => t && t['category'] === 'Rarity');
  const name = tag?.['internal_name'];
  return typeof name === 'string' && /^Rarity_[A-Za-z_]{1,40}$/.test(name) ? name : undefined;
}

/** Only what the card draws: ids, the English name, the icon token, the grade. */
function uploadItem(item: SteamOfferDisplayItem) {
  return {
    assetid: item.assetid,
    classid: item.classid,
    instanceid: item.instanceid,
    appid: item.appid,
    ...(typeof item.market_hash_name === 'string' ? { market_hash_name: item.market_hash_name.slice(0, 160) } : {}),
    ...(typeof item.icon_url === 'string' ? { icon_url: item.icon_url } : {}),
    ...(typeof item.name_color === 'string' ? { name_color: item.name_color } : {}),
    ...(rarityTag(item) ? { rarity: rarityTag(item) } : {}),
  };
}

/** THE filter: the offers whose other party is one of the given chat partners, as upload rows. */
export function offersForPeers(offers: readonly SteamOfferDisplayOffer[], peers: ReadonlySet<string>) {
  const rows = [];
  for (const offer of offers) {
    const partner = steam64FromAccountId(offer.accountid_other);
    if (!partner || !peers.has(partner)) continue;
    rows.push({
      tradeOfferId: offer.tradeofferid,
      partnerSteamId: partner,
      direction: offer.direction,
      state: offer.trade_offer_state,
      timeCreated: offer.time_created,
      timeUpdated: offer.time_updated ?? offer.time_created,
      expirationTime: offer.expiration_time ?? 0,
      escrowEndDate: offer.escrow_end_date ?? 0,
      itemsToGive: offer.items_to_give.slice(0, MAX_ITEMS).map(uploadItem),
      itemsToReceive: offer.items_to_receive.slice(0, MAX_ITEMS).map(uploadItem),
    });
    if (rows.length >= MAX_OFFERS) break;
  }
  return rows;
}

async function storedLastRun(): Promise<number> {
  const got = await chrome.storage.local.get(LAST_RUN_KEY);
  const v = got[LAST_RUN_KEY];
  return typeof v === 'number' ? v : 0;
}

async function storeLastRun(at: number): Promise<void> {
  await chrome.storage.local.set({ [LAST_RUN_KEY]: at });
}

export type ChatSyncOutcome =
  | { readonly ran: false; readonly reason: 'off' | 'too-soon' | 'no-route' | 'no-peers' | 'error' }
  | { readonly ran: true; readonly uploaded: number };

/**
 * One sync. `forced` = the csboard page asked because the user opened a thread; it still runs
 * at most once a minute. Never throws: a failed sync is the next pass's job.
 */
export async function syncChatSteamOffers(
  reader: ChatOffersReader,
  forced: boolean,
  deps: ChatOffersDeps = {},
): Promise<ChatSyncOutcome> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const now = deps.now ?? Date.now;
  const lastRun = deps.lastRun ?? { get: storedLastRun, set: storeLastRun };
  try {
    const enabled = deps.enabled ? await deps.enabled() : (await getSettings()).chatSteamOffers !== false;
    if (!enabled) return { ran: false, reason: 'off' };
    const since = now() - (await lastRun.get());
    if (since < (forced ? CHAT_SYNC_FORCED_EVERY_MS : CHAT_SYNC_EVERY_MS)) return { ran: false, reason: 'too-soon' };
    await lastRun.set(now());

    const base = await (deps.apiBase ?? getApiBase)();
    const peersRes = await fetchImpl(`${base}/chat/ext/peers`, { credentials: 'include', headers: { Accept: 'application/json' } });
    // An older csboard (404) or a signed-out one (401): nothing to do.
    if (!peersRes.ok) return { ran: false, reason: 'no-route' };
    const body = (await peersRes.json().catch(() => null)) as { peers?: unknown } | null;
    const peers = new Set(
      (Array.isArray(body?.peers) ? body!.peers : []).filter((p): p is string => typeof p === 'string' && /^7656119\d{10}$/.test(p)),
    );
    if (peers.size === 0) return { ran: false, reason: 'no-peers' };

    const { offers } = await reader.readTradeOffersForDisplay({});
    const rows = offersForPeers(offers, peers);
    if (rows.length === 0) return { ran: true, uploaded: 0 };
    const up = await fetchImpl(`${base}/chat/ext/steam-offers`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ offers: rows }),
    });
    if (!up.ok) {
      logger.warn('Chat offers upload refused', { status: up.status });
      return { ran: false, reason: 'error' };
    }
    return { ran: true, uploaded: rows.length };
  } catch (error) {
    logger.warn('Chat offers sync failed', { error: String(error) });
    return { ran: false, reason: 'error' };
  }
}
