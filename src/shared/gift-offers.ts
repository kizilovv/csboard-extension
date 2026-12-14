/*
  Which incoming offers take nothing — the pure half of the gift auto-accept
  (`background/gift-auto-accept.ts`), here so it can be tested without Chrome.
*/

/** Steam's ETradeOfferState `Active`. */
const OFFER_ACTIVE = 2;
/** SteamID64 of account id 0 in the public universe. */
const STEAM_ID64_BASE = 76561197960265728n;

/** One received offer, as the tracker's single read of the inbox has it. */
export interface ReceivedOfferView {
  readonly offerId: string;
  readonly direction: 'sent' | 'received';
  readonly state: number;
  readonly partnerAccountId: string;
  /** What THIS account would give. Empty for a gift. */
  readonly givenAssetIds: readonly string[];
  readonly receivedCount: number;
  readonly escrowEndDate: number;
}

/** The offers that take nothing: received, active, nothing given, something got, no escrow. */
export function giftOffers(offers: readonly ReceivedOfferView[]): ReceivedOfferView[] {
  return offers.filter(
    (offer) =>
      offer.direction === 'received' &&
      offer.state === OFFER_ACTIVE &&
      offer.givenAssetIds.length === 0 &&
      offer.receivedCount > 0 &&
      offer.escrowEndDate === 0 &&
      /^[0-9]{1,32}$/.test(offer.offerId),
  );
}

/** Steam's `partner` field wants a SteamID64; the offer read carries the 32-bit account id. */
export function steamId64FromAccountId(accountId: string): string | null {
  if (!/^[0-9]{1,10}$/.test(accountId)) return null;
  const id = BigInt(accountId);
  if (id <= 0n || id > 0xffffffffn) return null;
  return (STEAM_ID64_BASE + id).toString();
}

/*
  ── WHICH OF THEM ARE CSBOARD'S ────────────────────────────────────────────

  Until 1.1.39 every offer that takes nothing was accepted, a stranger's
  included (owner, 2026-11-13: two items from accounts he had never dealt with
  were taken on his account overnight). An unsolicited item is not ours to take
  for the user, so the extension now asks csboard which of the gift offers it
  sees are deliveries csboard expects on this account — by the Steam offer id
  on a purchase, by the sender a purchase names, or by the items the user is
  still waiting for — and accepts only those. No answer means none.
*/

/** One gift offer as csboard is asked about it. */
export interface GiftCheckOffer {
  readonly tradeOfferId: string;
  readonly partnerSteamId?: string;
  /** market_hash_name of every item the offer gives; sent only when all of them are known. */
  readonly items?: readonly string[];
}

/** The most offers one question may carry (the endpoint's own limit). */
export const GIFT_CHECK_MAX_OFFERS = 50;

export function giftCheckOffers(
  gifts: readonly ReceivedOfferView[],
  names?: ReadonlyMap<string, readonly string[]>,
): GiftCheckOffer[] {
  return gifts.slice(0, GIFT_CHECK_MAX_OFFERS).map((offer) => {
    const partnerSteamId = steamId64FromAccountId(offer.partnerAccountId);
    const items = names?.get(offer.offerId);
    return {
      tradeOfferId: offer.offerId,
      ...(partnerSteamId ? { partnerSteamId } : {}),
      ...(items && items.length > 0 ? { items } : {}),
    };
  });
}

export interface GiftCheckAnswer {
  /** Offer ids csboard recognises as its own deliveries. */
  readonly allowed: ReadonlySet<string>;
  /** Something is still to arrive that csboard can only recognise by its items. */
  readonly awaiting: boolean;
}

/** csboard's answer, read defensively: anything that is not the expected shape allows nothing. */
export function readGiftCheckAnswer(body: unknown): GiftCheckAnswer {
  const allowed = new Set<string>();
  if (!body || typeof body !== 'object') return { allowed, awaiting: false };
  const raw = body as { ok?: unknown; allowed?: unknown; awaiting?: unknown };
  if (raw.ok !== true || !Array.isArray(raw.allowed)) return { allowed, awaiting: false };
  for (const entry of raw.allowed) {
    const id = entry && typeof entry === 'object' ? (entry as { tradeOfferId?: unknown }).tradeOfferId : null;
    if (typeof id === 'string' && /^[0-9]{1,32}$/.test(id)) allowed.add(id);
  }
  return { allowed, awaiting: raw.awaiting === true };
}

/** The names of an offer's received items, or null when even one of them has no name. */
export function namedItems(items: ReadonlyArray<{ readonly market_hash_name?: string }>): string[] | null {
  if (items.length === 0) return null;
  const out: string[] = [];
  for (const item of items) {
    if (typeof item.market_hash_name !== 'string' || item.market_hash_name === '') return null;
    out.push(item.market_hash_name);
  }
  return out;
}
