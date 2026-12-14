import {
  GatewayPayloadError,
  MAX_PORTFOLIO_OFFERS_PER_RUN,
  assertSteamId64,
  type PortfolioItemDto,
  type PortfolioMarketplaceHint,
  type PortfolioOfferDto,
  type PortfolioTradeDto,
  type PortfolioTradeItemDto,
  type SteamInventoryContextId,
} from '../shared/gateway-dto';
import { parseSteamAssetProperties } from '../shared/steam-asset-properties';
import { isSteamTokenExpired, steamTokenExpiresAt, steamTokenSubject } from '../shared/steam-page-credential';
import { STEAM_TOKEN_REFUSED, failedForWantOfToken } from '../shared/steam-no-token';
import { parseSentOffersPage, type SentOfferPageRow, type SentOfferPageShape } from '../shared/steam-sent-offers-page';
import { STEAM_HOME_URL, STEAM_PAGE_ACCEPT } from './steam-session';

const STEAM_API_ROOT = 'https://api.steampowered.com/IEconService';
/*
  Where the token comes from since 2026-11-25. Until that night every signed-in
  community page carried it (`data-loyalty_webapi_token`); Steam removed the
  attribute from all of them (pages now print only `g_wapitExpiry`), and every
  build that minted from the page went blind while still reporting "signed in".
  The store's points-shop endpoint answers `{ success, data: { webapi_token } }`
  for the signed-in account, and `data: []` for nobody. CSFloat moved to it the
  same day (their 5.19.2). It is on store.steampowered.com, so the worker can
  reach it only with the optional *.steampowered.com access.
*/
/*
  Where the token comes from since 1.1.48: the browser's own Steam login.

  01.12.2026 23:18 UTC the store stopped giving the token out as well (its
  endpoint answers the store front page), and no Steam page prints one for
  most accounts. What every signed-in browser still holds is the login itself:
  the `steamLoginSecure` cookie of steamcommunity.com is `<steamid64>||<jwt>`,
  and that JWT is the token the trade API takes. CSFloat has read it from
  there since their 5.19.4 (29.11.2026), two days before the store went.

  It is the seller's Steam community login, so it is handled as narrowly as
  the page token was: read only when this install holds the `cookies`
  permission, only that one cookie of that one host, kept in this object's
  memory and nowhere else, sent only to api.steampowered.com as the
  `access_token` of a read, never to csboard, never logged.

  Whether the manifest declares `cookies` at all (required, optional and asked
  for on a press, or not) is the owner's decision and the manifest's line.
  Without the permission nothing here changes: the store and the community
  page are asked as in 1.1.47, and when they have no token the offer endings
  are read from Steam's own page (p2p-offers-fallback.ts).
*/
const STEAM_LOGIN_COOKIE_MIN_TOKEN = 16;
const STEAM_LOGIN_COOKIE_MAX_TOKEN = 4_096;
const STEAM_STORE_ORIGIN = 'https://store.steampowered.com';
const STEAM_STORE_TOKEN_URL = `${STEAM_STORE_ORIGIN}/pointssummary/ajaxgetasyncconfig`;
const STEAM_STORE_HOME = `${STEAM_STORE_ORIGIN}/`;
/*
  How Steam itself renews the store login and mints a fresh token: its
  `auth_refresh.js` POSTs `{redir}` here, gets `{success, login_url, steamID,
  nonce, redir, auth}`, and POSTs all of it back to `login_url`
  (store.steampowered.com/login/settoken), which sets the store cookie anew and
  answers `{result: 1, rtExpiry}` (plus `token` when a `prior` one was sent).
  Checked in the owner's Chrome 2026-11-26.

  1.1.45 renewed with a plain GET of the store front page instead. That page
  renews nothing when fetched: the renewal is Steam's JavaScript, which a fetch
  never runs. So a seller whose store login had lapsed while his community one
  was alive stayed signed out on the store for good: `steamSession: ok` with
  `steam-session-unavailable` on every pass (6 of 34 granted sellers with
  watched sales on 25.11, one 491 passes in a row).
*/
const STEAM_LOGIN_REFRESH_URL = 'https://login.steampowered.com/jwt/ajaxrefresh';
const STEAM_STORE_SETTOKEN_PATH = '/login/settoken';
// Steam runs it once per token life; a refresh that fails is not repeated every pass.
const STORE_RENEW_MIN_INTERVAL_MS = 10 * 60 * 1_000;
// The old source, still tried for a browser without the store access: Steam's
// change reached accounts over hours, and where the page still has it, it works.
const STEAM_TOKEN_PAGE = `${STEAM_HOME_URL}/`;
/*
  The seller's own «sent offers» page, in English: its state banners are words
  (shared/steam-sent-offers-page.ts). `/my/` is Steam's redirect to the
  signed-in account, so nobody else's page can be asked for from here.
*/
const STEAM_SENT_OFFERS_PAGE = `${STEAM_HOME_URL}/my/tradeoffers/sent/?l=english`;
const SENT_OFFERS_PAGE_PATH = /^\/(?:id\/[^/]+|profiles\/\d{17})\/tradeoffers\/sent\/?$/;
/** A real page is under 1 MB. Past this it is not parsed: the parser's scans are not meant for a hostile megabyte. */
const SENT_OFFERS_PAGE_MAX_CHARS = 3_000_000;
/*
  How long «there is no token» is believed before Steam is asked again.

  A pass makes a dozen token reads (offers, history, the cancellation proofs,
  the inbox guards). With a token each is one API request. Without one, each
  used to ask the store again, and since 1.1.47 the community page too: twenty
  requests a pass to learn the same «no» ten times. One answer serves the pass;
  the next pass, three minutes on, asks afresh.
*/
const NO_TOKEN_MEMORY_MS = 60 * 1_000;
const MAX_INVENTORY_PAGES = 20;
// Portfolio auto-sync runs hourly. A five-minute local TTL made the worker
// throw away a still-valid first-party page token long before the next run and
// fall back to a cross-site Steam page fetch that third-party-cookie blocking
// commonly answers as logged out. The token remains process-memory-only, and
// one that has expired or that Steam has refused is never used whatever this
// says - see `isLive`.
const TOKEN_MEMORY_TTL_MS = 70 * 60 * 1_000;
// A mint is a whole Steam page. When Steam refuses the very token the page
// carries, minting again within the minute returns the same page.
const MINT_MIN_INTERVAL_MS = 60 * 1_000;
/** How far back settled offers stay interesting to a portfolio. */
const OFFER_HISTORY_WINDOW_MS = 30 * 24 * 60 * 60 * 1_000;


export interface SteamInventoryReadResult {
  readonly contextId: SteamInventoryContextId;
  readonly complete: true;
  readonly items: readonly PortfolioItemDto[];
}

export interface SteamTradesReadResult {
  readonly complete: true;
  readonly trades: readonly PortfolioTradeDto[];
  readonly hasMore?: boolean;
  readonly totalTrades?: number;
  /**
   * Icon per `classId:instanceId`, kept OUTSIDE the trade DTO on purpose: that
   * DTO is what the gateway uploads and the server validates strictly, so an
   * extra field there turns into a rejected sync. Local views need the picture,
   * the gateway does not.
   */
  readonly icons: Readonly<Record<string, string>>;
  /** Steam rarity colour per `classId:instanceId`, same reasoning as icons. */
  readonly nameColors: Readonly<Record<string, string>>;
  /*
    Steam's `ETradeStatus` per tradeId, kept OUTSIDE the DTO for the same reason
    as the icons above: the gateway validates that shape strictly and an extra
    field turns into a rejected sync.

    It is here because a completed trade and a ROLLED-BACK trade are the same
    row with a different status. After the buyer accepts, the skin sits in
    Steam's 7-day hold and the seller can still reverse it — and nothing outside
    the seller's own session can see that happen. Reading the trade but dropping
    its status would mean watching the one event we most need to catch and
    recording it as success.
  */
  readonly statuses: Readonly<Record<string, number>>;
  /*
    Steam's `rollback_trade` per tradeId: the trade that undid this one. Outside
    the DTO for the same reason as `statuses`. A reversal hands a skin back
    under its original asset id, so without this link an old give-away reads
    exactly like a new one (2026-10-22, a sale cancelled over a knife given
    away and reversed three weeks earlier).
  */
  readonly rollbacks: Readonly<Record<string, string>>;
}

export interface SteamTradeHistoryCursor {
  readonly startAfterTime: number;
  readonly startAfterTradeId: string;
}

export interface SteamTradesReadOptions {
  readonly cursor?: SteamTradeHistoryCursor;
  readonly includeTotal?: boolean;
  /*
    Ask Steam for the description table, or do without it.

    ON by default, because portfolio sync is what this reader was written for
    and a trade with no item names is not a portfolio record.

    OFF is for the P2P tracker, which matches an order to a trade by ASSET ID
    and never looks at a name. The table is most of the response — one page of
    250 trades is a few hundred KB of icon hashes, localized tag names and
    sticker HTML to answer "did asset 52186124273 move" — and every byte of it
    crosses the extension's message boundary. `normalizeTradeItem` already
    treats a missing description as "no name, no icon" rather than an error, so
    dropping it costs the tracker nothing at all.
  */
  readonly getDescriptions?: boolean;
  /*
    Skip a row this parser cannot read instead of failing the whole page.

    Off by default, because portfolio sync is a record of item movement and a
    half-parsed sync is worse than no sync. The P2P tracker wants the opposite:
    it is looking for ONE trade among a hundred, and one malformed neighbour
    taking the read down means a Steam rollback goes unseen — and a rollback
    moves the items back and never the money.
  */
  readonly skipUnreadableRows?: boolean;
}

