/*
  A trade task: a server-side list of Steam offers that ONE user's extension
  sends, then watches, then cancels where the server says so.

  The page never names an asset or a partner — it passes a task id and nothing
  else, exactly like P2P_SEND_TRADE passes an order id. Everything that decides
  what leaves the inventory is read here from csboard's own record, under the
  user's csboard session. These validators are the second half of that: a task
  the backend got wrong (or a response something in between rewrote) is
  refused whole rather than half-sent, because half a super offer posted to the
  wrong shape is worse than none.
*/

export const TRADE_TASK_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const STEAM_ID64_PATTERN = /^\d{17}$/;
const ASSET_ID_PATTERN = /^\d{1,20}$/;
const STEAM_OFFER_ID_PATTERN = /^\d{1,20}$/;

/** Steam's own ceiling on a tradeoffermessage is higher; ours is the contract's. */
export const TRADE_TASK_MESSAGE_MAX = 128;
/** One task never carries more; a longer list is a backend fault, not a bigger batch. */
export const TRADE_TASK_MAX_OFFERS = 15;
/** Per side of one offer. Far above any real offer, low enough to bound the POST body. */
const MAX_ASSETS_PER_SIDE = 256;
/** A watch list longer than this is cut, not trusted: each id can cost a Steam read. */
const MAX_WATCH_ROWS = 200;

export interface TradeTaskOffer {
  readonly offerId: string;
  readonly partnerSteamId: string;
  readonly partnerTradeUrl: string;
  readonly assetIdsToGive: readonly string[];
  readonly assetIdsToReceive: readonly string[];
  readonly appId: 730;
  readonly contextId: '2';
  readonly message: string | null;
}

export interface TradeTask {
  readonly taskId: string;
  readonly senderSteamId: string;
  readonly offers: readonly TradeTaskOffer[];
}

export interface TradeTaskWatchEntry {
  readonly offerId: string;
  readonly steamTradeOfferId: string;
}

export interface TradeTaskWatchList {
  readonly watch: readonly TradeTaskWatchEntry[];
  readonly cancel: readonly TradeTaskWatchEntry[];
}

/** One offer from the sender's own sent list, as the run and the tracker read it. */
export interface SentOfferSnapshot {
  readonly offerId: string;
  readonly state: number;
  /** Steam's `time_updated`, seconds. */
  readonly updatedAt?: number;
  readonly partnerSteamId?: string;
  readonly givenAssetIds?: readonly string[];
  readonly receivedAssetIds?: readonly string[];
}

/** Codes the run may report on `offer-failed`, beyond the send path's own. */
export type TradeTaskFailureCode =
  | 'RATE_LIMITED'
  | 'NO_STEAM_SESSION'
  | 'STEAM_REFUSED'
  | 'PARTNER_UNAVAILABLE'
  | 'ITEM_NOT_IN_INVENTORY'
  | 'UNKNOWN'
  | 'WRONG_STEAM_ACCOUNT'
  | 'PARTNER_MISMATCH';

const REPORTABLE_SEND_CODES = new Set<string>([
  'RATE_LIMITED',
  'NO_STEAM_SESSION',
  'STEAM_REFUSED',
  'PARTNER_UNAVAILABLE',
  'ITEM_NOT_IN_INVENTORY',
  'UNKNOWN',
]);

/** Anything the send path can say that the contract has no word for is UNKNOWN. */
export function toTradeTaskFailureCode(code: string): TradeTaskFailureCode {
  return REPORTABLE_SEND_CODES.has(code) ? code as TradeTaskFailureCode : 'UNKNOWN';
}

/*
  Steam ETradeOfferState values in which the offer can still be accepted by the
  partner: Active, and CreatedNeedsConfirmation (a 9 becomes a 2 the moment the
  sender taps Steam Guard). The only states worth a cancel, and the only ones a
  duplicate guard may treat as "this offer already exists".
*/
export const OFFER_STATE_ACTIVE = 2;
export const OFFER_STATE_NEEDS_CONFIRMATION = 9;

export function isLiveOfferState(state: number | null | undefined): boolean {
  return state === OFFER_STATE_ACTIVE || state === OFFER_STATE_NEEDS_CONFIRMATION;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readAssetIds(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > MAX_ASSETS_PER_SIDE) return null;
  const ids: string[] = [];
  for (const id of value) {
    if (typeof id !== 'string' || !ASSET_ID_PATTERN.test(id)) return null;
    ids.push(id);
  }
  // A repeated asset is not two items, and Steam refuses the offer outright.
  return new Set(ids).size === ids.length ? ids : null;
}