export interface SteamOffersReadResult {
  readonly complete: true;
  readonly offers: readonly PortfolioOfferDto[];
  /** Safe status only; no discarded offer fields cross this boundary. */
  readonly warningCode?: typeof STEAM_OFFERS_TRUNCATED_WARNING;
}

/**
 * What the trade-offers PAGE needs, which is a different set from what the
 * gateway uploads. `PortfolioTradeItemDto` keeps ids, market name, and the
 * trusted icon needed for exact Doppler phase identity; the page additionally
 * reads `descriptions` for sticker/charm rows and `tags` for rarity/exterior
 * colouring. Feeding the page the portfolio DTO silently zeroed those richer
 * presentation fields.
 *
 * These fields are Steam's own description payload, passed through unchanged —
 * the same trust level the inventory page already reads straight out of the
 * Steam page context.
 */
export interface SteamOfferDisplayItem {
  readonly appid: string;
  readonly contextid: string;
  readonly assetid: string;
  readonly classid: string;
  readonly instanceid: string;
  readonly amount: string;
  /** Index within its side of the offer — the page matches DOM tiles by it. */
  readonly position: number;
  readonly name?: string;
  readonly market_hash_name?: string;
  readonly name_color?: string;
  readonly type?: string;
  readonly icon_url?: string;
  readonly tradable?: unknown;
  readonly marketable?: unknown;
  readonly tags?: unknown;
  readonly descriptions?: unknown;
  readonly owner_descriptions?: unknown;
}

export interface SteamOfferDisplayOffer {
  readonly tradeofferid: string;
  readonly accountid_other: string;
  readonly trade_offer_state: number;
  readonly time_created: number;
  /** Steam's own clock for the last state change — when an accepted offer was accepted. Seconds. */
  readonly time_updated?: number;
  readonly expiration_time?: number;
  readonly escrow_end_date?: number;
  readonly direction: 'sent' | 'received';
  readonly items_to_give: readonly SteamOfferDisplayItem[];
  readonly items_to_receive: readonly SteamOfferDisplayItem[];
}

/** One row of an offer, strict: every field Steam's own string, '' when it left the field out. */
export interface OfferAcceptItem {
  readonly appid: string;
  readonly contextid: string;
  readonly assetid: string;
  readonly amount: string;
}

export interface OfferForAccept {
  readonly tradeofferid: string;
  /** Steam's `accountid_other`, the partner's 32-bit account id, as a decimal string. */
  readonly accountid_other: string;
  readonly trade_offer_state: number;
  /** What THIS account would give (Steam's `items_to_give` on a received offer). */
  readonly items_to_give: readonly OfferAcceptItem[];
  readonly items_to_receive: readonly OfferAcceptItem[];
}

export interface SteamOffersDisplayReadOptions {
  readonly activeOnly?: boolean;
  readonly sent?: boolean;
  readonly received?: boolean;
  /**
   * `false` for a reader that only needs ids, states and asset ids (the P2P
   * tracker and its cancellation pass). The description table is most of the
   * response, and the tracker asked for it twice per pass for nothing; CSFloat's
   * tracker reads GetTradeOffers without it. Items still come back, just with
   * no names or icons. Default true: the page overlays need them.
   */
  readonly descriptions?: boolean;
}

export interface SteamOffersDisplayReadResult {
  readonly complete: true;
  readonly offers: readonly SteamOfferDisplayOffer[];
}

export const STEAM_OFFERS_TRUNCATED_WARNING = 'TRADE_OFFERS_TRUNCATED' as const;

/** Fixed read-only surface. There is intentionally no generic fetch/token method. */
export interface SteamReadSessionProvider {
  readInventoryContext(contextId: SteamInventoryContextId): Promise<SteamInventoryReadResult>;
  readRecentTrades(
    maxTrades?: number,
    options?: SteamTradesReadOptions,
  ): Promise<SteamTradesReadResult>;
  readTradeOffers(): Promise<SteamOffersReadResult>;
  readTradeOffersForDisplay(
    options?: SteamOffersDisplayReadOptions,
  ): Promise<SteamOffersDisplayReadResult>;
  /**
   * One offer's `trade_offer_state`, read by id with `GetTradeOffer`.
   *
   * For the cancellation pass, which has to know what became of an offer that
   * is simply ABSENT from the list read — a partial answer, or one older than
   * the historical cutoff. Absent is not dead: an accepted offer can be absent
   * too. `null` means Steam answered without that offer (or without a usable
   * state), which the caller treats as "not read"; a transport failure throws,
   * as every other read here does.
   */
  readTradeOfferState(offerId: string): Promise<number | null>;
  /**
   * How the seller's sent offers ENDED, read from Steam's own page with no
   * token (shared/steam-sent-offers-page.ts). Only finished offers, only the
   * endings that page is known to state; no asset ids, no dates.
   *
   * For when the token reads cannot work at all (Steam removed the token on
   * 25.11.2026 and again on 01.12.2026). Throws when the page is not this
   * account's sent-offers page: signed out, another account, or not that page.
   */
  readSentOfferEndingsFromPage(): Promise<SentOfferPageRow[]>;
  /**
   * The offer blocks the last such page read found and could not give a state
   * to (shared/steam-sent-offers-page.ts, SentOfferPageShape). Empty until a
   * page has been read, and after one that could not be.
   */
  lastUnreadOfferShapes(): ReadonlyArray<SentOfferPageShape>;
  /**
   * One offer by id with its two item lists, for «Принять» on a swap
   * (swap-offer-accept.ts): the state, the partner, and every row's appid,
   * contextid, assetid and amount exactly as Steam wrote them ('' when
   * absent: no default may make a row look like the one expected). `null`
   * when Steam answered without this offer.
   */
  readTradeOfferForAccept(offerId: string): Promise<OfferForAccept | null>;
  /**
   * The `tradeid` an accepted offer became (`GetTradeOffer`), or `null` when
   * Steam does not give one: the offer is not accepted, or is not this
   * account's. What a notary proof of the trade is asked by.
   */
  readTradeOfferTradeId?(offerId: string): Promise<string | null>;
  /**
   * Runs `prove` with a `GetTradeStatus` request for one trade.
   *
   * The one place the token crosses this boundary, and it has to: a notary
   * proof is a TLS session with Steam made by the prover itself, so the prover
   * needs the request as it goes on the wire. It is handed to `prove` and
   * nothing else — not returned, not stored — and the prover's whole job with
   * `secret` is to keep those bytes from the notary (offscreen/notary-worker.ts).
   */
  notarizeTradeStatus?<T>(
    tradeId: string,
    prove: (request: { uri: string; secret: string }) => Promise<T>,
  ): Promise<T>;
  /**
   * Hands the provider a webapi token that a content script already had in the
   * page DOM (`#application_config[data-loyalty_webapi_token]`).
   *
   * 🔴 Why this exists: the provider's own mint fetches steamcommunity.com from
   * the service worker, and that request is cross-site relative to the
   * `chrome-extension://` origin. With third-party cookies blocked — now the
   * common default — Steam answers it logged-out, the mint fails, and every
   * read on the page dies with STEAM_SESSION_REQUIRED even though the user is
   * plainly signed in. The page always has the token first-party; the service
   * worker only sometimes can get one.
   *
   * The token still never leaves the provider: nothing returns it, and it is
   * accepted only for the Steam account the provider was created for.
   */
  offerAccessToken(token: string, tokenSteamId: string): void;
  /** Safe boolean only; the token itself never crosses this boundary. */
  hasUsableAccessToken?(): boolean;
  /** Re-mints in place; callers receive only completion, never the credential. */
  refreshAccessToken?(): Promise<void>;
  forgetSession(): void;
}

export interface SteamReadSessionProviderOptions {
  readonly steamId: string;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
  /** Private worker/tab bridge; its return value must never be persisted/logged. */
  readonly requestFirstPartyCredential?: () => Promise<{
    readonly token: string;
    readonly steamId: string;
  } | null>;
  /**
   * Whether the browser granted *.steampowered.com. Without it a request to
   * the store fails before it leaves, so the mint does not try and says why
   * (`steam-store-access-missing`) instead of "no Steam session". Absent = yes.
   */
  readonly hasStoreAccess?: () => Promise<boolean>;
  /**
   * When the store login was last renewed, kept where it outlives the worker.
   * MV3 stops the worker between passes, so a gate held in this object alone
   * opened on almost every pass. Absent = this object's memory (tests).
   */
  readonly storeRenewClock?: {
    readonly read: () => Promise<number>;
    readonly write: (at: number) => Promise<void>;
  };
  /**
   * The browser's Steam login cookie (`steamLoginSecure` of steamcommunity.com).
   * `available` says whether this install may read it at all (the `cookies`
   * permission is held); `read` returns the raw cookie value, or null when the
   * browser has no such cookie. Absent = not available. The value is the
   * seller's Steam login: whoever supplies this must not log or keep it.
   */
  readonly loginCookie?: {
    readonly available: () => Promise<boolean>;
    readonly read: () => Promise<string | null>;
  };
}

interface MemoryToken {
  readonly value: string;
  readonly mintedAt: number;
}

function asRecord(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new GatewayPayloadError('INVALID_PAYLOAD', { path });
  }
  return value as Record<string, unknown>;
}

function asArray(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : [];
}

function optionalString(value: unknown, maxLength = 512): string | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  const normalized = String(value).trim();
  if (!normalized || normalized.length > maxLength) return undefined;
  return normalized;
}

function requiredDigits(value: unknown, path: string, maxLength = 32): string {
  const normalized = optionalString(value, maxLength);
  if (!normalized || !new RegExp(`^[0-9]{1,${maxLength}}$`).test(normalized)) {
    throw new GatewayPayloadError('INVALID_PAYLOAD', { path });
  }
  return normalized;
}

function optionalInteger(value: unknown): number | undefined {
  const numeric = typeof value === 'number' ? value : Number(value);
  return Number.isSafeInteger(numeric) && numeric >= 0 ? numeric : undefined;
}

function optionalPortfolioTimestamp(value: unknown): number | undefined {
  const timestamp = optionalInteger(value);
  return timestamp !== undefined && timestamp >= 1 && timestamp <= 9_999_999_999
    ? timestamp
    : undefined;
}

function buildAssetPropertiesMap(value: unknown): Map<string, Record<string, unknown>> {
  const properties = new Map<string, Record<string, unknown>>();
  if (Array.isArray(value)) {
    for (const [index, entry] of value.entries()) {
      const property = asRecord(entry, `$.asset_properties[${index}]`);
      const assetId = optionalString(property['assetid'], 32);
      if (assetId && /^[0-9]+$/.test(assetId)) properties.set(assetId, property);
    }
    return properties;
  }
  if (value === undefined || value === null) return properties;

  const propertyMap = asRecord(value, '$.asset_properties');
  for (const [assetId, entry] of Object.entries(propertyMap)) {
    if (!/^[0-9]{1,32}$/.test(assetId)) continue;
    properties.set(
      assetId,
      Array.isArray(entry)
        ? { asset_properties: entry }
        : asRecord(entry, `$.asset_properties.${assetId}`),
    );
  }
  return properties;
}

/**
 * Reduce a private Steam offer note to one allowlisted venue signal. The note
 * itself never enters the portfolio DTO, logs, storage, or the gateway.
 */
function marketplaceHintFromOfferMessage(value: unknown): PortfolioMarketplaceHint | undefined {
  const message = optionalString(value, 1_024)?.toLowerCase();
  if (!message) return undefined;
  const compactMessage = message.trim().replace(/\s+/g, ' ');
  const hints = new Set<PortfolioMarketplaceHint>();
  const mentionsExplicitBuff = /\b(?:buff163|buff\.163(?:\.com)?|buff\.market)\b/.test(message);
  const mentionsBareBuff = /\bbuff\b/.test(message);
  const mentionsBareBuffVenue = compactMessage === 'buff' ||
    /\b(?:from|via|on)\s+buff\b/.test(message) ||
    /\bbuff\s+(?:order|purchase|delivery)\b/.test(message);
  const mentionsCsfloat = /\b(?:csfloat|csgofloat)(?:\.com)?\b/.test(message);
  if ((mentionsExplicitBuff || mentionsBareBuff) && mentionsCsfloat) return undefined;
  // Steam marketplace notes commonly contain the venue name or domain. Keep
  // bare `buff` conservative so normal prose cannot trigger purchase booking.
  if (mentionsExplicitBuff || mentionsBareBuffVenue) {
    hints.add('buff163');
  }
  if (mentionsCsfloat) hints.add('csfloat');
  return hints.size === 1 ? [...hints][0] : undefined;
}

function compareAscii(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function compareDigitStringsDescending(left: string, right: string): number {
  if (left.length !== right.length) return right.length - left.length;
  return -compareAscii(left, right);
}

function newestOfferFirst(left: PortfolioOfferDto, right: PortfolioOfferDto): number {
  return right.createdAt - left.createdAt ||
    compareDigitStringsDescending(left.offerId, right.offerId) ||
    compareAscii(left.direction, right.direction);
}

function readResponseRoot(value: unknown): Record<string, unknown> {
  const root = asRecord(value, '$');
  return asRecord(root['response'], '$.response');
}

function buildDescriptionMap(descriptions: readonly unknown[]): Map<string, Record<string, unknown>> {
  const map = new Map<string, Record<string, unknown>>();
  for (const entry of descriptions) {
    const description = asRecord(entry, '$.descriptions[]');
    const classId = optionalString(description['classid'], 32);
    const instanceId = optionalString(description['instanceid'], 32) ?? '0';
    if (classId && /^[0-9]+$/.test(classId) && /^[0-9]+$/.test(instanceId)) {
      map.set(`${classId}:${instanceId}`, description);
    }
  }
  return map;
}

/**
 * Recovers the trade-hold end from the owner-only description.
 *
 * Steam leaves `tradable_after` empty on this inventory read (verified against
 * a live account: 57 held context-16 assets, zero with the field, and no
 * `cache_expiration` either). The instant it does ship is a BBCode token inside
 * `owner_descriptions`:
 *
 *   "This item is trade-protected and cannot be consumed, modified, or
 *    transferred until [date]1786384800[/date]"
 *
 * The payload carries the raw Unix seconds — the human date the Steam client
 * shows is rendered from it locally — so this parse is independent of the
 * account's language and cannot break when Steam translates the sentence.
 *
 * Only `owner_descriptions` carries it, and Steam serves those exclusively to
 * the signed-in owner. That is why no server-side reader can recover a hold end
 * date: it is not in any response a third party can obtain.
 *
 * Matching is on the token, not the prose. Steam emits at most one dated
 * owner-description per item; the latest wins so a future second line can never
 * shorten a hold.
 */
function tradableAfterFromOwnerDescriptions(
  description: Record<string, unknown>,
): number | undefined {
  let latest: number | undefined;
  for (const entry of asArray(description['owner_descriptions'])) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue;
    const value = optionalString((entry as Record<string, unknown>)['value'], 1_024);
    if (!value) continue;
    for (const match of value.matchAll(/\[date\](\d{1,10})\[\/date\]/g)) {
      const seconds = optionalInteger(match[1]);
      if (seconds === undefined || seconds === 0) continue;
      if (latest === undefined || seconds > latest) latest = seconds;
    }
  }
  return latest;
}

function normalizeIconUrl(value: unknown): string | undefined {
  const iconPath = optionalString(value, 512);
  if (!iconPath) return undefined;
  // Steam commonly appends a safe render suffix such as `/360fx360f`.
  // Keep the source as a relative economy-image path so it cannot override the
  // pinned CDN origin or smuggle credentials/query parameters.
  if (!/^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/.test(iconPath)) {
    throw new GatewayPayloadError('INVALID_PAYLOAD', { path: '$.description.icon_url' });
  }
  const url = new URL(
    iconPath,
    'https://community.cloudflare.steamstatic.com/economy/image/',
  );
  if (url.origin !== 'https://community.cloudflare.steamstatic.com' ||
      !url.pathname.startsWith('/economy/image/') || url.search || url.hash) {
    throw new GatewayPayloadError('INVALID_PAYLOAD', { path: '$.description.icon_url' });
  }
  return url.href;
}

function normalizeMarketName(description: Record<string, unknown>): string {
  const value = optionalString(description['market_hash_name'], 240) ??
    optionalString(description['name'], 240);
  if (!value) {
    throw new GatewayPayloadError('INVALID_PAYLOAD', {
      path: '$.description.market_hash_name',
    });
  }
  return value;
}

/**
 * Description fields the offers page renders. Anything outside this list stays
 * out of the message, so the page read cannot quietly grow into a full dump of
 * Steam's payload.
 */
const DISPLAY_DESCRIPTION_FIELDS = [
  'name',
  'market_hash_name',
  'name_color',
  'type',
  'icon_url',
  'tradable',
  'marketable',
  'tags',
  'descriptions',
  'owner_descriptions',
] as const;

type MutableDisplayItem = {
  -readonly [K in keyof SteamOfferDisplayItem]: SteamOfferDisplayItem[K];
};

function readDisplayItems(
  value: unknown,
  descriptions: Map<string, Record<string, unknown>>,
  path: string,
): SteamOfferDisplayItem[] {
  // Every row is kept, including non-CS2 ones: the page finds an item by its
  // index inside the offer, so skipping a row shifts every overlay after it
  // onto the wrong tile.
  return asArray(value).map((entry, position) => {
    const asset = asRecord(entry, `${path}[${position}]`);
    const classId = optionalString(asset['classid'], 32) ?? '';
    const instanceId = optionalString(asset['instanceid'], 32) ?? '0';
    const item: MutableDisplayItem = {
      appid: optionalString(asset['appid'], 10) ?? '',
      contextid: optionalString(asset['contextid'], 10) ?? '2',
      assetid: optionalString(asset['assetid'], 32) ?? '',
      classid: classId,
      instanceid: instanceId,
      amount: optionalString(asset['amount'], 12) ?? '1',
      position,
    };
    const description = descriptions.get(`${classId}:${instanceId}`);
    if (description) {
      // Written through an index view: the field list spans several value
      // types, so a direct keyed assignment narrows to their intersection.
      const writable = item as Record<string, unknown>;
      for (const field of DISPLAY_DESCRIPTION_FIELDS) {
        const raw = description[field];
        if (raw !== undefined) writable[field] = raw;
      }
    }
    return item;
  });
}