function readOffer(value: unknown): TradeTaskOffer | null {
  if (!isRecord(value)) return null;
  const offerId = value['offerId'];
  const partnerSteamId = value['partnerSteamId'];
  const partnerTradeUrl = value['partnerTradeUrl'];
  const message = value['message'];
  if (typeof offerId !== 'string' || !TRADE_TASK_ID_PATTERN.test(offerId)) return null;
  if (typeof partnerSteamId !== 'string' || !STEAM_ID64_PATTERN.test(partnerSteamId)) return null;
  if (typeof partnerTradeUrl !== 'string' || partnerTradeUrl.length > 512) return null;
  if (value['appId'] !== 730 || value['contextId'] !== '2') return null;
  if (message !== null && (typeof message !== 'string' || message.length > TRADE_TASK_MESSAGE_MAX)) {
    return null;
  }
  const assetIdsToGive = readAssetIds(value['assetIdsToGive']);
  const assetIdsToReceive = readAssetIds(value['assetIdsToReceive']);
  if (!assetIdsToGive || !assetIdsToReceive) return null;
  // An offer that moves nothing is not an offer.
  if (assetIdsToGive.length === 0 && assetIdsToReceive.length === 0) return null;
  return {
    offerId,
    partnerSteamId,
    partnerTradeUrl,
    assetIdsToGive,
    assetIdsToReceive,
    appId: 730,
    contextId: '2',
    message,
  };
}

/**
 * The task the backend issued for `expectedTaskId`, or null when any part of it
 * is off-contract. All or nothing: one malformed offer refuses the whole task.
 */
export function parseTradeTask(value: unknown, expectedTaskId: string): TradeTask | null {
  if (!isRecord(value)) return null;
  if (value['taskId'] !== expectedTaskId) return null;
  const senderSteamId = value['senderSteamId'];
  if (typeof senderSteamId !== 'string' || !STEAM_ID64_PATTERN.test(senderSteamId)) return null;
  const rawOffers = value['offers'];
  if (!Array.isArray(rawOffers) || rawOffers.length > TRADE_TASK_MAX_OFFERS) return null;
  const offers: TradeTaskOffer[] = [];
  for (const raw of rawOffers) {
    const offer = readOffer(raw);
    if (!offer) return null;
    offers.push(offer);
  }
  if (new Set(offers.map((offer) => offer.offerId)).size !== offers.length) return null;
  return { taskId: expectedTaskId, senderSteamId, offers };
}

function readWatchEntries(value: unknown): TradeTaskWatchEntry[] {
  if (!Array.isArray(value)) return [];
  const entries: TradeTaskWatchEntry[] = [];
  for (const row of value.slice(0, MAX_WATCH_ROWS)) {
    if (!isRecord(row)) continue;
    const offerId = row['offerId'];
    const steamTradeOfferId = row['steamTradeOfferId'];
    // A bad row is skipped, not fatal: watching is reporting, and one odd row
    // must not blind the pass to the rest.
    if (typeof offerId !== 'string' || !TRADE_TASK_ID_PATTERN.test(offerId)) continue;
    if (typeof steamTradeOfferId !== 'string' || !STEAM_OFFER_ID_PATTERN.test(steamTradeOfferId)) continue;
    entries.push({ offerId, steamTradeOfferId });
  }
  return entries;
}

export function parseTradeTaskWatchList(value: unknown): TradeTaskWatchList {
  if (!isRecord(value)) return { watch: [], cancel: [] };
  return {
    watch: readWatchEntries(value['watch']),
    cancel: readWatchEntries(value['cancel']),
  };
}

/** Same partner, and exactly the same items on both sides — order ignored. */
export function isSameOffer(
  offer: TradeTaskOffer,
  sent: SentOfferSnapshot,
): boolean {
  if (sent.partnerSteamId !== offer.partnerSteamId) return false;
  const sameSet = (a: readonly string[], b: readonly string[] | undefined): boolean => {
    if (!b || a.length !== b.length) return false;
    const set = new Set(b);
    return a.every((id) => set.has(id));
  };
  return sameSet(offer.assetIdsToGive, sent.givenAssetIds) &&
    sameSet(offer.assetIdsToReceive, sent.receivedAssetIds);
}