function normalizeTradeItem(
  value: unknown,
  descriptions: Map<string, Record<string, unknown>>,
  path: string,
  direction: 'given' | 'received',
): PortfolioTradeItemDto | null {
  const asset = asRecord(value, path);
  const appId = optionalString(asset['appid'], 10) ?? '730';
  if (appId !== '730') return null;
  const classId = requiredDigits(asset['classid'], `${path}.classid`);
  const instanceId = requiredDigits(asset['instanceid'] ?? '0', `${path}.instanceid`);
  const description = descriptions.get(`${classId}:${instanceId}`);
  const iconUrl = description ? normalizeIconUrl(description['icon_url']) : undefined;
  const newAssetId = direction === 'received'
    ? optionalString(asset['new_assetid'], 32)
    : undefined;
  const newContextId = direction === 'received'
    ? optionalString(asset['new_contextid'], 4)
    : undefined;
  // Steam changes an asset's identity when ownership moves. Use the new pair
  // atomically for received items so it matches the current inventory; a
  // malformed or incomplete pair falls back to the original identity.
  const useReceivedIdentity = newAssetId !== undefined && newContextId !== undefined &&
    /^[0-9]{1,32}$/.test(newAssetId) && /^[0-9]{1,4}$/.test(newContextId);
  return {
    appId: '730',
    contextId: useReceivedIdentity
      ? newContextId
      : requiredDigits(asset['contextid'] ?? '2', `${path}.contextid`, 4),
    assetId: useReceivedIdentity
      ? newAssetId
      : requiredDigits(asset['assetid'], `${path}.assetid`),
    ...(useReceivedIdentity
      ? { originalAssetId: requiredDigits(asset['assetid'], `${path}.assetid`) }
      : {}),
    classId,
    instanceId,
    amount: requiredDigits(asset['amount'] ?? '1', `${path}.amount`),
    ...(description ? { marketHashName: normalizeMarketName(description) } : {}),
    ...(iconUrl ? { iconUrl } : {}),
  };
}

function normalizeTradeItems(
  value: unknown,
  descriptions: Map<string, Record<string, unknown>>,
  path: string,
  direction: 'given' | 'received',
): readonly PortfolioTradeItemDto[] {
  return asArray(value)
    .map((entry, index) => normalizeTradeItem(
      entry,
      descriptions,
      `${path}[${index}]`,
      direction,
    ))
    .filter((entry): entry is PortfolioTradeItemDto => entry !== null);
}

class BrowserSteamReadSessionProvider implements SteamReadSessionProvider {
  private memoryToken: MemoryToken | null = null;
  private pendingToken: Promise<string> | null = null;
  /**
   * The token Steam last answered 401/403 to. A Steam tab open past its token's
   * lifetime re-offers the same dead token every few minutes, and accepting it
   * again is what turned one expiry into a failure on every pass.
   */
  private refusedToken: string | null = null;
  /** Raised by forgetSession: a mint that was under way when it was called must not put its token back. */
  private sessionEpoch = 0;
  private lastMintAt = 0;
  /** The last «no token» answer and when it came; see NO_TOKEN_MEMORY_MS. */
  private noToken: { error: unknown; at: number } | null = null;
  private unreadOfferShapes: ReadonlyArray<SentOfferPageShape> = [];
  private lastStoreRenewAt = 0;
  private readonly storeRenewClock: NonNullable<SteamReadSessionProviderOptions['storeRenewClock']>;
  /** What the last renewal of the store login came to, for the report. */
  private lastStoreRenewal: 'none' | 'refused' | 'renewed' = 'none';
  private readonly hasStoreAccess: () => Promise<boolean>;
  private readonly loginCookie: SteamReadSessionProviderOptions['loginCookie'];
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly requestFirstPartyCredential?: SteamReadSessionProviderOptions[
    'requestFirstPartyCredential'
  ];

  constructor(private readonly steamId: string, options: SteamReadSessionProviderOptions) {
    assertSteamId64(steamId);
    // 🔴 `fetch` must keep its global receiver. Stored bare and invoked as
    // `this.fetchImpl(...)` the service worker rejects every call with
    // "Illegal invocation": `this` is the instance, not WorkerGlobalScope.
    this.fetchImpl = options.fetchImpl ?? fetch.bind(globalThis);
    this.now = options.now ?? Date.now;
    this.requestFirstPartyCredential = options.requestFirstPartyCredential;
    this.hasStoreAccess = options.hasStoreAccess ?? (async () => true);
    this.loginCookie = options.loginCookie;
    this.storeRenewClock = options.storeRenewClock ?? {
      read: async () => this.lastStoreRenewAt,
      write: async (at) => { this.lastStoreRenewAt = at; },
    };
  }

  offerAccessToken(token: string, tokenSteamId: string): void {
    // A token minted for a different Steam account would read that account's
    // trades and offers while every row we store says this one. Refuse rather
    // than mix identities.
    if (tokenSteamId !== this.steamId) return;
    const normalized = token.replace(/&quot;/g, '').replace(/"/g, '').trim();
    if (normalized.length < 16 || normalized.length > 4_096 || /\s/.test(normalized)) return;
    // "Offered just now" says nothing about the token: the page it came from
    // may have loaded yesterday.
    if (!this.isLive(normalized)) return;
    this.memoryToken = { value: normalized, mintedAt: this.now() };
    this.noToken = null;
  }

  /** Not past its own expiry, and not the one Steam has already refused. */
  private isLive(token: string): boolean {
    return token !== this.refusedToken && !isSteamTokenExpired(token, this.now());
  }

  hasUsableAccessToken(): boolean {
    return this.memoryToken !== null &&
      this.now() - this.memoryToken.mintedAt < TOKEN_MEMORY_TTL_MS &&
      this.isLive(this.memoryToken.value);
  }

  forgetSession(): void {
    this.memoryToken = null;
    this.noToken = null;
    // A mint under way belongs to the session being let go: whoever asks next starts a new one.
    this.pendingToken = null;
    this.sessionEpoch += 1;
  }

  async refreshAccessToken(): Promise<void> {
    const firstParty = await this.requestFirstPartyCredential?.();
    if (firstParty) {
      this.offerAccessToken(firstParty.token, firstParty.steamId);
      if (this.hasUsableAccessToken()) return;
    }
    await this.getAccessToken(true);
  }

  private async mintAccessToken(): Promise<string> {
    const epoch = this.sessionEpoch;
    // With the cookie readable it is the one source: the store has no token for
    // anybody, and a page that still prints one prints this same login.
    const token = (await this.loginCookie?.available().catch(() => false))
      ? await this.mintFromLoginCookie()
      : (await this.hasStoreAccess().catch(() => false))
        ? await this.mintFromStoreOrPage()
        : await this.mintFromCommunityPage();
    if (epoch !== this.sessionEpoch) {
      // The session was let go while this was under way (the `cookies` permission
      // taken back, say): the token is not kept and not used. The next read asks anew.
      throw new GatewayPayloadError('INVALID_PAYLOAD', { reason: 'steam-session-unavailable' });
    }
    this.memoryToken = { value: token, mintedAt: this.now() };
    this.lastMintAt = this.now();
    // The browser's own session vouches for this token again, so Steam is asked
    // once more: a refusal that was Steam's hiccup must not outlive it.
    if (token === this.refusedToken) this.refusedToken = null;
    return token;
  }

  /**
   * The token out of the browser's Steam login cookie (see the note at
   * STEAM_LOGIN_COOKIE_MIN_TOKEN).
   *
   * The page is loaded first, and not for its contents: an expired login is
   * renewed by Steam on a page load (its redirect through
   * login.steampowered.com sets the cookie anew), and the cookie is read only
   * after that. It is the same bare request as `fetchSteamSession`, which is
   * the one known to be renewed (1.1.43).
   *
   * Refused unless it is this account's and alive: the cookie's own id and the
   * JWT's `sub` must both be the linked account, and `exp` must lie ahead by
   * Steam's own clock (the `Date` of the answer just received) when it gives
   * one, since a seller's clock can be hours off and Steam leaves an expired
   * JWT in the cookie when it could not renew it.
   */
  private async mintFromLoginCookie(): Promise<string> {
    let response: Response | null = null;
    try {
      response = await this.fetchImpl(STEAM_TOKEN_PAGE, {
        method: 'GET',
        credentials: 'include',
        redirect: 'follow',
        headers: { Accept: STEAM_PAGE_ACCEPT },
      });
    } catch {
      /*
        The load did not complete. The usual cause is the renewal itself: an
        expired login is sent through login.steampowered.com, and an install
        without the optional steampowered.com access cannot follow it there
        (shared/steam-session-state.ts). The cookie is still read: a login
        the seller's own browsing keeps alive needs no renewal, and one that
        has expired is refused below and said to be that.
      */
    }
    // The page is not read; letting go of it spares the download.
    void response?.body?.cancel().catch(() => undefined);
    if (response && !response.ok) {
      // Steam having a bad minute, not «no login»: the status says so to whoever asks next.
      throw new GatewayPayloadError('INVALID_PAYLOAD', {
        reason: 'steam-session-unavailable',
        status: response.status,
      });
    }
    const steamClock = Date.parse(response?.headers.get('date') ?? '');
    const now = Number.isFinite(steamClock) ? steamClock : this.now();

    let raw: string | null;
    try {
      raw = (await this.loginCookie?.read()) ?? null;
    } catch {
      raw = null;
    }
    if (!raw) {
      throw new GatewayPayloadError('INVALID_PAYLOAD', { reason: 'steam-login-cookie-missing' });
    }
    let value = raw;
    try {
      value = decodeURIComponent(raw);
    } catch {
      // Not percent-encoded after all: taken as it is, and judged below.
    }
    const cut = value.indexOf('||');
    const cookieSteamId = cut > 0 ? value.slice(0, cut) : '';
    const token = cut > 0 ? value.slice(cut + 2) : '';
    const owner = steamTokenSubject(token);
    if (
      token.length < STEAM_LOGIN_COOKIE_MIN_TOKEN || token.length > STEAM_LOGIN_COOKIE_MAX_TOKEN ||
      /\s/.test(token) || owner === null || steamTokenExpiresAt(token) === null
    ) {
      // Not the shape described above: nothing is guessed out of it.
      throw new GatewayPayloadError('INVALID_PAYLOAD', { reason: 'steam-login-cookie-unreadable' });
    }
    // The reads below carry no steamid: they are «whoever the token belongs to».
    if (owner !== this.steamId || cookieSteamId !== this.steamId) {
      throw new GatewayPayloadError('INVALID_PAYLOAD', { reason: 'steam-account-mismatch' });
    }
    if (isSteamTokenExpired(token, now)) {
      throw new GatewayPayloadError('INVALID_PAYLOAD', { reason: 'steam-login-token-expired' });
    }
    return token;
  }

  /**
   * The store first, and the community page when the store has no token to
   * give. Since 01.12.2026 23:18 UTC it has none for anybody (its endpoint
   * answers the front page), while the community page still prints one for
   * some accounts: the five installs still on 1.1.33, which read nothing
   * else, went on reading that night when every 1.1.46 install was blind.
   * Which accounts, Steam does not say; where the page has it, it works.
   *
   * Only for «the store gave no token»: it answered signed out (the error
   * that carries `renewal`), or with something that is not the config. A
   * token the store DID give and this provider refused (another account's,
   * or one naming nobody) is not a reason to look elsewhere.
   * When the page has none either, the STORE's reason is the one reported:
   * it is the cause, and the page's «access missing» would be false here.
   */
  private async mintFromStoreOrPage(): Promise<string> {
    try {
      return await this.mintFromStore();
    } catch (storeError) {
      const context = storeError instanceof GatewayPayloadError ? storeError.safeContext : {};
      const storeGaveNoToken = context['reason'] === 'steam-store-config-unreadable' ||
        (context['reason'] === 'steam-session-unavailable' && 'renewal' in context);
      if (!storeGaveNoToken) throw storeError;
      try {
        const token = await this.mintFromCommunityPage();
        // The page's own account id is checked there only when the page prints
        // one. Here the token must name this account by itself, as the store's must.
        if (steamTokenSubject(token) !== this.steamId) throw storeError;
        return token;
      } catch (pageError) {
        const pageContext = pageError instanceof GatewayPayloadError ? pageError.safeContext : {};
        // The page open on another account, or the page itself answering 429
        // or 502: that is what is reported. The second is Steam having a bad
        // minute, and carrying its status keeps the next request (the offers
        // page) from being sent to the same throttled address.
        if (pageContext['reason'] === 'steam-account-mismatch' || 'status' in pageContext) throw pageError;
        throw storeError;
      }
    }
  }

  /** The store's answer: a token, nobody signed in, or something that is not the answer. */
  private async readStoreToken(): Promise<string | 'signed-out' | 'unreadable'> {
    // CSFloat's request and nothing added to it.
    const response = await this.fetchImpl(STEAM_STORE_TOKEN_URL, { credentials: 'include' });
    if (!response.ok) {
      throw new GatewayPayloadError('INVALID_PAYLOAD', {
        reason: 'steam-session-unavailable',
        status: response.status,
      });
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      // A sign-in page or an error page: HTML where the config should be.
      return 'unreadable';
    }
    const data = (body as { data?: unknown } | null)?.data;
    const raw = (data as { webapi_token?: unknown } | null)?.webapi_token;
    if (typeof raw !== 'string') return 'signed-out';
    const token = raw.trim();
    if (token.length < 16 || token.length > 4_096 || /\s/.test(token)) return 'unreadable';
    return token;
  }

  /**
   * Steam's own renewal of the store login (see STEAM_LOGIN_REFRESH_URL).
   * Returns a token when Steam hands one back, `true` when it only renewed the
   * cookie, `false` when it did neither. Never throws: the caller's next read of
   * the store config is the judge.
   */
  private async renewStoreLogin(): Promise<string | boolean> {
    try {
      const grantResponse = await this.fetchImpl(STEAM_LOGIN_REFRESH_URL, {
        method: 'POST',
        credentials: 'include',
        body: new URLSearchParams({ redir: STEAM_STORE_HOME }),
      });
      if (!grantResponse.ok) return false;
      const grant = await grantResponse.json() as Record<string, unknown> | null;
      if (!grant || grant['success'] !== true || typeof grant['login_url'] !== 'string') return false;
      // Renewing some other account's store login helps nobody here.
      if (grant['steamID'] !== this.steamId) return false;
      // The grant is posted only where Steam's own script posts it.
      const loginUrl = new URL(grant['login_url']);
      if (loginUrl.origin !== STEAM_STORE_ORIGIN || loginUrl.pathname !== STEAM_STORE_SETTOKEN_PATH) {
        return false;
      }
      const body = new URLSearchParams();
      for (const [key, value] of Object.entries(grant)) {
        if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
          body.append(key, String(value));
        }
      }
      body.append('prior', this.memoryToken?.value ?? '');
      const setResponse = await this.fetchImpl(loginUrl.href, {
        method: 'POST',
        credentials: 'include',
        body,
      });
      if (!setResponse.ok) return false;
      const answer = await setResponse.json() as Record<string, unknown> | null;
      if (!answer || answer['result'] !== 1) return false;
      const token = typeof answer['token'] === 'string' ? answer['token'].trim() : '';
      return token.length >= 16 && token.length <= 4_096 && !/\s/.test(token) ? token : true;
    } catch {
      return false;
    }
  }

  private async mintFromStore(): Promise<string> {
    let answer = await this.readStoreToken();
    const signedOut = answer === 'signed-out' || answer === 'unreadable';
    // The store hands back the token it holds for its cookie, so a token Steam
    // refused comes back from it until the login is renewed.
    if (signedOut || answer === this.refusedToken) {
      // The store keeps its own daily login. Renew it the way Steam's pages do,
      // then ask again; a token Steam hands back directly is fresher still.
      const lastRenewAt = await this.storeRenewClock.read().catch(() => 0);
      if (this.now() - lastRenewAt >= STORE_RENEW_MIN_INTERVAL_MS) {
        await this.storeRenewClock.write(this.now()).catch(() => undefined);
        const renewed = await this.renewStoreLogin();
        this.lastStoreRenewal = renewed === false ? 'refused' : 'renewed';
        if (typeof renewed === 'string') {
          answer = renewed;
        } else if (renewed || signedOut) {
          if (!renewed) {
            // Steam's route said no: the old page load, in case a redirect still renews.
            try {
              const page = await this.fetchImpl(STEAM_STORE_HOME, {
                method: 'GET',
                credentials: 'include',
                redirect: 'follow',
                headers: { Accept: STEAM_PAGE_ACCEPT },
              });
              await page.body?.cancel();
            } catch {
              // The read below is the judge of whether it helped.
            }
          }
          answer = await this.readStoreToken();
        }
      }
    }
    if (answer === 'signed-out') {
      // `renewal` tells the two apart in the report: `refused` = Steam would not
      // renew the login (its long refresh cookie is gone, a real sign-in is
      // needed); `renewed` = it renewed and the store still names nobody.
      throw new GatewayPayloadError('INVALID_PAYLOAD', {
        reason: 'steam-session-unavailable',
        renewal: this.lastStoreRenewal,
      });
    }
    if (answer === 'unreadable') {
      // Not "signed out": the endpoint itself answered something else, which is
      // how the next change on Steam's side will first show.
      throw new GatewayPayloadError('INVALID_PAYLOAD', { reason: 'steam-store-config-unreadable' });
    }
    // The token belongs to whichever account the browser is signed into on the
    // store right now, while every read below passes `this.steamId`, and the
    // offer/trade reads carry no steamid at all: they are simply "whoever the
    // token belongs to". A token that does not name this account is refused,
    // one that names nobody included.
    const owner = steamTokenSubject(answer);
    if (owner === null) {
      throw new GatewayPayloadError('INVALID_PAYLOAD', { reason: 'steam-session-unavailable' });
    }
    if (owner !== this.steamId) {
      throw new GatewayPayloadError('INVALID_PAYLOAD', { reason: 'steam-account-mismatch' });
    }
    return answer;
  }

  /**
   * The source every build used until Steam emptied it (see STEAM_STORE_TOKEN_URL).
   * Only for a browser without the store access. A page that loads signed in and
   * carries no token is the new normal there, and is reported as what it is: the
   * access is missing, not the session.
   */
  private async mintFromCommunityPage(): Promise<string> {
    // The same bare request as `fetchSteamSession`, for the same reason: see
    // the note there on why `cache: 'no-store'` is not on it any more.
    const response = await this.fetchImpl(STEAM_TOKEN_PAGE, {
      method: 'GET',
      credentials: 'include',
      redirect: 'follow',
      headers: { Accept: STEAM_PAGE_ACCEPT },
    });
    if (!response.ok) {
      throw new GatewayPayloadError('INVALID_PAYLOAD', {
        reason: 'steam-session-unavailable',
        status: response.status,
      });
    }
    let responseOrigin: string;
    try {
      responseOrigin = new URL(response.url).origin;
    } catch {
      throw new GatewayPayloadError('INVALID_PAYLOAD', { reason: 'steam-session-unavailable' });
    }
    if (responseOrigin !== 'https://steamcommunity.com') {
      throw new GatewayPayloadError('INVALID_PAYLOAD', { reason: 'steam-session-unavailable' });
    }
    const html = await response.text();
    // Same identity rule as the store token, from the page's own account id.
    const sessionSteamId = /g_steamID\s*=\s*"(\d+)"/.exec(html)?.[1];
    if (sessionSteamId && sessionSteamId !== this.steamId) {
      throw new GatewayPayloadError('INVALID_PAYLOAD', { reason: 'steam-account-mismatch' });
    }
    const raw = /data-loyalty_webapi_token\s*=\s*"([^"]+)"/.exec(html)?.[1];
    const token = raw?.replace(/&quot;/g, '').replace(/"/g, '').trim();
    if (!token || token.length < 16 || token.length > 4_096 || /\s/.test(token)) {
      throw new GatewayPayloadError('INVALID_PAYLOAD', {
        reason: sessionSteamId ? 'steam-store-access-missing' : 'steam-session-unavailable',
      });
    }
    return token;
  }

  private async getAccessToken(forceRefresh = false): Promise<string> {
    if (!forceRefresh && this.memoryToken && this.hasUsableAccessToken()) {
      return this.memoryToken.value;
    }
    // Told a moment ago that there is no token: the same answer, and no request.
    // An explicit refresh asks again (the access was just granted, say). Asked
    // before the held token is handed out again: «Steam refused this token
    // twice» is such an answer, and the held token is that very one.
    const noTokenAge = this.noToken ? this.now() - this.noToken.at : -1;
    if (!forceRefresh && this.noToken && noTokenAge >= 0 && noTokenAge < NO_TOKEN_MEMORY_MS) {
      throw this.noToken.error;
    }
    if (this.memoryToken && this.now() - this.lastMintAt < MINT_MIN_INTERVAL_MS) {
      return this.memoryToken.value;
    }
    if (!this.pendingToken) {
      const epoch = this.sessionEpoch;
      const pending: Promise<string> = this.mintAccessToken().then(
        (token) => {
          this.noToken = null;
          return token;
        },
        (error: unknown) => {
          // What a mint from a session since let go found out says nothing about the one asked for now.
          if (epoch === this.sessionEpoch) {
            this.noToken = failedForWantOfToken(error) ? { error, at: this.now() } : null;
          }
          throw error;
        },
      ).finally(() => {
        if (this.pendingToken === pending) this.pendingToken = null;
      });
      this.pendingToken = pending;
    }
    return this.pendingToken;
  }

  private async fetchSteamApi(
    method: 'GetInventoryItemsWithDescriptions' | 'GetTradeHistory' | 'GetTradeOffers' | 'GetTradeOffer',
    params: Readonly<Record<string, string>>,
  ): Promise<Record<string, unknown>> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (attempt === 1) await this.refreshAccessToken();
      const token = await this.getAccessToken();
      const query = new URLSearchParams({ ...params, access_token: token });
      const response = await this.fetchImpl(`${STEAM_API_ROOT}/${method}/v1/?${query}`, {
        method: 'GET',
        credentials: 'omit',
        cache: 'no-store',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
        headers: { Accept: 'application/json' },
      });
      if (response.status === 401 || response.status === 403) {
        // Steam's word on this token outranks ours: it is not offered back in,
        // and the retry gets a different one or none.
        this.refusedToken = token;
        if (attempt === 0) continue;
        if (method === 'GetTradeOffers' || method === 'GetTradeOffer') {
          /*
            The offers read refused twice, the retry included. That is «there
            is no token Steam will read offers with», and it is said as that:
            the pass then reads offer endings from Steam's own page instead of
            reporting nothing, and for a minute no read asks Steam again (a
            pass makes a dozen, each of which would be refused twice more). It
            is what a change on Steam's side to the login token would first
            look like.

            Only the offers read decides this. Inventory or history refused
            is that read failing, reported below with its status and with
            nothing remembered: Steam can refuse one method and serve another,
            and a portfolio sync refused on its two inventory reads must not
            cost the next pass its offers.
          */
          const refused = new GatewayPayloadError('INVALID_PAYLOAD', {
            reason: STEAM_TOKEN_REFUSED,
            status: response.status,
          });
          this.noToken = { error: refused, at: this.now() };
          throw refused;
        }
      }
      if (!response.ok) {
        throw new GatewayPayloadError('INVALID_PAYLOAD', {
          reason: 'steam-read-failed',
          status: response.status,
        });
      }
      // A refusal that did not repeat was Steam's hiccup, not the token's end.
      if (token === this.refusedToken) this.refusedToken = null;
      return readResponseRoot(await response.json());
    }
    throw new GatewayPayloadError('INVALID_PAYLOAD', { reason: 'steam-session-unavailable' });
  }

  async readInventoryContext(contextId: SteamInventoryContextId): Promise<SteamInventoryReadResult> {
    if (contextId !== '2' && contextId !== '16') {
      throw new GatewayPayloadError('INVALID_PAYLOAD', { path: '$.contextId' });
    }
    const items: PortfolioItemDto[] = [];
    let startAssetId: string | undefined;

    for (let page = 0; page < MAX_INVENTORY_PAGES; page += 1) {
      const response = await this.fetchSteamApi('GetInventoryItemsWithDescriptions', {
        steamid: this.steamId,
        appid: '730',
        contextid: contextId,
        get_descriptions: 'true',
        get_asset_properties: 'true',
        for_trade_offer_verification: 'true',
        language: 'english',
        count: '2000',
        ...(startAssetId ? { start_assetid: startAssetId } : {}),
      });
      const descriptions = buildDescriptionMap(asArray(response['descriptions']));
      const properties = buildAssetPropertiesMap(response['asset_properties']);

      for (const [index, entry] of asArray(response['assets']).entries()) {
        const asset = asRecord(entry, `$.assets[${index}]`);
        const assetId = requiredDigits(asset['assetid'], `$.assets[${index}].assetid`);
        const classId = requiredDigits(asset['classid'], `$.assets[${index}].classid`);
        const instanceId = requiredDigits(
          asset['instanceid'] ?? '0',
          `$.assets[${index}].instanceid`,
        );
        const description = descriptions.get(`${classId}:${instanceId}`);
        if (!description) {
          throw new GatewayPayloadError('INVALID_PAYLOAD', {
            path: `$.assets[${index}]`,
            reason: 'missing-description',
          });
        }
        const property = properties.get(assetId);
        const { floatValue, paintSeed, defIndex, paintIndex } =
          parseSteamAssetProperties(property);
        const tradable = Number(description['tradable']) === 1;
        const marketable = Number(description['marketable']) === 1;
        const tradableAfter = optionalInteger(
          property?.['tradable_after'] ?? asset['tradable_after'],
        ) ?? tradableAfterFromOwnerDescriptions(description);
        const name = optionalString(description['name'], 240);
        const iconUrl = normalizeIconUrl(description['icon_url']);
        items.push({
          appId: '730',
          contextId,
          assetId,
          classId,
          instanceId,
          amount: requiredDigits(asset['amount'] ?? '1', `$.assets[${index}].amount`),
          marketHashName: normalizeMarketName(description),
          ...(name ? { name } : {}),
          ...(iconUrl ? { iconUrl } : {}),
          tradable,
          marketable,
          onHold: contextId === '16' ||
            (tradableAfter !== undefined && tradableAfter > Math.floor(this.now() / 1_000)),
          ...(tradableAfter !== undefined ? { tradableAfter } : {}),
          ...(floatValue !== undefined ? { floatValue } : {}),
          ...(paintSeed !== undefined ? { paintSeed } : {}),
          ...(defIndex !== undefined ? { defIndex } : {}),
          ...(paintIndex !== undefined ? { paintIndex } : {}),
        });
      }

      const moreItems = response['more_items'] === true || Number(response['more_items']) === 1;
      if (!moreItems) return { contextId, complete: true, items };
      const nextAssetId = optionalString(response['last_assetid'], 32);
      if (!nextAssetId || nextAssetId === startAssetId || !/^[0-9]+$/.test(nextAssetId)) {
        throw new GatewayPayloadError('INVALID_PAYLOAD', { reason: 'inventory-pagination-invalid' });
      }
      startAssetId = nextAssetId;
    }
    throw new GatewayPayloadError('INVALID_PAYLOAD', { reason: 'inventory-pagination-limit' });
  }

  /** One history row, strictly. Callers decide whether a bad row is fatal. */
  private readTradeRowStrict(
    entry: unknown,
    index: number,
    descriptions: ReturnType<typeof buildDescriptionMap>,
  ): PortfolioTradeDto {
    const trade = asRecord(entry, `$.trades[${index}]`);
    const partnerSteamId = requiredDigits(
      trade['steamid_other'],
      `$.trades[${index}].steamid_other`,
      20,
    );
    assertSteamId64(partnerSteamId);
    const occurredAt = optionalInteger(trade['time_init']);
    if (!occurredAt || occurredAt <= 0) {
      throw new GatewayPayloadError('INVALID_PAYLOAD', {
        path: `$.trades[${index}].time_init`,
      });
    }
    return {
      tradeId: requiredDigits(trade['tradeid'], `$.trades[${index}].tradeid`),
      partnerSteamId,
      occurredAt,
      itemsGiven: normalizeTradeItems(
        trade['assets_given'],
        descriptions,
        `$.trades[${index}].assets_given`,
        'given',
      ),
      itemsReceived: normalizeTradeItems(
        trade['assets_received'],
        descriptions,
        `$.trades[${index}].assets_received`,
        'received',
      ),
    };
  }

  async readRecentTrades(
    maxTrades = 100,
    options: SteamTradesReadOptions = {},
  ): Promise<SteamTradesReadResult> {
    /*
      250, not 100, and the ceiling is OURS rather than Steam's.

      `GetTradeHistory` serves 250 happily — CSFloat's extension has asked for
      exactly that on a three-minute alarm for as long as it has existed. Our
      cap was 100 and the P2P tracker asked for 200, so `readRecentTrades` threw
      INVALID_PAYLOAD before making a single request, on EVERY pass, and the
      trade-history half of the tracker had never once run. That is why the
      reversal detection built on it has been blind, and why exactly one of the
      46 P2P orders taken in ten days has any history row against it.

      The number matters beyond fixing the throw: a hundred rows is a busy
      trader's afternoon, and the window this has to cover is Steam's seven-day
      protection period — the whole time a buyer can still reverse the trade.
    */
    if (!Number.isSafeInteger(maxTrades) || maxTrades < 1 || maxTrades > 250) {
      throw new GatewayPayloadError('INVALID_PAYLOAD', { path: '$.maxTrades' });
    }
    const cursor = options.cursor;
    if (cursor && (
      !Number.isSafeInteger(cursor.startAfterTime) || cursor.startAfterTime <= 0 ||
      cursor.startAfterTime > 0xffff_ffff ||
      !/^[0-9]{1,20}$/.test(cursor.startAfterTradeId)
    )) {
      throw new GatewayPayloadError('INVALID_PAYLOAD', { path: '$.tradeHistoryCursor' });
    }
    const wantDescriptions = options.getDescriptions !== false;
    const response = await this.fetchSteamApi('GetTradeHistory', {
      max_trades: String(maxTrades),
      get_descriptions: wantDescriptions ? 'true' : 'false',
      include_failed: 'false',
      include_total: options.includeTotal ? 'true' : 'false',
      language: 'english',
      navigating_back: 'false',
      ...(cursor ? {
        start_after_time: String(cursor.startAfterTime),
        start_after_tradeid: cursor.startAfterTradeId,
      } : {}),
    });
    const descriptions = buildDescriptionMap(asArray(response['descriptions']));
    const skipUnreadable = options.skipUnreadableRows === true;
    const trades = asArray(response['trades']).flatMap((entry, index): PortfolioTradeDto[] => {
      try {
        return [this.readTradeRowStrict(entry, index, descriptions)];
      } catch (error) {
        if (!skipUnreadable) throw error;
        return [];
      }
    });
    const icons: Record<string, string> = {};
    const nameColors: Record<string, string> = {};
    // Status per trade, by the same id the DTO carries — see `statuses`.
    const statuses: Record<string, number> = {};
    const rollbacks: Record<string, string> = {};
    for (const [index, entry] of asArray(response['trades']).entries()) {
      const trade = asRecord(entry, `$.trades[${index}]`);
      const tradeId = optionalString(trade['tradeid'], 32);
      const status = optionalInteger(trade['status']);
      if (tradeId && status !== undefined) statuses[tradeId] = status;
      const rollback = optionalString(trade['rollback_trade'], 32);
      if (tradeId && rollback && /^[0-9]{1,20}$/.test(rollback) && rollback !== '0') rollbacks[tradeId] = rollback;
    }
    for (const [key, description] of descriptions) {
      const iconUrl = normalizeIconUrl(description['icon_url']);
      // Steam's economy CDN resizes on request. Without a size suffix it serves
      // the original, which is ~100 KB per item — hundreds of them on one
      // history page. `96fx96f` covers a 40px slot at 2x for a few KB.
      if (iconUrl) icons[key] = /\/\d+f?x\d+f?$/.test(iconUrl) ? iconUrl : `${iconUrl}/96fx96f`;
      const color = optionalString(description['name_color'], 8);
      // Steam sends a bare hex triplet. Anything else is dropped rather than
      // interpolated into a style attribute.
      if (color && /^[0-9a-fA-F]{6}$/.test(color)) nameColors[key] = `#${color}`;
    }
    // Steam can hand back more rows than `max_trades`, and the DTO caps the run
    // at the same number — one extra row failed the whole sync with a
    // record-limit rejection. Offers were already sliced here; trades were not.
    const totalTrades = optionalInteger(response['total_trades']);
    const hasMore = response['more'] === true || Number(response['more']) === 1;
    return {
      complete: true,
      trades: trades.slice(0, maxTrades),
      icons,
      nameColors,
      statuses,
      rollbacks,
      hasMore,
      ...(totalTrades !== undefined ? { totalTrades } : {}),
    };
  }

  async readTradeOffers(): Promise<SteamOffersReadResult> {
    // Steam returns every offer ever made unless told otherwise. For one real
    // account that was 333 offers, most of them years-dead, and the payload it
    // produced is pure waste: a portfolio only cares about what is live or
    // recently settled. `time_historical_cutoff` bounds the historical half.
    const historicalCutoff = Math.floor(
      (this.now() - OFFER_HISTORY_WINDOW_MS) / 1_000,
    );
    const response = await this.fetchSteamApi('GetTradeOffers', {
      get_received_offers: '1',
      get_sent_offers: '1',
      active_only: '0',
      historical_only: '0',
      time_historical_cutoff: String(historicalCutoff),
      get_descriptions: '1',
      language: 'english',
    });
    const descriptions = buildDescriptionMap(asArray(response['descriptions']));
    const normalizeOffers = (
      value: unknown,
      direction: PortfolioOfferDto['direction'],
    ): PortfolioOfferDto[] => asArray(value).flatMap((entry, index): PortfolioOfferDto[] => {
      const path = direction === 'sent' ? '$.trade_offers_sent' : '$.trade_offers_received';
      const offer = asRecord(entry, `${path}[${index}]`);
      const state = optionalInteger(offer['trade_offer_state']);
      if (!state || state > 32) {
        throw new GatewayPayloadError('INVALID_PAYLOAD', { path: `${path}[${index}]` });
      }
      // Portfolio sync is a record of item movement, so only accepted offers
      // belong here. This gate is also a privacy boundary: notes, trade ids,
      // counterparties and item arrays on live/declined/cancelled offers must
      // never be inspected or classified by the portfolio path.
      if (state !== 3) return [];
      const createdAt = optionalInteger(offer['time_created']);
      if (!createdAt) {
        throw new GatewayPayloadError('INVALID_PAYLOAD', { path: `${path}[${index}]` });
      }
      const completedTradeId = optionalString(offer['tradeid'], 32);
      const marketplaceHint = marketplaceHintFromOfferMessage(offer['message']);
      const expiresAt = optionalPortfolioTimestamp(offer['expiration_time']);
      const escrowEndAt = optionalPortfolioTimestamp(offer['escrow_end_date']);
      return [{
        offerId: requiredDigits(offer['tradeofferid'], `${path}[${index}].tradeofferid`),
        direction,
        partnerAccountId: requiredDigits(
          offer['accountid_other'],
          `${path}[${index}].accountid_other`,
          12,
        ),
        state,
        createdAt,
        ...(completedTradeId !== undefined ? {
          completedTradeId: requiredDigits(
            completedTradeId,
            `${path}[${index}].tradeid`,
          ),
        } : {}),
        ...(marketplaceHint !== undefined ? { marketplaceHint } : {}),
        ...(expiresAt !== undefined ? { expiresAt } : {}),
        ...(escrowEndAt !== undefined ? { escrowEndAt } : {}),
        itemsToGive: normalizeTradeItems(
          offer['items_to_give'],
          descriptions,
          `${path}[${index}].items_to_give`,
          'given',
        ),
        itemsToReceive: normalizeTradeItems(
          offer['items_to_receive'],
          descriptions,
          `${path}[${index}].items_to_receive`,
          'received',
        ),
      }];
    });
    const normalized = [
      ...normalizeOffers(response['trade_offers_received'], 'received'),
      ...normalizeOffers(response['trade_offers_sent'], 'sent'),
    ].sort(newestOfferFirst);
    const truncated = normalized.length > MAX_PORTFOLIO_OFFERS_PER_RUN;
    return {
      complete: true,
      offers: normalized.slice(0, MAX_PORTFOLIO_OFFERS_PER_RUN),
      ...(truncated ? { warningCode: STEAM_OFFERS_TRUNCATED_WARNING } : {}),
    };
  }

  /**
   * Page-facing sibling of `readTradeOffers`. Deliberately separate: the
   * portfolio read is strict (it throws on an odd row, caps the run and drops
   * non-CS2 items) because a malformed sync is worse than no sync. On the page
   * the opposite holds — one strange offer must not blank out prices, stickers
   * and rarity colours for the whole list, so this read skips what it cannot
   * parse and keeps going. The credential still never leaves the provider.
   */
  async readTradeOffersForDisplay(
    options: SteamOffersDisplayReadOptions = {},
  ): Promise<SteamOffersDisplayReadResult> {
    // Settled offers still sit on the page (declined, cancelled), and they
    // carried overlays before, so the historical half stays in — bounded by the
    // same window the portfolio read uses rather than Steam's full history.
    const historicalCutoff = Math.floor(
      (this.now() - OFFER_HISTORY_WINDOW_MS) / 1_000,
    );
    /*
      With `active_only`, Steam ALSO returns every offer whose state changed
      after `time_historical_cutoff`, and what it does with no cutoff at all is
      its own business. A cutoff a year ahead asks for the active offers and
      nothing else, the same way steam-tradeoffer-manager asks. The scam check
      reads a heavy trader's inbox with this on every pass; his history is not
      what it is looking for.
    */
    const activeOnlyCutoff = Math.floor(this.now() / 1_000) + 365 * 24 * 60 * 60;
    const response = await this.fetchSteamApi('GetTradeOffers', {
      get_received_offers: options.received === false ? '0' : '1',
      get_sent_offers: options.sent === false ? '0' : '1',
      active_only: options.activeOnly ? '1' : '0',
      historical_only: '0',
      time_historical_cutoff: String(options.activeOnly ? activeOnlyCutoff : historicalCutoff),
      ...(options.descriptions === false
        ? {}
        : { get_descriptions: '1', language: 'english' }),
    });
    const descriptions = buildDescriptionMap(asArray(response['descriptions']));

    const readOffers = (
      value: unknown,
      direction: 'sent' | 'received',
    ): SteamOfferDisplayOffer[] => {
      const path = `$.trade_offers_${direction}`;
      return asArray(value).flatMap((entry, index) => {
        const offer = asRecord(entry, `${path}[${index}]`);
        const offerId = optionalString(offer['tradeofferid'], 32);
        // The page keys every overlay off the DOM id `tradeofferid_<id>`.
        // Without a usable id there is nothing to attach to.
        if (!offerId || !/^[0-9]+$/.test(offerId)) return [];
        return [{
          tradeofferid: offerId,
          accountid_other: optionalString(offer['accountid_other'], 12) ?? '',
          trade_offer_state: optionalInteger(offer['trade_offer_state']) ?? 0,
          time_created: optionalInteger(offer['time_created']) ?? 0,
          ...(optionalInteger(offer['time_updated']) !== undefined
            ? { time_updated: optionalInteger(offer['time_updated']) }
            : {}),
          ...(optionalInteger(offer['expiration_time']) !== undefined
            ? { expiration_time: optionalInteger(offer['expiration_time']) }
            : {}),
          ...(optionalInteger(offer['escrow_end_date']) !== undefined
            ? { escrow_end_date: optionalInteger(offer['escrow_end_date']) }
            : {}),
          direction,
          items_to_give: readDisplayItems(
            offer['items_to_give'],
            descriptions,
            `${path}[${index}].items_to_give`,
          ),
          items_to_receive: readDisplayItems(
            offer['items_to_receive'],
            descriptions,
            `${path}[${index}].items_to_receive`,
          ),
        }];
      });
    };

    return {
      complete: true,
      offers: [
        ...readOffers(response['trade_offers_received'], 'received'),
        ...readOffers(response['trade_offers_sent'], 'sent'),
      ],
    };
  }

  async readTradeOfferState(offerId: string): Promise<number | null> {
    if (!/^[0-9]{1,32}$/.test(offerId)) {
      throw new GatewayPayloadError('INVALID_PAYLOAD', { path: '$.tradeofferid' });
    }
    // No descriptions: the only field wanted is the state. Steam answers an
    // offer this account is not a party to (or one it has forgotten) with an
    // empty `response`, which is "no answer", not "dead".
    const response = await this.fetchSteamApi('GetTradeOffer', { tradeofferid: offerId });
    const offer = response['offer'];
    if (typeof offer !== 'object' || offer === null || Array.isArray(offer)) return null;
    const record = offer as Record<string, unknown>;
    // The id is checked too: a state is only worth anything for the offer that was asked about.
    if (optionalString(record['tradeofferid'], 32) !== offerId) return null;
    const state = optionalInteger(record['trade_offer_state']);
    return state !== undefined && state > 0 && state <= 32 ? state : null;
  }

  lastUnreadOfferShapes(): ReadonlyArray<SentOfferPageShape> {
    return this.unreadOfferShapes;
  }

  async readSentOfferEndingsFromPage(): Promise<SentOfferPageRow[]> {
    this.unreadOfferShapes = [];
    const response = await this.fetchImpl(STEAM_SENT_OFFERS_PAGE, {
      method: 'GET',
      credentials: 'include',
      redirect: 'follow',
      headers: { Accept: STEAM_PAGE_ACCEPT },
    });
    if (!response.ok) {
      throw new GatewayPayloadError('INVALID_PAYLOAD', { reason: 'steam-offers-page-unreadable', status: response.status });
    }
    // Signed out, `/my/` lands on the login page: a 200, and not the offers.
    let landed: URL;
    try {
      landed = new URL(response.url);
    } catch {
      throw new GatewayPayloadError('INVALID_PAYLOAD', { reason: 'steam-offers-page-unreadable' });
    }
    if (landed.origin !== 'https://steamcommunity.com' || !SENT_OFFERS_PAGE_PATH.test(landed.pathname)) {
      throw new GatewayPayloadError('INVALID_PAYLOAD', { reason: 'steam-session-unavailable' });
    }
    const html = await response.text();
    if (html.length > SENT_OFFERS_PAGE_MAX_CHARS) {
      throw new GatewayPayloadError('INVALID_PAYLOAD', { reason: 'steam-offers-page-unreadable', chars: html.length });
    }
    const page = parseSentOffersPage(html);
    // The states are English words. A page Steam served in another language
    // has none this file knows: said as «unreadable», not as «no offers ended».
    if (page.language !== null && !/^en\b/i.test(page.language)) {
      throw new GatewayPayloadError('INVALID_PAYLOAD', { reason: 'steam-offers-page-unreadable', language: page.language.slice(0, 12) });
    }
    // The same identity rule as the token: these are read as `this.steamId`'s
    // offers, so a page that names another account, or nobody, is not used.
    if (page.steamId === null) {
      throw new GatewayPayloadError('INVALID_PAYLOAD', { reason: 'steam-offers-page-unreadable' });
    }
    if (page.steamId !== this.steamId) {
      throw new GatewayPayloadError('INVALID_PAYLOAD', { reason: 'steam-account-mismatch' });
    }
    // Only now, with the page known to be this account's and in English.
    this.unreadOfferShapes = page.unread;
    return page.rows;
  }

  async readTradeOfferForAccept(offerId: string): Promise<OfferForAccept | null> {
    if (!/^[0-9]{1,32}$/.test(offerId)) {
      throw new GatewayPayloadError('INVALID_PAYLOAD', { path: '$.tradeofferid' });
    }
    const response = await this.fetchSteamApi('GetTradeOffer', { tradeofferid: offerId });
    const offer = response['offer'];
    if (typeof offer !== 'object' || offer === null || Array.isArray(offer)) return null;
    const record = offer as Record<string, unknown>;
    if (optionalString(record['tradeofferid'], 32) !== offerId) return null;
    const state = optionalInteger(record['trade_offer_state']);
    const account = optionalString(record['accountid_other'], 12);
    if (state === undefined || !account || !/^[0-9]+$/.test(account)) return null;
    const rows = (value: unknown): OfferAcceptItem[] => (Array.isArray(value) ? value : []).map((entry) => {
      const row = typeof entry === 'object' && entry !== null && !Array.isArray(entry)
        ? entry as Record<string, unknown>
        : {};
      return {
        appid: optionalString(row['appid'], 10) ?? '',
        contextid: optionalString(row['contextid'], 10) ?? '',
        assetid: optionalString(row['assetid'], 32) ?? '',
        amount: optionalString(row['amount'], 12) ?? '',
      };
    });
    return {
      tradeofferid: offerId,
      accountid_other: account,
      trade_offer_state: state,
      items_to_give: rows(record['items_to_give']),
      items_to_receive: rows(record['items_to_receive']),
    };
  }

  async readTradeOfferTradeId(offerId: string): Promise<string | null> {
    if (!/^[0-9]{1,32}$/.test(offerId)) {
      throw new GatewayPayloadError('INVALID_PAYLOAD', { path: '$.tradeofferid' });
    }
    const response = await this.fetchSteamApi('GetTradeOffer', { tradeofferid: offerId });
    const offer = response['offer'];
    if (typeof offer !== 'object' || offer === null || Array.isArray(offer)) return null;
    const record = offer as Record<string, unknown>;
    if (optionalString(record['tradeofferid'], 32) !== offerId) return null;
    const tradeId = optionalString(record['tradeid'], 32);
    return tradeId && /^[0-9]+$/.test(tradeId) ? tradeId : null;
  }

  async notarizeTradeStatus<T>(
    tradeId: string,
    prove: (request: { uri: string; secret: string }) => Promise<T>,
  ): Promise<T> {
    if (!/^[0-9]{1,32}$/.test(tradeId)) {
      throw new GatewayPayloadError('INVALID_PAYLOAD', { path: '$.tradeid' });
    }
    // Encoded once and used for both: the prover hides `secret` by finding
    // these exact bytes in the request it sent.
    const secret = encodeURIComponent(await this.getAccessToken());
    const query = new URLSearchParams({ tradeid: tradeId, get_descriptions: 'false' });
    // The token goes last, so what the notary sees is a request that ends in it.
    return prove({
      uri: `${new URL(STEAM_API_ROOT).pathname}/GetTradeStatus/v1/?${query}&access_token=${secret}`,
      secret,
    });
  }
}

export function createSteamReadSessionProvider(
  options: SteamReadSessionProviderOptions,
): SteamReadSessionProvider {
  return new BrowserSteamReadSessionProvider(options.steamId, options);
}
