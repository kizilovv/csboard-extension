// ============================================================
// CSBOARD Background Service Worker — Senior Architecture
// ============================================================
// Single responsibility: message routing + periodic tasks.
// All business logic lives in api.ts / storage.ts.
// Uses typed message router — zero `any`, zero `switch`.

import { getApiBase, SITE_BASE } from '../shared/config';
import { sendP2PTradeForOrder } from './p2p-trade-send';
import { sendTopUpDealTrade } from './topup-deal-send';
import {
  ensureP2PTrackAlarm,
  P2P_TRACK_ALARM,
  registerP2PTrackAlarm,
  reportExtensionStatus,
  setP2PPassInFlight,
  trackP2PTrades,
  type HistoryTrade,
  type TrackedOffer,
  type TrackOutcome,
} from './p2p-trade-tracker';
import { runP2PCancellations } from './p2p-trade-cancel';
import { offersOrPageEndings } from './p2p-offers-fallback';
import type { SentOfferPageRow } from '../shared/steam-sent-offers-page';
import { startTradeTaskRun } from './trade-task-run';
import { runTradeTaskTracking } from './trade-task-tracker';
import type { SentOfferSnapshot } from '../shared/trade-task-protocol';
import { acceptInTab, runGiftAutoAccept } from './gift-auto-accept';
import { namedItems, steamId64FromAccountId } from '../shared/gift-offers';
import { acceptSwapOffer, liveSwapAcceptDeps } from './swap-offer-accept';
import { followAccountGiftSetting, shareLocalGiftFlip } from './gift-setting-sync';
import { runP2PScamGuard } from './p2p-scam-guard';
import { beginMySalesPass, endMySalesPass } from './csboard-sales-read';
import {
  checkInSteam,
  patchSchedule,
  readSchedule,
  shouldCatchUp,
  tickKind,
  type P2PSchedule,
  type SteamVerdict,
} from './p2p-pass-schedule';
import { runBuyoutScamGuard } from './buyout-scam-guard';
import {
  P2P_SALES_BADGE_ALARM,
  registerSalesBadgeAlarm,
  repaintActionBadge,
  runSalesBadgePass,
} from './p2p-sales-badge';
import { runNotaryProofs } from './p2p-notary';
import {
  STEAM_LOGIN_REFRESH_ORIGINS,
  readSteamSessionState,
  writeSteamSessionState,
  type SteamSessionSnapshot,
  type SteamSessionVerdict,
} from '../shared/steam-session-state';
import {
  priceEngine,
  type CompactPrice,
  type PriceEngineSettings,
} from '../shared/price-engine';
import { getAuthStatus, logout, readAccountForSync, unwrapAuthMeUserPayload } from '../shared/api';
import {
  browserRenewalTab,
  mayRenewSteamLogin,
  readRenewalState,
  renewSteamLoginInTab,
  writeRenewalState,
} from './steam-login-renewal';
import {
  CSBOARD_DIRECT_SYNC_PATH,
  interpretCsboardDirectSyncResponse,
  runCsboardDirectSync,
  type CsboardDirectSyncOutcome,
  type CsboardDirectSyncRequestBody,
  type CsboardDirectSyncUploadVerdict,
} from './csboard-direct-sync';
import { getTradeHoldItems } from '../shared/steam-api';
import { fetchSteamSession } from './steam-session';
import { resolvePassSteamAccess, type PassSteamAccess } from './steam-pass-access';
import { installSteamStoreRefreshRules } from './steam-store-refresh-rules';
import { canReadLoginCookie, readLoginCookie, steamAccessToAsk } from './steam-login-cookie';
import { createMessageRouter } from '../shared/message-bus';
import { priceHistoryTrade } from '../shared/history-pricing';
import { createRetryingLazyPromise } from '../shared/retrying-lazy-promise';
import {
  getSettings,
  runMigrations,
  updateSettings,
} from '../shared/storage';
import { createLogger } from '../shared/logger';
import type { MarketHashName, PriceData } from '../shared/types';
import { describeError, GatewayPayloadError } from '../shared/gateway-dto';
import {
  isSteamTokenExpired,
  isTrustedSteamPageSender,
  normalizeSteamPageCredential,
  normalizeSteamPageCredentialResponse,
  STEAM_COMMUNITY_ORIGIN,
  steamTokenExpiresAt,
  type SteamPageCredential,
  type SteamPageCredentialRequest,
} from '../shared/steam-page-credential';
import {
  DEFAULT_POPUP_SETTINGS,
  DEFAULT_PORTFOLIO_STATUS,
  POPUP_SETTINGS_SCHEMA_VERSION,
  isSupportedCurrency,
  isSupportedPriceSource,
  type PopupSettingsV2,
  type PortfolioSource,
  type PortfolioSourceStatus,
  type PortfolioSyncStatus,
  type PricePreferenceSyncStatus,
} from '../popup/contracts';
import {
  createSteamReadSessionProvider,
  type SteamOfferDisplayItem,
  type SteamReadSessionProvider,
} from './steam-read-session-provider';
import {
  registerExternalStatusRouter,
  type ExternalManualSyncResult,
  type ExternalSyncRefusalCode,
  type ExternalSyncStatusSnapshot,
  type InternalGatewayStatus,
} from './external-router';
import { IndexedDbDeviceKeyStore } from './device-key-store';
import { ProtectedGatewayClient } from './gateway-client';
import {
  GatewayController,
  PortfolioSyncCancelledError,
} from './gateway-controller';
import { clearGatewayOutbox } from './sync-outbox';
import { syncChatSteamOffers } from './chat-steam-offers';
import { readGatewayBuildConfig } from './gateway-config';

const logger = createLogger('background');

function requirePopupSender(sender: chrome.runtime.MessageSender): void {
  const popupUrl = chrome.runtime.getURL('popup/popup.html');
  if (sender.id !== chrome.runtime.id || sender.url !== popupUrl) {
    throw new Error('POPUP_ONLY_OPERATION');
  }
}

// ============================================================
// Message Router (replaces monolithic switch statement)
// ============================================================

const router = createMessageRouter();

// --- Auth (cookie-based — no tokens, just check /auth/me with cookies) ---
router.on('GET_AUTH_STATUS', async () => {
  return getAuthStatus();
});

router.on('LOGOUT', async () => {
  await logout();
  return { success: true as const };
});

// --- Pricing — read from local price-engine cache (full dump from /api/extension/prices) ---
router.on('GET_PRICES', async (msg) => {
  await priceEngine.init();
  const items = msg.data.items as MarketHashName[];
  const out: Record<string, PriceData> = {};
  for (const name of items) {
    const compact = (priceEngine as unknown as { prices: Record<string, CompactPrice> }).prices[name];
    if (!compact) continue;
    out[name] = {
      marketHashName: name,
      ...(compact.s != null ? { steam: compact.s } : {}),
      ...(compact.b != null ? { buff163: compact.b } : {}),
      ...(compact.bo != null ? { buff163_buy: compact.bo } : {}),
      ...(compact.cf != null ? { csfloat: compact.cf } : {}),
      ...(compact.sp != null ? { skinport: compact.sp } : {}),
      ...(compact.dm != null ? { dmarket: compact.dm } : {}),
      ...(compact.yp != null ? { youpin: compact.yp } : {}),
      ...(compact.ls != null ? { lisskins: compact.ls } : {}),
    } as PriceData;
  }
  return out;
});

router.on('REFRESH_PRICES', async () => {
  return refreshAllPrices();
});

// --- Fixed Steam read provider ---
// The provider owns its memory-only credential. Messages never carry or return it.
let steamReadProvider: SteamReadSessionProvider | null = null;
let steamReadProviderAccount: string | null = null;
const MAX_STEAM_CREDENTIAL_TABS = 5;
// Long enough for a tab whose own token has expired to fetch a fresh one
// first-party (page-credential-bridge.ts) and still answer within this ask.
const STEAM_CREDENTIAL_TAB_TIMEOUT_MS = 3_000;
let steamCredentialRequestInFlight: {
  readonly steamId: string;
  readonly promise: Promise<SteamPageCredential | null>;
} | null = null;

function isTrustedSteamTab(tab: chrome.tabs.Tab): tab is chrome.tabs.Tab & { id: number; url: string } {
  if (!Number.isSafeInteger(tab.id) || typeof tab.url !== 'string') return false;
  try {
    const url = new URL(tab.url);
    return url.origin === STEAM_COMMUNITY_ORIGIN && !url.username && !url.password;
  } catch {
    return false;
  }
}

function withSteamCredentialTimeout(promise: Promise<unknown>): Promise<unknown> {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      settled = true;
      resolve(null);
    }, STEAM_CREDENTIAL_TAB_TIMEOUT_MS);
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(null);
      },
    );
  });
}

function requestSteamPageCredential(expectedSteamId: string): Promise<SteamPageCredential | null> {
  if (steamCredentialRequestInFlight?.steamId === expectedSteamId) {
    return steamCredentialRequestInFlight.promise;
  }
  const pending = performSteamPageCredentialRequest(expectedSteamId);
  const tracked = pending.finally(() => {
    if (steamCredentialRequestInFlight?.promise === tracked) {
      steamCredentialRequestInFlight = null;
    }
  });
  steamCredentialRequestInFlight = { steamId: expectedSteamId, promise: tracked };
  return tracked;
}

async function performSteamPageCredentialRequest(
  expectedSteamId: string,
): Promise<SteamPageCredential | null> {
  let tabs: chrome.tabs.Tab[];
  try {
    tabs = await chrome.tabs.query({ url: `${STEAM_COMMUNITY_ORIGIN}/*` });
  } catch {
    return null;
  }
  const request: SteamPageCredentialRequest = {
    type: 'REQUEST_STEAM_PAGE_CREDENTIAL',
    version: 1,
  };
  const candidates = tabs.filter(isTrustedSteamTab).slice(0, MAX_STEAM_CREDENTIAL_TABS);
  const responses = await Promise.all(candidates.map(async (tab) => {
    try {
      const response = await withSteamCredentialTimeout(
        chrome.tabs.sendMessage(tab.id, request),
      );
      return normalizeSteamPageCredentialResponse(response);
    } catch {
      return null;
    }
  }));
  /*
    The tab whose token lives longest, not the first one Chrome lists. Tabs come
    back in window order, so a Steam tab left open since yesterday sits ahead of
    the one opened a minute ago and its long-dead token won every time.
  */
  const now = Date.now();
  const matching = responses
    .filter((credential): credential is SteamPageCredential => (
      credential?.pageSteamId === expectedSteamId &&
      !isSteamTokenExpired(credential.pageAccessToken, now)
    ))
    .sort((a, b) => (
      (steamTokenExpiresAt(b.pageAccessToken) ?? 0) - (steamTokenExpiresAt(a.pageAccessToken) ?? 0)
    ))[0];
  if (matching) return matching;
  // A tab of the right account with a dead token is no credential, and no
  // mismatch either.
  if (responses.some((credential) => credential?.pageSteamId === expectedSteamId)) return null;
  if (responses.some((credential) => credential !== null)) {
    throw new Error('STEAM_ACCOUNT_MISMATCH');
  }
  return null;
}

/**
 * `pageCredential` is a webapi token a content script read straight out of the
 * page DOM. It is the reliable source: the service worker's own fetch to
 * steamcommunity.com is cross-site from the extension origin, so with
 * third-party cookies blocked it sees a logged-out page and every read fails
 * with STEAM_SESSION_REQUIRED while the user is plainly signed in.
 */
/*
  When the store login was last renewed. In session storage, not in the
  provider: the worker is stopped between passes and a new provider would
  renew again on almost every pass. Session storage ends with the browser,
  which is when a renewal is worth trying again anyway.
*/
const STORE_RENEW_AT_KEY = 'steamStoreRenewAt';
const STORE_RENEW_CLOCK = {
  read: async (): Promise<number> => {
    const stored = await chrome.storage.session.get(STORE_RENEW_AT_KEY);
    const at = stored[STORE_RENEW_AT_KEY];
    return typeof at === 'number' && Number.isFinite(at) ? at : 0;
  },
  write: async (at: number): Promise<void> => {
    await chrome.storage.session.set({ [STORE_RENEW_AT_KEY]: at });
  },
};

async function getSteamReadProvider(
  expectedSteamId?: string,
  pageCredential?: { token?: string; steamId?: string },
): Promise<SteamReadSessionProvider> {
  let pageSteamId = pageCredential?.steamId;
  let pageToken = pageCredential?.token;
  // A credential bridge has already bound a fresh token to this exact paired
  // account. Re-probing steamcommunity.com from the extension origin here
  // would discard that first-party proof under third-party-cookie blocking.
  if (!pageSteamId && !pageToken && expectedSteamId && steamReadProvider &&
      steamReadProviderAccount === expectedSteamId &&
      steamReadProvider.hasUsableAccessToken?.()) {
    return steamReadProvider;
  }
  if (!pageSteamId && !pageToken && expectedSteamId) {
    const firstParty = await requestSteamPageCredential(expectedSteamId);
    if (firstParty) {
      pageSteamId = firstParty.pageSteamId;
      pageToken = firstParty.pageAccessToken;
    }
  }
  // A page-supplied identity is first-party proof of who is signed in, so it
  // stands in for the session probe the worker cannot always make.
  const session = pageSteamId && pageToken
    ? { ok: true as const, value: { isLoggedIn: true, steamId: pageSteamId } }
    : await fetchSteamSession();
  if (!session.ok || !session.value.isLoggedIn || !session.value.steamId) {
    clearSteamReadProvider();
    throw session.ok ? new SteamSignedOutError() : new Error('STEAM_SESSION_REQUIRED');
  }
  const actualSteamId = session.value.steamId;
  if (expectedSteamId && actualSteamId !== expectedSteamId) {
    clearSteamReadProvider();
    throw new Error('STEAM_ACCOUNT_MISMATCH');
  }
  if (!steamReadProvider || steamReadProviderAccount !== actualSteamId) {
    clearSteamReadProvider();
    steamReadProvider = createSteamReadSessionProvider({
      steamId: actualSteamId,
      requestFirstPartyCredential: async () => {
        const credential = await requestSteamPageCredential(actualSteamId);
        return credential
          ? { token: credential.pageAccessToken, steamId: credential.pageSteamId }
          : null;
      },
      hasStoreAccess: () => chrome.permissions
        .contains({ origins: STEAM_LOGIN_REFRESH_ORIGINS })
        .catch(() => false),
      storeRenewClock: STORE_RENEW_CLOCK,
      // The token out of the browser's Steam login, when this install may read it (steam-login-cookie.ts).
      loginCookie: { available: canReadLoginCookie, read: readLoginCookie },
    });
    steamReadProviderAccount = actualSteamId;
  }
  if (pageToken && pageSteamId) {
    steamReadProvider.offerAccessToken(pageToken, pageSteamId);
  }
  return steamReadProvider;
}

function clearSteamReadProvider(): void {
  steamReadProvider?.forgetSession();
  steamReadProvider = null;
  steamReadProviderAccount = null;
}

/*
  Steam answered, and nobody is signed in — as opposed to Steam not answering.

  Both used to be one bare STEAM_SESSION_REQUIRED, and for every caller that
  maps the error to a refusal code they still are: same message, same string.
  The difference matters only to the Steam-login warning, which must not light
  up because the laptop is offline or Steam is down for maintenance — telling
  a seller to log in when he is logged in is how a warning stops being read.
*/
class SteamSignedOutError extends Error {
  constructor() {
    super('STEAM_SESSION_REQUIRED');
  }
}

/** The pass's way to Steam — see steam-pass-access.ts for why it names the account. */
function openSteamForPass(): Promise<PassSteamAccess<SteamReadSessionProvider>> {
  return resolvePassSteamAccess({
    readCsboardAccount: readAccountForSync,
    openReader: (expectedSteamId) => getSteamReadProvider(expectedSteamId),
    isSignedOut: (error) => error instanceof SteamSignedOutError,
  });
}

/*
  The pass's way to Steam, with one try at bringing a lapsed login back.

  A read that finds nobody signed in is, most days, a login whose daily
  renewal is due and not a seller who signed out (steam-login-renewal.ts has
  the whole story and the rules for how rarely this may happen). So before the
  pass reports `missing`, the Steam page that renews it is opened in a
  background tab, and the read is made again while that tab is still there to
  vouch for the login.

  Stamped before the tab opens: a worker that is stopped half-way must not find
  itself free to open another one on the next pass.
*/
let steamRenewal: Promise<PassSteamAccess<SteamReadSessionProvider> | null> | null = null;

async function openSteamForPassRenewing(): Promise<PassSteamAccess<SteamReadSessionProvider>> {
  const access = await openSteamForPass();
  if (access.state !== 'missing') return access;
  if (!steamRenewal) {
    steamRenewal = renewLapsedSteamLogin().finally(() => {
      steamRenewal = null;
    });
  }
  const renewed = await steamRenewal.catch((error): null => {
    logger.warn('Steam login renewal failed', { error: String(error) });
    return null;
  });
  return renewed ?? access;
}

/** The read made after a renewal, or null when nothing was renewed. */
async function renewLapsedSteamLogin(): Promise<PassSteamAccess<SteamReadSessionProvider> | null> {
  const [schedule, state] = await Promise.all([readSchedule(), readRenewalState()]);
  const now = Date.now();
  if (!mayRenewSteamLogin({ now, steamOkAt: schedule.steamOkAt, state })) return null;
  await writeRenewalState({ lastAttemptAt: now, lastOutcome: 'unreachable' });
  let after: PassSteamAccess<SteamReadSessionProvider> | null = null;
  const outcome = await renewSteamLoginInTab(browserRenewalTab, async () => {
    after = await openSteamForPass();
  });
  // No window to open the page in: nothing was tried, so nothing is held
  // against the next pass.
  if (outcome === null) {
    await writeRenewalState(state);
    return null;
  }
  await writeRenewalState({ lastAttemptAt: now, lastOutcome: outcome });
  logger.info('Steam login renewal', { outcome });
  const read = after as PassSteamAccess<SteamReadSessionProvider> | null;
  return read && read.state === 'ok' ? read : null;
}

/*
  Record what a check found and put it on the toolbar icon.

  Repaints on every call, not only on a change: the stored state outlives a
  browser restart and the badge does not, so "still missing" has to be painted
  again. Returns what was stored before, or null when storage would not say.
*/
async function noteSteamSession(verdict: SteamSessionVerdict): Promise<SteamSessionSnapshot | null> {
  try {
    const previous = await writeSteamSessionState(verdict);
    await repaintActionBadge();
    return previous;
  } catch (error) {
    logger.warn('Could not record the Steam login state', { error: String(error) });
    return null;
  }
}

/*
  A fresh look at the Steam login, outside the tracking pass.

  The pass is what clears the warning, and it runs every three minutes at best
  and hourly at worst. A seller who just followed the popup to Steam's login
  page should not come back to the same warning for an hour, so two places ask
  sooner: the popup when it opens, and a signed-in steamcommunity.com page when
  it loads. Each only while the stored state says `missing` — a healthy install
  never pays for this.

  Same way to Steam as the pass (openSteamForPass: the page bridge for the
  csboard account, then the worker's own read), so the two cannot disagree
  and flap the badge. When the login is back it runs the pass straight away,
  not through the rate-limited catch-up: the pass that just reported `missing`
  is usually minutes old, the catch-up would skip, and csboard would keep
  saying "log into Steam" for up to an hour to a seller who just did. Once
  per missing-to-ok transition, so it cannot turn into a loop.
*/
let steamSessionRecheck: Promise<SteamSessionSnapshot> | null = null;

function recheckSteamSession(): Promise<SteamSessionSnapshot> {
  if (!steamSessionRecheck) {
    steamSessionRecheck = performSteamSessionRecheck().finally(() => {
      steamSessionRecheck = null;
    });
  }
  return steamSessionRecheck;
}

async function performSteamSessionRecheck(): Promise<SteamSessionSnapshot> {
  const access = await openSteamForPass();
  // Steam did not answer: no verdict, and the last one stands.
  if (access.state === 'unreachable') return readSteamSessionState();
  const verdict: SteamSessionVerdict = access.state;
  const previous = await noteSteamSession(verdict);
  // Not while a pass is itself renewing the login: that pass goes on as `ok`
  // the moment its tab answers, and a second one beside it reads Steam twice.
  if (verdict === 'ok' && previous?.state === 'missing' && !steamRenewal) {
    void runP2PTrackingPass().catch((error) => {
      logger.warn('P2P pass after Steam login failed', { error: String(error) });
    });
  }
  return readSteamSessionState();
}

/*
  CSFloat's keep-alive, as CSFloat does it: the worker loads steamcommunity.com
  as a page at least every 30 minutes, whether or not a Steam tab is open and
  whether or not a trade is in flight. That page load is what Steam renews the
  login on (the hop through login.steampowered.com, hence the grant).

  We only ever made that load when the tab bridge had nothing and a pass was
  due: hourly with nothing in flight, and never while a Steam tab answered. So
  the login ran out at 24 hours and stayed out until the seller opened Steam
  by hand (owner, 2026-10-10, 1.1.30 with the grant given).
*/
const STEAM_KEEPALIVE_ALARM = 'steam-session-keepalive';
const STEAM_KEEPALIVE_MINUTES = 30;

/*
  `cookies` taken back (chrome://extensions, or the optional grant removed): a
  token read from the login cookie while it was held is let go at once, not
  when its memory runs out. «Where the permission is held» is meant literally.
*/
chrome.permissions.onRemoved?.addListener((permissions) => {
  if (permissions.permissions?.includes('cookies') === true) steamReadProvider?.forgetSession();
});

async function keepSteamSessionAlive(): Promise<void> {
  const granted = await chrome.permissions
    .contains({ origins: STEAM_LOGIN_REFRESH_ORIGINS })
    .catch(() => false);
  // Without the grant the renewal hop cannot be followed, so the load is moot.
  if (!granted) return;
  const session = await fetchSteamSession();
  if (!session.ok || !session.value.isLoggedIn) return;
  // Renewed while the badge still says "log in": clear it and run the pass now.
  if ((await readSteamSessionState()).state === 'missing') await recheckSteamSession();
}

// --- Opt-in encrypted portfolio gateway ---
const PORTFOLIO_UI_STATUS_KEY = 'csboard_portfolio_ui_status_v1';

interface StoredPortfolioUiStatus {
  readonly lastAttemptedAt: number | null;
  readonly lastSuccessfulAt: number | null;
  readonly sourceRecords: Partial<Record<PortfolioSource, number>>;
  readonly sourceErrors: Partial<Record<PortfolioSource, string>>;
  readonly sourceWarnings: Partial<Record<PortfolioSource, string>>;
  readonly errorCode?: string;
  readonly connectionOverride?: 'revoked' | 'mismatch' | 'error';
}

const EMPTY_PORTFOLIO_UI_STATUS: StoredPortfolioUiStatus = {
  lastAttemptedAt: null,
  lastSuccessfulAt: null,
  sourceRecords: {},
  sourceErrors: {},
  sourceWarnings: {},
};

let gatewayDeviceKeys: IndexedDbDeviceKeyStore | null = null;
const getGatewayController = createRetryingLazyPromise(async () => {
  const buildConfig = readGatewayBuildConfig();
  const apiBase = await getApiBase();
  const origin = new URL(apiBase).origin;
  if (!buildConfig.allowedOrigins.includes(origin)) {
    throw new Error('GATEWAY_ORIGIN_NOT_PINNED');
  }
  const deviceKeys = getGatewayDeviceKeys();
  const client = new ProtectedGatewayClient({
    gatewayOrigin: origin,
    allowedGatewayOrigins: buildConfig.allowedOrigins,
    pinnedDiscoveryRoot: buildConfig.pinnedRoot,
    extensionId: chrome.runtime.id,
    extensionVersion: chrome.runtime.getManifest().version,
  }, deviceKeys);
  return new GatewayController({
    client,
    deviceKeys,
    extensionVersion: chrome.runtime.getManifest().version,
    createSteamProvider: (steamId) => getSteamReadProvider(steamId),
    getEnabledSources: async () => {
      const settings = await getSettings();
      if (!settings.portfolioSyncEnabled || !hasEnabledPortfolioSource(settings)) {
        throw new Error('PORTFOLIO_SYNC_NOT_ENABLED');
      }
      return portfolioCollectorSources(settings);
    },
  });
});

function getGatewayDeviceKeys(): IndexedDbDeviceKeyStore {
  gatewayDeviceKeys ??= new IndexedDbDeviceKeyStore();
  return gatewayDeviceKeys;
}

type ExtensionSettings = Awaited<ReturnType<typeof getSettings>>;

/**
 * Only user-visible sources count as consent entry points. Accepted-offer
 * correlation is a bounded enrichment of Trade History, not a third setting;
 * Steam Market history is not shipped yet.
 */
function hasEnabledPortfolioSource(settings: ExtensionSettings): boolean {
  return settings.portfolioSources.inventory || settings.portfolioSources.tradeHistory;
}

/**
 * Translate the two simple popup choices into collector reads. Trade History
 * automatically carries accepted-offer correlation metadata so CSFolder can
 * match a completed trade to its venue hint. The provider/collector boundary
 * limits this read to accepted offers from the last 30 days and strips raw
 * Steam notes before the payload exists.
 */
function portfolioCollectorSources(settings: ExtensionSettings): {
  readonly inventory: boolean;
  readonly tradeHistory: boolean;
  readonly tradeOffers: boolean;
} {
  return {
    inventory: settings.portfolioSyncEnabled && settings.portfolioSources.inventory,
    tradeHistory: settings.portfolioSyncEnabled && settings.portfolioSources.tradeHistory,
    tradeOffers: settings.portfolioSyncEnabled && settings.portfolioSources.tradeHistory,
  };
}

async function readStoredPortfolioUiStatus(): Promise<StoredPortfolioUiStatus> {
  const result = await chrome.storage.local.get(PORTFOLIO_UI_STATUS_KEY);
  const raw = result[PORTFOLIO_UI_STATUS_KEY] as Partial<StoredPortfolioUiStatus> | undefined;
  if (!raw || typeof raw !== 'object') return EMPTY_PORTFOLIO_UI_STATUS;
  const safeTimestamp = (value: unknown): number | null =>
    typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;
  const sourceRecords: Partial<Record<PortfolioSource, number>> = {};
  if (raw.sourceRecords && typeof raw.sourceRecords === 'object') {
    for (const source of ['inventory', 'tradeHistory'] as const) {
      const count = raw.sourceRecords[source];
      if (typeof count === 'number' && Number.isSafeInteger(count) && count >= 0) {
        sourceRecords[source] = count;
      }
    }
  }
  const sourceErrors: Partial<Record<PortfolioSource, string>> = {};
  if (raw.sourceErrors && typeof raw.sourceErrors === 'object') {
    for (const source of ['inventory', 'tradeHistory'] as const) {
      const code = raw.sourceErrors[source];
      if (typeof code === 'string' && /^[A-Z0-9_-]{1,96}$/.test(code)) {
        sourceErrors[source] = code;
      }
    }
  }
  const sourceWarnings: Partial<Record<PortfolioSource, string>> = {};
  if (raw.sourceWarnings && typeof raw.sourceWarnings === 'object') {
    for (const source of ['inventory', 'tradeHistory'] as const) {
      const code = raw.sourceWarnings[source];
      if (typeof code === 'string' && /^[A-Z0-9_-]{1,96}$/.test(code)) {
        sourceWarnings[source] = code;
      }
    }
  }
  const allowedOverrides = new Set(['revoked', 'mismatch', 'error']);
  return {
    lastAttemptedAt: safeTimestamp(raw.lastAttemptedAt),
    lastSuccessfulAt: safeTimestamp(raw.lastSuccessfulAt),
    sourceRecords,
    sourceErrors,
    sourceWarnings,
    ...(typeof raw.errorCode === 'string' && /^[A-Z0-9_-]{1,96}$/.test(raw.errorCode)
      ? { errorCode: raw.errorCode }
      : {}),
    ...(raw.connectionOverride && allowedOverrides.has(raw.connectionOverride)
      ? { connectionOverride: raw.connectionOverride }
      : {}),
  };
}

async function writeStoredPortfolioUiStatus(status: StoredPortfolioUiStatus): Promise<void> {
  await chrome.storage.local.set({ [PORTFOLIO_UI_STATUS_KEY]: status });
}

function safePortfolioErrorCode(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  if (message === 'STEAM_SESSION_REQUIRED') return 'STEAM_SESSION_REQUIRED';
  if (message === 'STEAM_ACCOUNT_MISMATCH') return 'STEAM_ACCOUNT_MISMATCH';
  if (message === 'PORTFOLIO_SYNC_NOT_ENABLED') return 'SYNC_NOT_ENABLED';
  if (message === 'DEVICE_REVOKED') return 'DEVICE_REVOKED';
  if (message === 'GATEWAY_BUILD_CONFIG_UNAVAILABLE' ||
      message === 'GATEWAY_BUILD_CONFIG_INVALID' || message === 'GATEWAY_ORIGIN_NOT_PINNED') {
    return 'GATEWAY_UNCONFIGURED';
  }
  if (error instanceof GatewayPayloadError &&
      error.safeContext['reason'] === 'steam-session-unavailable') {
    return 'STEAM_SESSION_REQUIRED';
  }
  return 'SYNC_FAILED';
}

function sourceStatus(
  source: PortfolioSource,
  enabled: boolean,
  runtimeState: 'idle' | 'syncing' | 'error',
  stored: StoredPortfolioUiStatus,
): PortfolioSourceStatus {
  // Accepted offers are hidden enrichment of Trade History: no independent
  // toggle, progress row, error badge or record counter is exposed.
  if (source === 'tradeOffers') {
    return { enabled: false, state: 'disabled' };
  }
  if (source === 'marketHistory') {
    return { enabled: false, state: 'disabled', errorCode: 'NOT_AVAILABLE_IN_1_1' };
  }
  if (!enabled) return { enabled: false, state: 'disabled' };
  const sourceError = stored.sourceErrors[source];
  const sourceWarning = stored.sourceWarnings[source];
  const state = runtimeState === 'syncing'
    ? 'running'
    : runtimeState === 'error'
      ? 'error'
      : sourceError
        ? 'error'
      : stored.lastSuccessfulAt ? 'success' : 'idle';
  return {
    enabled: true,
    state,
    ...(stored.sourceRecords[source] !== undefined
      ? { records: stored.sourceRecords[source] }
      : {}),
    ...(state === 'error' && (sourceError ?? stored.errorCode)
      ? { errorCode: sourceError ?? stored.errorCode }
      : {}),
    ...(state !== 'error' && sourceWarning ? { warningCode: sourceWarning } : {}),
  };
}

async function buildPortfolioPopupStatus(): Promise<PortfolioSyncStatus> {
  const [settings, stored, autoSync] = await Promise.all([
    getSettings(),
    readStoredPortfolioUiStatus(),
    readPortfolioAutoSyncState().catch(() => EMPTY_PORTFOLIO_AUTO_SYNC_STATE),
  ]);
  let registration = null;
  try {
    registration = await getGatewayDeviceKeys().getRegistration();
  } catch {
    // IndexedDB failures remain a local, non-secret status error.
  }
  let runtimeState: 'idle' | 'syncing' | 'error' = 'idle';
  let pending = 0;
  let controllerFailure: string | undefined;
  try {
    const status = await (await getGatewayController()).status();
    runtimeState = status.syncState;
    pending = status.pendingEncryptedRequests;
    controllerFailure = status.lastFailureCode;
  } catch (error) {
    if (registration) {
      runtimeState = 'error';
      controllerFailure = safePortfolioErrorCode(error);
    }
  }

  const errorCode = controllerFailure ?? stored.errorCode;
  const connectionState: PortfolioSyncStatus['connectionState'] = !registration
    ? 'unpaired'
    : controllerFailure === 'device-revoked' || stored.connectionOverride === 'revoked'
      ? 'revoked'
      : stored.connectionOverride === 'mismatch'
        ? 'mismatch'
        : runtimeState === 'error' || stored.connectionOverride === 'error'
          ? 'error'
          : 'paired';
  const effectiveState = connectionState === 'paired' ? runtimeState : 'error';
  return {
    ...DEFAULT_PORTFOLIO_STATUS,
    connectionState,
    steamId: registration?.steamId ?? null,
    paused: !settings.portfolioSyncEnabled,
    sources: {
      inventory: sourceStatus('inventory', settings.portfolioSources.inventory, effectiveState, stored),
      tradeOffers: sourceStatus('tradeOffers', false, effectiveState, stored),
      tradeHistory: sourceStatus('tradeHistory', settings.portfolioSources.tradeHistory, effectiveState, stored),
      marketHistory: sourceStatus('marketHistory', false, effectiveState, stored),
    },
    lastAttemptedAt: stored.lastAttemptedAt,
    lastSuccessfulAt: stored.lastSuccessfulAt,
    queuedRecords: pending,
    retryAt: registration && settings.portfolioSyncEnabled &&
        hasEnabledPortfolioSource(settings) && !autoSync.suspended
      ? autoSync.nextAttemptAt
      : null,
    ...(errorCode ? { errorCode } : {}),
  };
}

router.on('FETCH_TRADE_HISTORY', async (msg) => {
  const provider = await getSteamReadProvider();
  const startAfterTime = msg.data.startAfterTime;
  const startAfterTradeId = msg.data.startAfterTradeId;
  const hasTimeCursor = startAfterTime !== undefined && startAfterTime !== 0;
  const hasTradeCursor = startAfterTradeId !== undefined && startAfterTradeId !== '0';
  if (hasTimeCursor !== hasTradeCursor) throw new Error('INVALID_TRADE_HISTORY_CURSOR');
  const result = await provider.readRecentTrades(msg.data.maxTrades, {
    includeTotal: true,
    ...(hasTimeCursor && hasTradeCursor ? {
      cursor: {
        startAfterTime: startAfterTime as number,
        startAfterTradeId: startAfterTradeId as string,
      },
    } : {}),
  });
  const trades = result.trades;

  // The provider deliberately returns identities only — that DTO is also what
  // the gateway uploads, and it must stay free of derived money fields. Pricing
  // therefore happens here, for the local view alone. Values are today's market
  // prices at the user's chosen source; they are not a historical cost basis.
  // A Doppler is priced by the phase its icon shows — see history-pricing.ts.
  await priceEngine.init();
  const settings = priceEngine.getSettings();
  const priceOf = (marketHashName: string, dopplerPhase?: string) =>
    priceEngine.getPrice(marketHashName, dopplerPhase);
  const enriched = trades.map((trade) => ({
    ...priceHistoryTrade(trade, result, priceOf),
    priceSource: settings.priceSource,
  }));

  const last = trades.length > 0 ? trades[trades.length - 1] : undefined;
  return {
    trades: enriched,
    totalTrades: result.totalTrades ?? enriched.length,
    hasMore: result.hasMore === true,
    ...(last ? { lastTradeId: last.tradeId, lastTradeTime: last.occurredAt } : {}),
  };
});

router.on('OPEN_TRADE_HISTORY', async () => {
  chrome.tabs.create({ url: chrome.runtime.getURL('pages/trade-history.html') });
  return { ok: true };
});

router.on('GET_TRADE_HISTORY_SYNC_STATE', async () => {
  const data = await chrome.storage.local.get([
    'csboard_trade_history_cursor',
    'csboard_trade_history_last_sync',
  ]);
  return {
    cursor: data['csboard_trade_history_cursor'] || null,
    lastSync: data['csboard_trade_history_last_sync'] || null,
  };
});

router.on('GET_PRICE_ENGINE_STATUS', async () => {
  await priceEngine.init();
  const settings = priceEngine.getSettings();
  return {
    loaded: priceEngine.isLoaded,
    count: priceEngine.itemCount,
    lastFetched: await priceEngine.getLastFetched(),
    currency: settings.currency,
    priceSource: settings.priceSource,
  };
});

const SETTINGS_SYNC_STATUS_KEY = 'csboard_settings_sync_status_v2';

function toPopupSettings(settings: Awaited<ReturnType<typeof getSettings>>): PopupSettingsV2 {
  return {
    schemaVersion: POPUP_SETTINGS_SCHEMA_VERSION,
    currency: isSupportedCurrency(settings.currency)
      ? settings.currency
      : DEFAULT_POPUP_SETTINGS.currency,
    priceSource: isSupportedPriceSource(settings.priceSource)
      ? settings.priceSource
      : DEFAULT_POPUP_SETTINGS.priceSource,
    // `!== false` rather than a plain read: a profile stored before this switch
    // existed has no key, and an absent master switch must mean ON.
    enhancementsEnabled: settings.enhancementsEnabled !== false,
    salesNotifications: settings.salesNotifications !== false,
    // An absent key is a profile from before 1.1.49: on, the default.
    chatSteamOffers: settings.chatSteamOffers !== false,
    // `=== true`: an absent key is a profile from before the switch, and it is off.
    autoAcceptGifts: settings.autoAcceptGifts === true,
    followCsboardSettings: settings.followCsboardSettings,
    // Same reasoning as the master above: a profile stored before the per-site
    // split has no key, and Steam has drawn by default since 1.0.
    showOnSteam: settings.showOnSteam !== false,
    showCsboardPricesOnCsfloat: settings.showCsboardPricesOnCsfloat,
    showBetterBuffOnBuff: settings.showBetterBuffOnBuff,
    portfolioSyncEnabled: settings.portfolioSyncEnabled,
    portfolioSources: {
      ...settings.portfolioSources,
      tradeOffers: false,
      marketHistory: false,
    },
  };
}

async function getPreferenceSyncStatus(): Promise<PricePreferenceSyncStatus> {
  const result = await chrome.storage.local.get(SETTINGS_SYNC_STATUS_KEY);
  const candidate = result[SETTINGS_SYNC_STATUS_KEY] as Partial<PricePreferenceSyncStatus> | undefined;
  const allowed = new Set(['idle', 'syncing', 'success', 'warning', 'error', 'signed_out']);
  return {
    state: candidate?.state && allowed.has(candidate.state) ? candidate.state : 'idle',
    lastSyncedAt: typeof candidate?.lastSyncedAt === 'number' && candidate.lastSyncedAt > 0
      ? candidate.lastSyncedAt
      : null,
    ...(typeof candidate?.warningCode === 'string' && candidate.warningCode.length <= 96
      ? { warningCode: candidate.warningCode }
      : {}),
  };
}

async function setPreferenceSyncStatus(status: PricePreferenceSyncStatus): Promise<void> {
  await chrome.storage.local.set({ [SETTINGS_SYNC_STATUS_KEY]: status });
}

function validateSettingsPatch(
  value: unknown,
  currentSettings: Awaited<ReturnType<typeof getSettings>>,
): Partial<Awaited<ReturnType<typeof getSettings>>> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('INVALID_SETTINGS_PATCH');
  }
  const record = value as Record<string, unknown>;
  const allowed = new Set([
    'currency',
    'priceSource',
    'enhancementsEnabled',
    'salesNotifications',
    'chatSteamOffers',
    'autoAcceptGifts',
    'followCsboardSettings',
    'showOnSteam',
    'showCsboardPricesOnCsfloat',
    'showBetterBuffOnBuff',
    'portfolioSyncEnabled',
    'portfolioSources',
  ]);
  if (Object.keys(record).some((key) => !allowed.has(key))) {
    throw new Error('INVALID_SETTINGS_PATCH');
  }

  const patch: Partial<Awaited<ReturnType<typeof getSettings>>> = {};
  if (record['currency'] !== undefined) {
    if (!isSupportedCurrency(record['currency'])) throw new Error('INVALID_CURRENCY');
    patch.currency = record['currency'];
  }
  if (record['priceSource'] !== undefined) {
    if (!isSupportedPriceSource(record['priceSource'])) throw new Error('INVALID_PRICE_SOURCE');
    patch.priceSource = record['priceSource'];
  }
  for (const key of [
    'enhancementsEnabled',
    'salesNotifications',
    'chatSteamOffers',
    'autoAcceptGifts',
    'followCsboardSettings',
    'showOnSteam',
    'showCsboardPricesOnCsfloat',
    'showBetterBuffOnBuff',
    'portfolioSyncEnabled',
  ] as const) {
    if (record[key] !== undefined) {
      if (typeof record[key] !== 'boolean') throw new Error('INVALID_SETTINGS_PATCH');
      patch[key] = record[key];
    }
  }
  if (record['portfolioSources'] !== undefined) {
    const sources = record['portfolioSources'];
    if (!sources || typeof sources !== 'object' || Array.isArray(sources)) {
      throw new Error('INVALID_PORTFOLIO_SOURCES');
    }
    const sourceRecord = sources as Record<string, unknown>;
    const sourceKeys = ['inventory', 'tradeOffers', 'tradeHistory', 'marketHistory'] as const;
    if (Object.keys(sourceRecord).some((key) => !sourceKeys.includes(key as typeof sourceKeys[number]))) {
      throw new Error('INVALID_PORTFOLIO_SOURCES');
    }
    const next = { ...currentSettings.portfolioSources };
    for (const key of sourceKeys) {
      if (sourceRecord[key] !== undefined) {
        if (typeof sourceRecord[key] !== 'boolean') throw new Error('INVALID_PORTFOLIO_SOURCES');
        if ((key === 'tradeOffers' || key === 'marketHistory') && sourceRecord[key]) {
          throw new Error(key === 'tradeOffers'
            ? 'TRADE_OFFERS_MANAGED_AUTOMATICALLY'
            : 'MARKET_HISTORY_NOT_AVAILABLE');
        }
        next[key] = sourceRecord[key];
      }
    }
    patch.portfolioSources = next;
  }
  return patch;
}

router.on('GET_EXTENSION_SETTINGS', async (msg, sender) => {
  requirePopupSender(sender);
  if (msg.version !== 2) throw new Error('UNSUPPORTED_SETTINGS_VERSION');
  return {
    settings: toPopupSettings(await getSettings()),
    sync: await getPreferenceSyncStatus(),
  };
});

router.on('UPDATE_EXTENSION_SETTINGS', async (msg, sender) => {
  requirePopupSender(sender);
  if (msg.version !== 2) throw new Error('UNSUPPORTED_SETTINGS_VERSION');
  const currentSettings = await getSettings();
  const patch = validateSettingsPatch(msg.data.patch, currentSettings);
  if (portfolioUnpairing && patch.portfolioSyncEnabled === true) {
    throw new Error('UNPAIR_IN_PROGRESS');
  }
  const settings = await updateSettings(patch);
  if (patch.autoAcceptGifts !== undefined && patch.autoAcceptGifts !== currentSettings.autoAcceptGifts) {
    // The switch is the account's, shared with the app: a flip here goes up.
    await shareLocalGiftFlip(patch.autoAcceptGifts);
  }
  if (patch.portfolioSyncEnabled === true) {
    // A fresh explicit opt-in is the only way to lift the local fail-closed
    // block left by a remote unpair failure.
    allowPortfolioUploadsAfterExplicitConsent();
  }
  if (!settings.portfolioSyncEnabled || !hasEnabledPortfolioSource(settings)) {
    await clearPortfolioAutoSyncState().catch((error) => {
      logger.warn('Could not clear automatic portfolio sync state', { error: String(error) });
    });
  }
  await priceEngine.init();
  await priceEngine.updateSettings({
    currency: settings.currency,
    priceSource: isSupportedPriceSource(settings.priceSource)
      ? settings.priceSource
      : DEFAULT_POPUP_SETTINGS.priceSource,
  });
  const sync = msg.data.syncFromCsboardNow && settings.followCsboardSettings
    ? await syncSettingsFromSite(true)
    : await getPreferenceSyncStatus();
  return { success: true as const, settings: toPopupSettings(await getSettings()), sync };
});

router.on('GET_PORTFOLIO_SYNC_STATUS', async (msg, sender) => {
  requirePopupSender(sender);
  if (msg.version !== 1) throw new Error('UNSUPPORTED_PORTFOLIO_VERSION');
  return { status: await buildPortfolioPopupStatus() };
});

router.on('PAIR_DEVICE', (msg, sender) => {
  requirePopupSender(sender);
  if (msg.version !== 1) return Promise.reject(new Error('UNSUPPORTED_PORTFOLIO_VERSION'));
  return pairPortfolioDevice(msg.data.code);
});

function pairPortfolioDevice(code: string) {
  if (portfolioUnpairing) return Promise.reject(new Error('UNPAIR_IN_PROGRESS'));
  if (portfolioPairingInFlight) return Promise.reject(new Error('PAIR_IN_PROGRESS'));
  const epoch = portfolioSyncEpoch;
  const pending = performPortfolioPairing(code, epoch);
  const tracked = pending.finally(() => {
    if (portfolioPairingInFlight === tracked) portfolioPairingInFlight = null;
  });
  portfolioPairingInFlight = tracked;
  return tracked;
}

async function performPortfolioPairing(code: string, epoch: number) {
  assertPortfolioPairingEpoch(epoch);
  const controller = await getGatewayController();
  assertPortfolioPairingEpoch(epoch);
  // A repeated CSFolder page message must never disable an already-paired
  // installation. Check before preparePortfolioPairing() clears local consent.
  if ((await controller.status()).paired) throw new Error('ALREADY_PAIRED');
  assertPortfolioPairingEpoch(epoch);
  // Pairing authorizes a device, not portfolio uploads. Persist a clean,
  // disabled baseline before creating a registration so stale settings from a
  // failed unpair can never become consent after an MV3 worker restart.
  await preparePortfolioPairing();
  assertPortfolioPairingEpoch(epoch);
  await controller.pair(code);
  assertPortfolioPairingEpoch(epoch);
  const pairedEpoch = portfolioSyncEpoch;
  assertPortfolioPairingEpoch(pairedEpoch);
  await writeStoredPortfolioUiStatus({
    ...EMPTY_PORTFOLIO_UI_STATUS,
    sourceRecords: {},
    sourceErrors: {},
    sourceWarnings: {},
  });
  assertPortfolioPairingEpoch(pairedEpoch);
  return { status: await buildPortfolioPopupStatus() };
}

async function preparePortfolioPairing(): Promise<void> {
  await updateSettings({
    portfolioSyncEnabled: false,
    portfolioSources: { ...DEFAULT_POPUP_SETTINGS.portfolioSources },
  });
  await clearPortfolioAutoSyncState();
  // An earlier unpair may have destroyed the old private key while its outbox
  // write failed. Never register a new key that could revive those envelopes.
  await clearGatewayOutbox();
}

let portfolioSyncEpoch = 0;
let portfolioUnpairing = false;
// Stays true after a failed remote revoke. The user explicitly asked uploads
// to stop, so only a later explicit opt-in may lift this local fail-closed gate.
let portfolioUploadsBlocked = false;
let portfolioSyncInFlight: Promise<void> | null = null;
let portfolioAutomaticSyncInFlight: Promise<void> | null = null;
let portfolioPairingInFlight: Promise<unknown> | null = null;

function beginPortfolioUnpairFence(): number {
  portfolioSyncEpoch += 1;
  portfolioUnpairing = true;
  portfolioUploadsBlocked = true;
  return portfolioSyncEpoch;
}

function finishPortfolioUnpairAttempt(): void {
  portfolioUnpairing = false;
}

function allowPortfolioUploadsAfterExplicitConsent(): void {
  if (!portfolioUploadsBlocked) return;
  portfolioUploadsBlocked = false;
  portfolioSyncEpoch += 1;
}

function assertPortfolioSyncEpoch(epoch: number): void {
  if (portfolioUnpairing || portfolioUploadsBlocked || epoch !== portfolioSyncEpoch) {
    throw new PortfolioSyncCancelledError();
  }
}

function assertPortfolioPairingEpoch(epoch: number): void {
  if (portfolioUnpairing || epoch !== portfolioSyncEpoch) {
    throw new PortfolioSyncCancelledError();
  }
}

router.on('UNPAIR_DEVICE', async (msg, sender) => {
  requirePopupSender(sender);
  if (msg.version !== 1) throw new Error('UNSUPPORTED_PORTFOLIO_VERSION');
  beginPortfolioUnpairFence();
  const syncToFence = portfolioSyncInFlight;
  const automaticSyncToFence = portfolioAutomaticSyncInFlight;
  const pairingUiToFence = portfolioPairingInFlight;
  const controllerPromise = getGatewayController();
  let localDisableError: unknown;
  let controllerUnpairError: unknown;
  let localCleanupError: unknown;
  const disableLocalUploads = updateSettings({
    portfolioSyncEnabled: false,
    portfolioSources: { ...DEFAULT_POPUP_SETTINGS.portfolioSources },
  }).catch((error: unknown) => {
    localDisableError = error;
  });
  try {
    try {
      const controller = await controllerPromise;
      // Calling unpair raises the controller fence synchronously. The service
      // fence above already blocks every UI/manual/automatic entry point while
      // controller construction is still pending.
      await controller.unpair();
    } catch (error) {
      controllerUnpairError = error;
    }
  } finally {
    await disableLocalUploads;
    // Wait even when controller construction or remote revoke fails. A stale
    // pair or scheduler wrapper must settle before the final destructive pass,
    // otherwise it could recreate registration/UI state afterward.
    await Promise.allSettled([
      syncToFence,
      automaticSyncToFence,
      pairingUiToFence,
    ].filter((pending): pending is Promise<unknown> => pending !== null));
    clearSteamReadProvider();
    const cleanupOutcomes = await Promise.allSettled([
      clearLocalPortfolioPairingArtifacts(),
      chrome.storage.local.remove([
        PORTFOLIO_UI_STATUS_KEY,
        PORTFOLIO_AUTO_SYNC_STATE_KEY,
      ]),
    ]);
    if (cleanupOutcomes.some((outcome) => outcome.status === 'rejected')) {
      localCleanupError = new Error('LOCAL_UNPAIR_CLEANUP_FAILED');
    }
    finishPortfolioUnpairAttempt();
  }
  if (localCleanupError) throw localCleanupError;
  if (localDisableError) throw localDisableError;
  if (controllerUnpairError) throw controllerUnpairError;
  return { status: await buildPortfolioPopupStatus() };
});

async function clearLocalPortfolioPairingArtifacts(): Promise<void> {
  const outcomes = await Promise.allSettled([
    clearGatewayOutbox(),
    getGatewayDeviceKeys().deleteIdentity(),
  ]);
  if (outcomes.some((outcome) => outcome.status === 'rejected')) {
    throw new Error('LOCAL_PAIRING_ARTIFACT_CLEANUP_FAILED');
  }
}

type PortfolioSyncResult = Awaited<ReturnType<GatewayController['syncNow']>>;

function portfolioSyncSuccessStatus(
  previous: StoredPortfolioUiStatus,
  settings: ExtensionSettings,
  result: PortfolioSyncResult,
  attemptedAt: number,
  successfulAt: number,
): StoredPortfolioUiStatus {
  const failedSources = new Set(result.failedSources);
  const sourceRecords: Partial<Record<PortfolioSource, number>> = {
    ...previous.sourceRecords,
  };
  // Accepted offers are collected only as hidden Trade History enrichment.
  // Remove stale values rather than exposing a third source counter. Steam
  // Market history remains unavailable in 1.1.
  delete sourceRecords.tradeOffers;
  delete sourceRecords.marketHistory;
  if (settings.portfolioSources.inventory && !failedSources.has('inventory')) {
    sourceRecords.inventory = result.inventoryItems;
  }
  if (settings.portfolioSources.tradeHistory && !failedSources.has('tradeHistory')) {
    sourceRecords.tradeHistory = result.trades;
  }
  const sourceWarnings: Partial<Record<PortfolioSource, string>> = {};
  if (settings.portfolioSources.tradeHistory && !failedSources.has('tradeHistory')) {
    if (result.warningCodes.includes('TRADE_HISTORY_TRUNCATED')) {
      sourceWarnings.tradeHistory = 'TRADE_HISTORY_TRUNCATED';
    } else if (result.warningCodes.includes('OVERSIZED_RECORDS_DROPPED')) {
      // Accepted offers are hidden enrichment of Trade History, so an
      // oversized trade or accepted offer belongs on the visible history row.
      sourceWarnings.tradeHistory = 'OVERSIZED_RECORDS_DROPPED';
    }
  }
  return {
    lastAttemptedAt: attemptedAt,
    lastSuccessfulAt: successfulAt,
    sourceRecords,
    sourceErrors: Object.fromEntries(
      result.failedSources
        .filter((source) => source !== 'tradeOffers')
        .map((source) => [
          source,
          result.sourceFailureCodes[source] ?? 'STEAM_READ_FAILED',
        ]),
    ),
    sourceWarnings,
  };
}

/**
 * One sync path for both the button and the scheduler, so an automatic run can
 * never drift from the manual one in what it records or how it fails.
 */
async function runPortfolioSync(epoch = portfolioSyncEpoch): Promise<void> {
  if (portfolioUnpairing || portfolioUploadsBlocked || epoch !== portfolioSyncEpoch) {
    throw new PortfolioSyncCancelledError();
  }
  if (portfolioSyncInFlight) return portfolioSyncInFlight;
  const pending = performPortfolioSync(epoch);
  const tracked = pending.finally(() => {
    if (portfolioSyncInFlight === tracked) portfolioSyncInFlight = null;
  });
  portfolioSyncInFlight = tracked;
  return tracked;
}

async function performPortfolioSync(epoch: number): Promise<void> {
  const settings = await getSettings();
  assertPortfolioSyncEpoch(epoch);
  const previous = await readStoredPortfolioUiStatus();
  assertPortfolioSyncEpoch(epoch);
  const attemptedAt = Date.now();
  // Record the attempt and clear the previous verdict BEFORE any guard can
  // throw. Bailing out earlier used to leave the last failure's text on screen
  // with "last attempt: never" beside it, so the popup described a run that had
  // already been superseded — and the user chased the wrong cause.
  const { errorCode: _cleared, ...carried } = previous;
  assertPortfolioSyncEpoch(epoch);
  await writeStoredPortfolioUiStatus({
    ...carried,
    lastAttemptedAt: attemptedAt,
    sourceRecords: previous.sourceRecords,
    sourceErrors: previous.sourceErrors,
    sourceWarnings: previous.sourceWarnings,
  });
  assertPortfolioSyncEpoch(epoch);

  if (!settings.portfolioSyncEnabled || !hasEnabledPortfolioSource(settings)) {
    assertPortfolioSyncEpoch(epoch);
    await writeStoredPortfolioUiStatus({
      ...carried,
      lastAttemptedAt: attemptedAt,
      sourceRecords: previous.sourceRecords,
      sourceErrors: previous.sourceErrors,
      sourceWarnings: previous.sourceWarnings,
      errorCode: 'SYNC_NOT_ENABLED',
    });
    assertPortfolioSyncEpoch(epoch);
    throw new Error('PORTFOLIO_SYNC_NOT_ENABLED');
  }
  try {
    const controller = await getGatewayController();
    assertPortfolioSyncEpoch(epoch);
    const result = await controller.syncNow();
    assertPortfolioSyncEpoch(epoch);
    await writeStoredPortfolioUiStatus(portfolioSyncSuccessStatus(
      previous,
      settings,
      result,
      attemptedAt,
      Date.now(),
    ));
    assertPortfolioSyncEpoch(epoch);
  } catch (error) {
    if (error instanceof PortfolioSyncCancelledError || epoch !== portfolioSyncEpoch) {
      throw new PortfolioSyncCancelledError();
    }
    const safeCode = safePortfolioErrorCode(error);
    let connectionOverride: StoredPortfolioUiStatus['connectionOverride'];
    if (safeCode === 'STEAM_ACCOUNT_MISMATCH') connectionOverride = 'mismatch';
    try {
      const status = await (await getGatewayController()).status();
      assertPortfolioSyncEpoch(epoch);
      if (status.lastFailureCode === 'device-revoked') connectionOverride = 'revoked';
    } catch {
      if (!connectionOverride) connectionOverride = 'error';
    }
    assertPortfolioSyncEpoch(epoch);
    await writeStoredPortfolioUiStatus({
      ...previous,
      lastAttemptedAt: attemptedAt,
      sourceRecords: previous.sourceRecords,
      sourceErrors: previous.sourceErrors,
      sourceWarnings: previous.sourceWarnings,
      errorCode: safeCode,
      ...(connectionOverride ? { connectionOverride } : {}),
    });
    assertPortfolioSyncEpoch(epoch);
    throw error;
  }
}

router.on('RUN_MANUAL_SYNC', async (msg, sender) => {
  requirePopupSender(sender);
  if (msg.version !== 1) throw new Error('UNSUPPORTED_PORTFOLIO_VERSION');
  await runPortfolioSync();
  await clearPortfolioAutoSyncState().catch((error) => {
    logger.warn('Could not clear automatic portfolio sync state', { error: String(error) });
  });
  return { status: await buildPortfolioPopupStatus() };
});

// --- Fetch inventory with asset_properties (float, stickers, certificate) ---
router.on('FETCH_INVENTORY_WITH_PROPERTIES', async (msg) => {
  const contextId = msg.data.contextId ?? '2';
  if (contextId !== '2' && contextId !== '16') throw new Error('INVALID_CONTEXT');
  const provider = await getSteamReadProvider(msg.data.steamId, {
    token: msg.data.pageAccessToken,
    steamId: msg.data.pageSteamId,
  });
  const result = await provider.readInventoryContext(contextId);
  const items = result.items.map((item) => ({
    assetid: item.assetId,
    classid: item.classId,
    instanceid: item.instanceId,
    appid: item.appId,
    contextid: item.contextId,
    amount: item.amount,
    name: item.name ?? item.marketHashName,
    market_hash_name: item.marketHashName,
    icon_url: item.iconUrl ?? '',
    tradable: item.tradable ? 1 : 0,
    marketable: item.marketable ? 1 : 0,
    tags: [],
    descriptions: [],
    owner_descriptions: [],
    actions: [],
    floatValue: item.floatValue ?? null,
    paintSeed: item.paintSeed ?? null,
    defIndex: item.defIndex ?? null,
    paintIndex: item.paintIndex ?? null,
  }));
  return { items, totalCount: items.length };
});

router.on('UPDATE_PRICE_SETTINGS', async (msg) => {
  await priceEngine.init();
  const patch: Partial<PriceEngineSettings> = {};
  if (msg.data.currency !== undefined) {
    if (!isSupportedCurrency(msg.data.currency)) throw new Error('INVALID_CURRENCY');
    patch.currency = msg.data.currency;
  }
  if (msg.data.priceSource !== undefined) {
    if (!isSupportedPriceSource(msg.data.priceSource)) throw new Error('INVALID_PRICE_SOURCE');
    patch.priceSource = msg.data.priceSource;
  }
  await priceEngine.updateSettings(patch);
  return { success: true };
});

router.on('GET_STEAM_READ_SESSION_STATUS', async () => {
  return { ready: steamReadProvider !== null };
});

// The popup's "is the Steam warning still true?" — see recheckSteamSession.
router.on('CHECK_STEAM_SESSION', async (msg, sender) => {
  requirePopupSender(sender);
  if (msg.version !== 1) throw new Error('UNSUPPORTED_STEAM_SESSION_VERSION');
  const current = await readSteamSessionState();
  // Only a warning is worth a network round trip; `ok` and `unknown` are
  // answered from storage and left to the pass.
  if (current.state !== 'missing') return current;
  return recheckSteamSession();
});

/*
  The popup's "Allow" just granted *.steampowered.com (STEAM_LOGIN_REFRESH_ORIGINS):
  a login the worker could not renew a minute ago is renewable now, so a
  standing warning is re-checked at once instead of at the next pass.
*/
chrome.permissions.onAdded.addListener((permissions) => {
  const steamHosts = permissions.origins?.some((origin) => origin.includes('steampowered.com')) === true;
  // 1.1.48: or the `cookies` permission, where the manifest makes it optional.
  if (!steamHosts && permissions.permissions?.includes('cookies') !== true) return;
  // «No token» was true a moment ago for want of this very access: the provider
  // must not go on answering it from memory for the next pass.
  steamReadProvider?.forgetSession();
  void readSteamSessionState()
    .then((current) => (current.state === 'missing' ? recheckSteamSession() : current))
    .catch((error) => {
      logger.warn('Steam login re-check after the grant failed', { error: String(error) });
    });
});

router.on('OFFER_STEAM_PAGE_CREDENTIAL', async (msg, sender) => {
  if (msg.version !== 1 ||
      !isTrustedSteamPageSender(sender, chrome.runtime.id)) {
    throw new Error('INVALID_STEAM_PAGE_SENDER');
  }
  const credential = normalizeSteamPageCredential(msg.data);
  if (!credential) throw new Error('INVALID_STEAM_PAGE_CREDENTIAL');

  /*
    A signed-in Steam page just loaded — usually the one Steam lands on after
    the login the popup sent the seller to. If the stored state still says the
    login is missing, look again now instead of at the next pass. Before the
    portfolio gate below on purpose: this is about selling, and most sellers
    never pair a portfolio. Fire-and-forget, so the page's answer does not wait
    on a Steam round trip.
  */
  void readSteamSessionState().then((current) => {
    /*
      No waiting period. There was one, thirty seconds since the last check,
      and it threw away exactly the load that mattered: a seller who sees the
      warning opens Steam within seconds of the pass that raised it, so his
      signed-in page was ignored and the warning stood until the next pass
      (it fits what the owner saw on 2026-11-23: Steam open and signed in, the
      popup still asking him to log in). A page that hands over a live login
      is itself the news; re-asks are already folded into one by
      `recheckSteamSession`.
    */
    if (current.state === 'missing') return recheckSteamSession();
    return undefined;
  }).catch((error) => {
    logger.warn('Steam login recheck failed', { error: String(error) });
  });

  const [registration, settings] = await Promise.all([
    getGatewayDeviceKeys().getRegistration().catch((): null => null),
    getSettings(),
  ]);
  // Do not retain a broad page credential when portfolio sync is not both
  // paired and explicitly enabled. The content script receives no account or
  // portfolio state in response.
  if (!registration || !settings.portfolioSyncEnabled ||
      !hasEnabledPortfolioSource(settings)) {
    return { accepted: true as const, syncTriggered: false };
  }

  await getSteamReadProvider(registration.steamId, {
    token: credential.pageAccessToken,
    steamId: credential.pageSteamId,
  });
  const syncTriggered = await runCredentialAssistedPortfolioSync(
    registration.pairedAt,
    registration.steamId,
    credential,
  );
  return { accepted: true as const, syncTriggered };
});

router.on('GET_TRADE_HOLD_ITEMS', async (msg) => {
  // For now, directly fetch from Steam without requiring stored token
  // The Steam community inventory endpoint uses browser cookies
  const result = await getTradeHoldItems(msg.data.steamId);

  if (result.ok) {
    return result.value;
  }

  // Return empty result on error (caller can decide to retry)
  logger.error('Failed to fetch trade hold items', {
    steamId: msg.data.steamId,
    error: result.error.message,
  });

  return {
    items: [],
    totalOnHold: 0,
    fetchedAt: Date.now(),
  };
});

router.on('CLEAR_STEAM_READ_SESSION', async () => {
  clearSteamReadProvider();
  logger.info('Private Steam read session cleared');
  return { success: true as const };
});

// --- Steam Trade Offers (IEconService — cs2trader approach) ---

router.on('FETCH_STEAM_TRADE_OFFERS', async (msg) => {
  const provider = await getSteamReadProvider(msg.data?.pageSteamId, {
    token: msg.data?.pageAccessToken,
    steamId: msg.data?.pageSteamId,
  });
  const includeSent = msg.data?.sent !== 0;
  const includeReceived = msg.data?.received !== 0;
  // The page-facing read, NOT `readTradeOffers`: that one returns the portfolio
  // DTO, which carries ids and a market name only. Routing the offers page
  // through it dropped `descriptions`, `tags` and `icon_url`, which is what
  // silently killed sticker totals, rarity colours and Doppler phases here.
  const { offers } = await provider.readTradeOffersForDisplay({
    sent: includeSent,
    received: includeReceived,
  });
  const selected = offers.filter((offer) =>
    (offer.direction === 'sent' ? includeSent : includeReceived));

  const rawOffers = selected.map((offer) => ({
    tradeofferid: offer.tradeofferid,
    accountid_other: offer.accountid_other,
    trade_offer_state: offer.trade_offer_state,
    time_created: offer.time_created,
    ...(offer.expiration_time !== undefined
      ? { expiration_time: offer.expiration_time }
      : {}),
    ...(offer.escrow_end_date !== undefined
      ? { escrow_end_date: offer.escrow_end_date }
      : {}),
    items_to_give: offer.items_to_give,
    items_to_receive: offer.items_to_receive,
  }));

  const items: Array<Record<string, unknown>> = [];
  for (const offer of selected) {
    const collect = (
      sideItems: readonly SteamOfferDisplayItem[],
      side: 'your' | 'their',
    ) => {
      for (const item of sideItems) {
        items.push({
          ...item,
          // `position` already comes from the provider as the item's index
          // inside its side of the offer — the key the page matches DOM tiles
          // on. Recomputing it here would break once a row is skipped.
          name: item.name ?? item.market_hash_name,
          side,
          inOffer: offer.tradeofferid,
          accountid_other: offer.accountid_other,
          offerOrigin: offer.direction,
        });
      }
    };
    collect(offer.items_to_give, 'your');
    collect(offer.items_to_receive, 'their');
  }
  return {
    offers: {
      trade_offers_received: rawOffers.filter((_, index) => selected[index]?.direction === 'received'),
      trade_offers_sent: rawOffers.filter((_, index) => selected[index]?.direction === 'sent'),
    },
    items,
  };
});

// Start listening
router.listen();

/**
 * How long a page-triggered refresh is watched before the answer must be
 * "started".
 *
 * The site allows an external command 8 s and then asks its OWN backend
 * whether a snapshot arrived, so blocking here until Steam has been read would
 * turn a working refresh into a timeout. Watching the first few seconds is
 * still worth it: the refusals a seller can act on — STEAM_SESSION_REQUIRED
 * above all — are decided at the very start of a run, and returning one
 * synchronously is the difference between a sentence naming the cause and a
 * 45-second spinner ending in "sync failed".
 */
const EXTERNAL_SYNC_OBSERVE_MS = 4_000;

/** Collapse a sync failure to the closed vocabulary the page may hear. */
function externalSyncRefusalFor(error: unknown): ExternalSyncRefusalCode {
  const code = safePortfolioErrorCode(error);
  if (code === 'STEAM_SESSION_REQUIRED') return 'STEAM_SESSION_REQUIRED';
  if (code === 'SYNC_NOT_ENABLED') return 'SYNC_NOT_ENABLED';
  // A revoked device is unpaired as far as the seller is concerned: the fix is
  // to pair again, which is exactly what NOT_PAIRED tells the site to say.
  if (code === 'DEVICE_REVOKED') return 'NOT_PAIRED';
  return 'SYNC_TRIGGER_FAILED';
}

// ── The direct csboard road ─────────────────────────────────────────────────

/** The one run in flight, so a second press joins it instead of starting a
 *  second Steam read. Separate from `portfolioSyncInFlight`, which fences the
 *  CSFolder gateway and must keep meaning only that. */
let directSyncInFlight: Promise<CsboardDirectSyncOutcome> | null = null;
/** What the last direct run did, for the site's status poll. */
let directSyncState: 'idle' | 'syncing' | 'error' = 'idle';
/** True once a direct run has been accepted, i.e. this browser is a client
 *  csboard has actually heard from. */
let directSyncEstablished = false;

/**
 * POST the snapshot to csboard.
 *
 * Deliberately NOT routed through `apiFetch`: that layer retries 5xx, and a
 * re-uploaded inventory is a second snapshot for the same run; it also
 * collapses every non-2xx into one message, discarding the `code` that tells
 * an account mismatch apart from a generic refusal. A seller who presses again
 * is a better retry than an automatic one.
 */
async function uploadCsboardDirectSnapshot(
  body: CsboardDirectSyncRequestBody,
): Promise<CsboardDirectSyncUploadVerdict> {
  const base = await getApiBase();
  const response = await fetch(`${base}${CSBOARD_DIRECT_SYNC_PATH}`, {
    method: 'POST',
    credentials: 'include',
    cache: 'no-store',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const parsed = await response.json().catch(() => null);
  return interpretCsboardDirectSyncResponse(response.status, parsed);
}

/**
 * Start (or join) one direct run and report a bounded verdict.
 *
 * The observation window is the same one the gateway road uses and for the
 * same reason: every refusal a seller can act on is decided in the first
 * moments — before csboard answers, before Steam is read — so returning one
 * synchronously is the difference between a sentence naming the cause and a
 * 45-second spinner ending in "sync failed".
 */
async function requestCsboardDirectSync(): Promise<ExternalManualSyncResult> {
  if (directSyncInFlight) return { refused: 'ACTION_IN_PROGRESS' };
  directSyncState = 'syncing';
  const run = runCsboardDirectSync({
    readCsboardAccount: readAccountForSync,
    // The Steam id comes from csboard, never from the page and never from
    // whichever account the browser happens to be signed into: the provider
    // refuses outright when the two differ, so a snapshot can never be filed
    // under an account that did not produce it.
    openSteamReader: (steamId) => getSteamReadProvider(steamId),
    upload: uploadCsboardDirectSnapshot,
    newSyncRunId: () => crypto.randomUUID(),
  }).catch((): CsboardDirectSyncOutcome => (
    { ok: false, refused: 'SYNC_TRIGGER_FAILED' }
  ));
  const tracked = run.then((outcome) => {
    if (directSyncInFlight === tracked) directSyncInFlight = null;
    directSyncState = outcome.ok ? 'idle' : 'error';
    if (outcome.ok) directSyncEstablished = true;
    else logger.warn('Direct csboard sync refused', { refused: outcome.refused });
    return outcome;
  });
  directSyncInFlight = tracked;

  const observed = await Promise.race([
    tracked,
    new Promise<'pending'>((resolve) => {
      setTimeout(() => resolve('pending'), EXTERNAL_SYNC_OBSERVE_MS);
    }),
  ]);
  if (observed === 'pending' || observed.ok) return { started: true };
  return { refused: observed.refused };
}

/**
 * Is the CSFolder gateway a road this install can actually drive right now?
 *
 * All three conditions, or none: uploads switched on by the owner, at least
 * one source chosen, and a live pairing registration. Anything less is not a
 * failure to report — it is simply a seller who does not use CSFolder, and
 * the direct csboard path below is theirs.
 */
async function gatewaySyncAvailable(settings: ExtensionSettings): Promise<boolean> {
  if (portfolioUnpairing || portfolioUploadsBlocked) return false;
  if (!settings.portfolioSyncEnabled || !hasEnabledPortfolioSource(settings)) return false;
  try {
    return (await (await getGatewayController()).status()).paired;
  } catch {
    // An unconfigured or unreachable gateway is not a reason to refuse the
    // press: the direct path needs none of it.
    return false;
  }
}

/**
 * The CSBOARD site asking for one inventory refresh.
 *
 * TWO ROADS, AND WHICH ONE IS TAKEN.
 *
 * A CSFolder user — paired, uploads on — keeps the encrypted gateway exactly
 * as before, down to the fenced run and the epoch. Everyone else gets the
 * direct path: read this browser's Steam inventory, post it to csboard, done.
 * Until 1.1.7 that second group had no road at all and every press was refused
 * `NOT_PAIRED`, which is why nothing could be listed on the site.
 *
 * WHAT IS STILL CHECKED AND NEVER FIXED. The direct path does not enable
 * portfolio uploads, choose sources, pair, or write one byte of CSFolder
 * state. Pressing a button on a listing page is consent to send YOUR inventory
 * to CSBOARD, and that is the only thing it does. A seller who has never
 * touched CSFolder ends the run exactly as unenrolled as they began it.
 */
async function requestExternalManualSync(): Promise<ExternalManualSyncResult> {
  // One run at a time, whichever road it is on. Repeated presses collapse onto
  // the run already reading Steam instead of queueing more of them.
  if (portfolioSyncInFlight || directSyncInFlight) return { refused: 'ACTION_IN_PROGRESS' };
  let settings: ExtensionSettings;
  try {
    settings = await getSettings();
  } catch {
    return { refused: 'SYNC_TRIGGER_FAILED' };
  }
  if (!await gatewaySyncAvailable(settings)) return requestCsboardDirectSync();
  if (portfolioSyncInFlight) return { refused: 'ACTION_IN_PROGRESS' };
  const epoch = portfolioSyncEpoch;
  // Attach the verdict handler immediately: the run outlives this function
  // whenever it is slower than the observation window, and an unhandled
  // rejection in an MV3 worker is a crash report nobody reads.
  const observed = runPortfolioSync(epoch).then(
    () => null,
    (error: unknown): ExternalSyncRefusalCode => (
      error instanceof PortfolioSyncCancelledError
        ? 'SYNC_TRIGGER_FAILED'
        : externalSyncRefusalFor(error)
    ),
  );
  const outcome = await Promise.race([
    observed,
    new Promise<'pending'>((resolve) => {
      setTimeout(() => resolve('pending'), EXTERNAL_SYNC_OBSERVE_MS);
    }),
  ]);
  // `null` is a run that finished inside the window; 'pending' is one still
  // reading Steam. Both are "started" — the site verifies the snapshot itself.
  return outcome === 'pending' || outcome === null
    ? { started: true }
    : { refused: outcome };
}

/**
 * The two facts the site may know about a run it asked for.
 *
 * `paired` answers the only question the site can act on — "is this browser a
 * client that can produce a snapshot" — so a direct install that csboard has
 * accepted a snapshot from answers true, exactly as a CSFolder-paired one
 * does. It never says true merely because the add-on is installed.
 *
 * The gateway is asked FIRST and its live run wins, so a CSFolder user's
 * status keeps reading exactly as it did. A missing or unconfigured gateway is
 * no longer fatal here: it used to throw and the site rendered
 * SYNC_STATUS_UNAVAILABLE at every seller who had never paired.
 */
async function readExternalSyncStatus(): Promise<ExternalSyncStatusSnapshot> {
  let gateway: InternalGatewayStatus | null = null;
  try {
    gateway = await (await getGatewayController()).status();
  } catch {
    gateway = null;
  }
  if (gateway?.paired && directSyncState === 'idle') {
    return { paired: true, syncState: gateway.syncState };
  }
  return {
    paired: gateway?.paired === true || directSyncEstablished,
    syncState: directSyncState,
  };
}

// The complete externally-connectable surface:
//   csboard.com / csboard.trade — read-only status probe, plus (new in 1.1.6)
//     RUN_MANUAL_SYNC and GET_PORTFOLIO_SYNC_STATUS. Listing an item on the
//     site needs an inventory snapshot under five minutes old and only a
//     client holding the seller's Steam session can make one, so the site may
//     now CAUSE a refresh and watch for it to end. It still cannot pair,
//     unpair, choose sources, enable uploads, or read one byte of Steam data:
//     the snapshot goes to the encrypted gateway exactly as before, and the
//     site learns the outcome from its own backend.
//   csfolder.com — bounded fresh-pair and paired-reactivation actions.
// Two lists of origins, not one, so authorising a site to see whether the
// add-on exists never also authorises it to make this browser read Steam.
registerExternalStatusRouter({
  statusAllowedOrigins: ['https://csboard.com', 'https://csboard.trade'],
  pairingAllowedOrigins: ['https://csfolder.com'],
  // Both CSBOARD hosts: the two domains are one product split by geo (nginx
  // 302s an RU visitor to csboard.trade), so pinning only csboard.com would
  // leave every RU seller unable to list.
  syncAllowedOrigins: ['https://csboard.com', 'https://csboard.trade'],
  extensionVersion: chrome.runtime.getManifest().version,
  // One word about the Steam login, so the site can say "log into Steam in
  // this browser" from the extension's own finding. See external-router.ts.
  readSteamSession: async () => (await readSteamSessionState()).state,
  // Whether the seller has granted here what «Разрешить» asks for (steam-login-cookie.ts, steamAccessToAsk).
  readSteamAccess: () => chrome.permissions.contains(steamAccessToAsk(chrome.runtime.getManifest())),
  syncHandlers: {
    requestManualSync: requestExternalManualSync,
    readSyncStatus: readExternalSyncStatus,
    // Delivery for one paid order. Takes an order id from the page and looks up
    // everything else against csboard's own record of that order — see
    // p2p-trade-send.ts for why the page is not trusted with the item.
    sendTradeForOrder: (orderId: string) => sendP2PTradeForOrder(orderId),
    // "I confirmed it in Guard" — look at Steam now rather than at the next
    // alarm. Same pass the schedule runs; see EXTERNAL_TRACK_NOW_MESSAGE_TYPE.
    trackTradesNow: () => runP2PTrackingPass(),
    // The user opened a chat thread on csboard: report his offers with his chat
    // partners now rather than at the next pass (at most once a minute).
    syncChatSteamOffers: () => runChatSteamOffersSync(true),
    // The optional access, asked for from a click on csboard: the steampowered.com
    // hosts, or the `cookies` permission where the manifest makes that optional.
    // Called first thing, with nothing awaited before it: Chrome shows the
    // prompt only while the click that caused this message still counts.
    requestSteamAccess: () => chrome.permissions.request(steamAccessToAsk(chrome.runtime.getManifest())),
    // Обмен с доплатой. Takes a deal id from the page and reads the items, the
    // recipient and their token off csboard's record of that deal — see
    // topup-deal-send.ts for why the page is not trusted with any of it.
    sendTopUpDeal: (dealId: string) => sendTopUpDealTrade(dealId),
    // A trade task (super offer). Takes a task id from the page, answers at once,
    // and sends the offers csboard's record lists — see trade-task-run.ts.
    runTradeTask: async (taskId: string) => ({ alreadyRunning: startTradeTaskRun(taskId, { readSentOffers: readSentOffersForRun }).alreadyRunning }),
    // «Принять» on a swap's offer, pressed on csboard (1.1.44). Takes a swap id
    // and an offer id and reads what the offer must be off csboard's record —
    // see swap-offer-accept.ts. Only ever on this press.
    acceptSwapOffer: (swapId: string, offerId: string) =>
      acceptSwapOffer(swapId, offerId, liveSwapAcceptDeps(readOfferForSwapAccept, acceptInTab)),
  },
  handlers: {
    async isPaired() {
      if (portfolioUnpairing) return false;
      const controller = await getGatewayController();
      if (portfolioUnpairing) return false;
      return (await controller.status()).paired;
    },
    async pair(code) {
      await pairPortfolioDevice(code);
    },
    async enablePortfolioSync() {
      if (portfolioUnpairing) throw new Error('UNPAIR_IN_PROGRESS');
      // Clear scheduler residue before consent becomes true, so there is no
      // interval in which an old alarm can observe a partially activated state.
      await clearPortfolioAutoSyncState();
      await updateSettings({
        portfolioSyncEnabled: true,
        portfolioSources: {
          inventory: true,
          tradeOffers: false,
          tradeHistory: true,
          marketHistory: false,
        },
      });
      allowPortfolioUploadsAfterExplicitConsent();
    },
    async syncNow() {
      const epoch = portfolioSyncEpoch;
      // The external response means "triggered", not "all Steam reads have
      // completed". Keep the CSFolder click bounded while the existing fenced
      // sync path records success/failure and the hourly retry path remains in
      // charge of transient Steam/network failures.
      void runPortfolioSync(epoch).catch((error) => {
        if (!(error instanceof PortfolioSyncCancelledError)) {
          logger.warn('Initial CSFolder portfolio sync did not complete', {
            error: safePortfolioErrorCode(error),
          });
        }
      });
    },
    async disablePortfolioSync() {
      // Raise the process fence before storage I/O. If persisting the disabled
      // state fails, destroy the local pairing so an MV3 restart still cannot
      // resume uploads from stale enabled settings.
      portfolioUploadsBlocked = true;
      portfolioSyncEpoch += 1;
      try {
        await updateSettings({
          portfolioSyncEnabled: false,
          portfolioSources: { ...DEFAULT_POPUP_SETTINGS.portfolioSources },
        });
        await clearPortfolioAutoSyncState();
      } catch (error) {
        try {
          await (await getGatewayController()).unpair();
        } finally {
          await clearLocalPortfolioPairingArtifacts().catch(() => undefined);
        }
        throw error;
      }
    },
  },
});

// ============================================================
// Price Refresh Functions
// ============================================================

async function refreshAllPrices(): Promise<{ success: boolean; count: number }> {
  try {
    const etag = await priceEngine.getStoredEtag();
    const headers: Record<string, string> = {
      'Accept-Encoding': 'gzip',
    };
    if (etag) {
      headers['If-None-Match'] = etag;
    }

    const apiBase = await getApiBase();
    const response = await fetch(`${apiBase}/extension/prices`, {
      headers,
    });

    // 304 Not Modified — prices haven't changed
    if (response.status === 304) {
      logger.debug('Prices unchanged (304)');
      return { success: true, count: priceEngine.itemCount };
    }

    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }

    const data = await response.json();
    const newEtag = response.headers.get('ETag') || `${Date.now()}`;

    await priceEngine.storePrices(data as Record<string, CompactPrice>, newEtag);
    logger.info('Prices refreshed', { count: Object.keys(data).length });

    return { success: true, count: Object.keys(data).length };
  } catch (err) {
    logger.error('Failed to refresh prices', { error: String(err) });
    return { success: false, count: priceEngine.itemCount };
  }
}

// CSBOARD's OWN minAsk per item — reuses the public csgoskins.gg partner feed
// (GET /api/csgoskinsgg), which serves exactly what an anonymous visitor pays on
// checkout (cheapest_price), one row per Doppler phase. Stored as a compact
// { "name|phase": cents } map for the CSFloat panel to read. This is the REAL
// CSBOARD price (not buff163, which the price-engine carries).
const CSBOARD_PRICES_KEY = 'csboard_prices';

async function refreshCsboardPrices(): Promise<{ success: boolean; count: number }> {
  try {
    const apiBase = await getApiBase(); // https://csboard.com/api
    const response = await fetch(`${apiBase}/csgoskinsgg`);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const rows = (await response.json()) as Array<{
      market_hash_name?: string;
      phase?: string | null;
      cheapest_price?: number;
    }>;
    const map: Record<string, number> = {};
    for (const r of rows) {
      if (!r.market_hash_name || typeof r.cheapest_price !== 'number' || r.cheapest_price <= 0) continue;
      const key = `${r.market_hash_name}|${r.phase ?? ''}`;
      const cents = Math.round(r.cheapest_price * 100);
      if (map[key] === undefined || cents < map[key]!) map[key] = cents;
    }
    await chrome.storage.local.set({ [CSBOARD_PRICES_KEY]: map });
    logger.info('CSBOARD prices refreshed', { count: Object.keys(map).length });
    return { success: true, count: Object.keys(map).length };
  } catch (err) {
    logger.error('Failed to refresh CSBOARD prices', { error: String(err) });
    return { success: false, count: 0 };
  }
}

async function refreshExchangeRates(): Promise<void> {
  try {
    const apiBase = await getApiBase();
    const response = await fetch(`${apiBase}/extension/exchange-rates`);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const rates = await response.json();
    await priceEngine.storeExchangeRates(rates);
    logger.info('Exchange rates refreshed');
  } catch (err) {
    logger.error('Failed to refresh exchange rates', { error: String(err) });
  }
}

// ============================================================
// (Trade Verification Handlers removed — TB feature stripped from prod build)
// Periodic Tasks (Alarms)
// ============================================================

// Register alarms on install AND startup (MV3 service worker restarts)
chrome.runtime.onInstalled.addListener(async (details) => {
  logger.info('Extension installed/updated', { reason: details.reason });

  // Run storage migrations
  await runMigrations();

  // Register alarms
  await registerAlarms();

  // The first look at Steam on a fresh install or an update is the catch-up
  // tick at the root of this file: a worker with no schedule yet has missed
  // every tick. So the badge and the popup are right from the first minute.
  // Paint the counter now rather than at the first alarm: a badge that appears
// five minutes after the browser opens looks like it was late, not periodic.
void runSalesBadgePass();

  // Load prices immediately
  refreshAllPrices().catch(err => logger.error('Initial price load failed', { error: String(err) }));
  refreshCsboardPrices().catch(err => logger.error('Initial CSBOARD price load failed', { error: String(err) }));
  refreshExchangeRates().catch(err => logger.error('Initial rates load failed', { error: String(err) }));

  // Sync settings from CSBoard site (currency, priceSource)
  syncSettingsFromSite().catch(() => {});

  if (details.reason === 'install') {
    chrome.tabs.create({ url: `${SITE_BASE}/extension/welcome` });
  }
});

chrome.runtime.onStartup.addListener(async () => {
  logger.info('Extension startup (service worker wake)');
  await runMigrations();
  await registerAlarms();
  void runSalesBadgePass();
  refreshAllPrices().catch(err => logger.error('Startup price load failed', { error: String(err) }));
  refreshCsboardPrices().catch(err => logger.error('Startup CSBOARD price load failed', { error: String(err) }));
  refreshExchangeRates().catch(err => logger.error('Startup rates load failed', { error: String(err) }));
  syncSettingsFromSite().catch(() => {});
});

// Sync user settings (currency, priceSource) from CSBoard /auth/me
async function syncSettingsFromSite(force = false): Promise<PricePreferenceSyncStatus> {
  const local = await getSettings();
  const previous = await getPreferenceSyncStatus();
  if (!local.followCsboardSettings && !force) {
    const idle: PricePreferenceSyncStatus = {
      state: 'idle',
      lastSyncedAt: previous.lastSyncedAt,
    };
    await setPreferenceSyncStatus(idle);
    return idle;
  }

  await setPreferenceSyncStatus({
    state: 'syncing',
    lastSyncedAt: previous.lastSyncedAt,
  });
  try {
    const apiBase = await getApiBase();
    const response = await fetch(`${apiBase}/auth/me`, {
      credentials: 'include',
      headers: { 'Accept': 'application/json' },
    });
    if (response.status === 401 || response.status === 403) {
      const signedOut: PricePreferenceSyncStatus = {
        state: 'signed_out',
        lastSyncedAt: previous.lastSyncedAt,
      };
      await setPreferenceSyncStatus(signedOut);
      return signedOut;
    }
    if (!response.ok) throw new Error(`HTTP_${response.status}`);
    const parsed: unknown = await response.json();
    const user = unwrapAuthMeUserPayload(parsed);
    if (!user) {
      throw new Error('INVALID_REMOTE_SETTINGS');
    }

    const updates: {
      currency?: PopupSettingsV2['currency'];
      priceSource?: PopupSettingsV2['priceSource'];
    } = {};
    const rejected: string[] = [];
    if (user['priceSource'] !== undefined) {
      if (isSupportedPriceSource(user['priceSource'])) updates.priceSource = user['priceSource'];
      else rejected.push('priceSource');
    }
    if (user['currency'] !== undefined) {
      if (isSupportedCurrency(user['currency'])) updates.currency = user['currency'];
      else rejected.push('currency');
    }

    if (Object.keys(updates).length > 0) {
      const next = await updateSettings(updates);
      await priceEngine.init();
      await priceEngine.updateSettings({
        currency: next.currency,
        priceSource: isSupportedPriceSource(next.priceSource)
          ? next.priceSource
          : DEFAULT_POPUP_SETTINGS.priceSource,
      });
      logger.info('Settings synced from site', {
        fields: Object.keys(updates),
        rejectedFields: rejected,
      });
    }

    const status: PricePreferenceSyncStatus = {
      state: rejected.length > 0 ? 'warning' : 'success',
      lastSyncedAt: Date.now(),
      ...(rejected.length > 0 ? { warningCode: 'UNSUPPORTED_REMOTE_PREFERENCE' } : {}),
    };
    await setPreferenceSyncStatus(status);
    return status;
  } catch (error) {
    const status: PricePreferenceSyncStatus = {
      state: 'error',
      lastSyncedAt: previous.lastSyncedAt,
      warningCode: 'CSBOARD_SETTINGS_UNAVAILABLE',
    };
    await setPreferenceSyncStatus(status);
    logger.warn('Could not sync CSBOARD settings; retained last valid values', {
      error: error instanceof Error ? error.message : 'unknown',
    });
    return status;
  }
}

/**
 * Portfolio syncs on a schedule so the user never has to press anything. The
 * period is deliberately unhurried: a portfolio is not a live feed, and every
 * run costs several Steam reads that are rate-limited per account.
 */
const PORTFOLIO_AUTO_SYNC_MINUTES = 60;
const PORTFOLIO_AUTO_SYNC_ALARM = 'portfolio-auto-sync';
const PORTFOLIO_AUTO_SYNC_STATE_KEY = 'csboard_portfolio_auto_sync_v1';
const PORTFOLIO_AUTO_SYNC_BASE_BACKOFF_MS = 60 * 60 * 1_000;
const PORTFOLIO_AUTO_SYNC_MAX_BACKOFF_MS = 6 * 60 * 60 * 1_000;
const PORTFOLIO_AUTO_SYNC_MAX_FAILURES = 8;
const PORTFOLIO_CREDENTIAL_SYNC_STATE_KEY = 'csboard_portfolio_page_sync_throttle_v1';
const PORTFOLIO_CREDENTIAL_SYNC_THROTTLE_MS = 60 * 60 * 1_000;

interface StoredPortfolioAutoSyncState {
  readonly consecutiveFailures: number;
  readonly nextAttemptAt: number | null;
  /** Device revocation is terminal until the user explicitly pairs again. */
  readonly suspended: boolean;
}

const EMPTY_PORTFOLIO_AUTO_SYNC_STATE: StoredPortfolioAutoSyncState = {
  consecutiveFailures: 0,
  nextAttemptAt: null,
  suspended: false,
};

async function readPortfolioAutoSyncState(): Promise<StoredPortfolioAutoSyncState> {
  const stored = await chrome.storage.local.get(PORTFOLIO_AUTO_SYNC_STATE_KEY);
  const value = stored[PORTFOLIO_AUTO_SYNC_STATE_KEY];
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return EMPTY_PORTFOLIO_AUTO_SYNC_STATE;
  }
  const record = value as Record<string, unknown>;
  const rawNextAttemptAt = record['nextAttemptAt'];
  // A corrupt or implausibly distant timestamp must not disable sync forever.
  const nextAttemptAt = typeof rawNextAttemptAt === 'number' &&
      Number.isSafeInteger(rawNextAttemptAt) && rawNextAttemptAt > 0 &&
      rawNextAttemptAt <= Date.now() + PORTFOLIO_AUTO_SYNC_MAX_BACKOFF_MS
    ? rawNextAttemptAt
    : null;
  const rawFailures = record['consecutiveFailures'];
  const consecutiveFailures = typeof rawFailures === 'number' &&
      Number.isSafeInteger(rawFailures) && rawFailures >= 0 &&
      rawFailures <= PORTFOLIO_AUTO_SYNC_MAX_FAILURES
    ? rawFailures
    // Preserve the hold written by the initial scheduler implementation.
    : nextAttemptAt === null ? 0 : 1;
  return {
    consecutiveFailures,
    nextAttemptAt,
    suspended: record['suspended'] === true,
  };
}

async function clearPortfolioAutoSyncState(): Promise<void> {
  await chrome.storage.local.remove(PORTFOLIO_AUTO_SYNC_STATE_KEY);
}

function portfolioAutoSyncBackoffMs(consecutiveFailures: number): number {
  const exponent = Math.max(0, consecutiveFailures - 1);
  return Math.min(
    PORTFOLIO_AUTO_SYNC_MAX_BACKOFF_MS,
    PORTFOLIO_AUTO_SYNC_BASE_BACKOFF_MS * (2 ** exponent),
  );
}

async function persistPortfolioAutoSyncFailure(
  previous: StoredPortfolioAutoSyncState,
  error: unknown,
): Promise<void> {
  const state = portfolioAutoSyncFailureState(previous, error);
  await chrome.storage.local.set({ [PORTFOLIO_AUTO_SYNC_STATE_KEY]: state });
}

function portfolioAutoSyncFailureState(
  previous: StoredPortfolioAutoSyncState,
  error: unknown,
  now = Date.now(),
): StoredPortfolioAutoSyncState {
  const consecutiveFailures = Math.min(
    PORTFOLIO_AUTO_SYNC_MAX_FAILURES,
    previous.consecutiveFailures + 1,
  );
  const suspended = safePortfolioErrorCode(error) === 'DEVICE_REVOKED';
  return {
    consecutiveFailures,
    nextAttemptAt: suspended
      ? null
      : now + portfolioAutoSyncBackoffMs(consecutiveFailures),
    suspended,
  };
}

function runAutomaticPortfolioSync(): Promise<void> {
  if (portfolioAutomaticSyncInFlight) return portfolioAutomaticSyncInFlight;
  const epoch = portfolioSyncEpoch;
  const pending = performAutomaticPortfolioSync(epoch);
  const tracked = pending.finally(() => {
    if (portfolioAutomaticSyncInFlight === tracked) {
      portfolioAutomaticSyncInFlight = null;
    }
  });
  portfolioAutomaticSyncInFlight = tracked;
  return tracked;
}

interface StoredPortfolioCredentialSyncState {
  readonly lastAttemptedAt: number;
}

let portfolioCredentialSyncInFlight: Promise<boolean> | null = null;

async function readPortfolioCredentialSyncState(): Promise<StoredPortfolioCredentialSyncState | null> {
  const stored = await chrome.storage.local.get(PORTFOLIO_CREDENTIAL_SYNC_STATE_KEY);
  const value = stored[PORTFOLIO_CREDENTIAL_SYNC_STATE_KEY];
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const lastAttemptedAt = (value as Record<string, unknown>)['lastAttemptedAt'];
  if (typeof lastAttemptedAt !== 'number' || !Number.isSafeInteger(lastAttemptedAt) ||
      lastAttemptedAt <= 0 || lastAttemptedAt > Date.now() + 60_000) {
    return null;
  }
  return { lastAttemptedAt };
}

/**
 * A fresh first-party credential is a change in prerequisites, so it must
 * bypass a stale exponential backoff (including the old 8-failure ceiling).
 * The separate durable timestamp still enforces the disclosed hourly cadence
 * across MV3 service-worker restarts and multiple Steam tabs.
 */
function runCredentialAssistedPortfolioSync(
  pairedAt: number,
  expectedSteamId: string,
  credential: { readonly pageAccessToken: string; readonly pageSteamId: string },
): Promise<boolean> {
  if (portfolioCredentialSyncInFlight) return portfolioCredentialSyncInFlight;
  const epoch = portfolioSyncEpoch;
  const pending = performCredentialAssistedPortfolioSync(
    epoch,
    pairedAt,
    expectedSteamId,
    credential,
  );
  const tracked = pending.finally(() => {
    if (portfolioCredentialSyncInFlight === tracked) {
      portfolioCredentialSyncInFlight = null;
    }
  });
  portfolioCredentialSyncInFlight = tracked;
  return tracked;
}

async function performCredentialAssistedPortfolioSync(
  epoch: number,
  pairedAt: number,
  expectedSteamId: string,
  credential: { readonly pageAccessToken: string; readonly pageSteamId: string },
): Promise<boolean> {
  if (portfolioUnpairing || portfolioUploadsBlocked || epoch !== portfolioSyncEpoch) return false;
  const now = Date.now();
  const credentialState = await readPortfolioCredentialSyncState().catch(() => null);
  if (portfolioUnpairing || portfolioUploadsBlocked || epoch !== portfolioSyncEpoch) return false;
  if (credentialState && credentialState.lastAttemptedAt >= pairedAt &&
      now - credentialState.lastAttemptedAt < PORTFOLIO_CREDENTIAL_SYNC_THROTTLE_MS) {
    return false;
  }

  // A manual/alarm run may already be past its Steam-session probe when the
  // first-party credential arrives. Joining that old promise and claiming the
  // hourly slot immediately used to lose the credential: the old run rejected,
  // cleared the provider and suppressed the only useful retry for an hour.
  // Let the old verdict settle first. Success means the data is already fresh;
  // only a session failure warrants one new credential-backed run.
  const overlappingSync = portfolioSyncInFlight;
  const overlappingAutomaticSync = portfolioAutomaticSyncInFlight;
  if (overlappingSync) {
    try {
      await overlappingSync;
      if (overlappingAutomaticSync) await overlappingAutomaticSync;
      if (portfolioUnpairing || portfolioUploadsBlocked || epoch !== portfolioSyncEpoch) {
        return false;
      }
      await chrome.storage.local.set({
        [PORTFOLIO_CREDENTIAL_SYNC_STATE_KEY]: { lastAttemptedAt: Date.now() },
      });
      await clearPortfolioAutoSyncState().catch((error) => {
        logger.warn('Could not clear automatic portfolio sync state after overlapping success', {
          error: String(error),
        });
      });
      return false;
    } catch (error) {
      if (error instanceof PortfolioSyncCancelledError || portfolioUnpairing ||
          portfolioUploadsBlocked || epoch !== portfolioSyncEpoch) {
        return false;
      }
      if (safePortfolioErrorCode(error) !== 'STEAM_SESSION_REQUIRED') {
        // The page credential cannot repair a gateway/network/data failure.
        // Still consume this bridge cadence so the four-minute page refresh
        // cannot bypass the scheduler's backoff and hammer the same failure.
        await chrome.storage.local.set({
          [PORTFOLIO_CREDENTIAL_SYNC_STATE_KEY]: { lastAttemptedAt: Date.now() },
        });
        return false;
      }

      // The automatic wrapper persists the old failure after the shared sync
      // promise rejects. Wait for that bookkeeping before the recovery run so
      // it cannot recreate stale backoff after a later successful retry.
      if (overlappingAutomaticSync) await Promise.allSettled([overlappingAutomaticSync]);
      if (portfolioUnpairing || portfolioUploadsBlocked || epoch !== portfolioSyncEpoch) {
        return false;
      }
      // The failed old run may have forgotten the provider. Re-offer the
      // still-memory-only credential and bind it to the paired Steam account.
      await getSteamReadProvider(expectedSteamId, {
        token: credential.pageAccessToken,
        steamId: credential.pageSteamId,
      });
      if (portfolioUnpairing || portfolioUploadsBlocked || epoch !== portfolioSyncEpoch) {
        return false;
      }
    }
  }

  // Claim the hourly slot before any network read. This record contains only a
  // timestamp; the Steam token and account credential remain process-memory-only.
  await chrome.storage.local.set({
    [PORTFOLIO_CREDENTIAL_SYNC_STATE_KEY]: { lastAttemptedAt: Date.now() },
  });
  if (portfolioUnpairing || portfolioUploadsBlocked || epoch !== portfolioSyncEpoch) return false;

  const previousAutoState = await readPortfolioAutoSyncState()
    .catch(() => EMPTY_PORTFOLIO_AUTO_SYNC_STATE);
  try {
    // Deliberately call the shared fenced path directly instead of the alarm
    // wrapper: a fresh credential must recover immediately from nextAttemptAt.
    await runPortfolioSync(epoch);
    await clearPortfolioAutoSyncState().catch((error) => {
      logger.warn('Could not clear automatic portfolio sync state after credential recovery', {
        error: String(error),
      });
    });
  } catch (error) {
    if (error instanceof PortfolioSyncCancelledError || portfolioUnpairing ||
        portfolioUploadsBlocked || epoch !== portfolioSyncEpoch) {
      return false;
    }
    await persistPortfolioAutoSyncFailure(previousAutoState, error).catch((storageError) => {
      logger.warn('Could not persist credential-assisted sync backoff', {
        error: String(storageError),
      });
    });
    logger.warn('Credential-assisted portfolio sync failed', {
      error: safePortfolioErrorCode(error),
    });
  }
  return true;
}

async function performAutomaticPortfolioSync(epoch: number): Promise<void> {
  let state = EMPTY_PORTFOLIO_AUTO_SYNC_STATE;
  try {
    const settings = await getSettings();
    if (portfolioUnpairing || portfolioUploadsBlocked || epoch !== portfolioSyncEpoch) return;
    if (!settings.portfolioSyncEnabled || !hasEnabledPortfolioSource(settings)) return;

    // No paired device means nothing to upload to, and asking would only log
    // noise on every tick.
    const paired = await getGatewayDeviceKeys().getRegistration().catch((): null => null);
    if (portfolioUnpairing || portfolioUploadsBlocked || epoch !== portfolioSyncEpoch) return;
    if (!paired) return;

    state = await readPortfolioAutoSyncState();
    if (portfolioUnpairing || portfolioUploadsBlocked || epoch !== portfolioSyncEpoch) return;
    if (state.suspended || (state.nextAttemptAt !== null && Date.now() < state.nextAttemptAt)) {
      return;
    }

    await runPortfolioSync(epoch);
    if (portfolioUnpairing || portfolioUploadsBlocked || epoch !== portfolioSyncEpoch) return;
    await clearPortfolioAutoSyncState().catch((error) => {
      logger.warn('Could not clear automatic portfolio sync state after success', {
        error: String(error),
      });
    });
  } catch (error) {
    if (
      error instanceof PortfolioSyncCancelledError ||
      portfolioUnpairing ||
      portfolioUploadsBlocked ||
      epoch !== portfolioSyncEpoch
    ) return;
    // The encrypted outbox owns per-envelope retries. This scheduler backoff
    // only prevents creating fresh snapshots while those retries settle.
    try {
      if (portfolioUnpairing || portfolioUploadsBlocked || epoch !== portfolioSyncEpoch) return;
      await persistPortfolioAutoSyncFailure(state, error);
    } catch (storageError) {
      logger.warn('Could not persist automatic portfolio sync backoff', {
        error: String(storageError),
      });
    }
    logger.warn('Automatic portfolio sync failed', { error: String(error) });
  }
}

/*
  One tracking pass: report offer states, then completed trades.

  Named rather than inlined into the alarm because two callers need it — the
  three-minute alarm, and the catch-up that runs when the service worker wakes.
  A seller who opens the laptop, sends a trade and closes it again never gets a
  full alarm interval, and that is a common enough shape that csfloat's
  extension carries the same catch-up.
*/
async function runP2PTrackingPass(): Promise<void> {
  // Stamped at the start: a pass that dies half-way is not retried at once.
  await patchSchedule({ lastFullAt: Date.now(), soon: false });
  // This pass reads the seller's sales afresh, once per scope, for all its steps.
  beginMySalesPass();
  setP2PPassInFlight(true);
  try {
    await performP2PTrackingPass();
  } finally {
    setP2PPassInFlight(false);
    endMySalesPass();
  }
}

async function performP2PTrackingPass(): Promise<void> {
  const access = await openSteamForPassRenewing();
  if (access.state === 'unreachable') {
    /*
      Steam did not answer. No verdict about the login, so the badge and the
      popup keep the last one. csboard is told, though: this used to be a bare
      return, and a seller with the browser open and Steam signed in went ten
      hours unheard-of and was told to install the extension (support,
      2026-11-17). `unreachable` does not make him able to send; csboard
      judges that by when Steam was last seen, which this report repeats.
    */
    logger.warn('P2P pass could not reach Steam', { error: String(access.error) });
    if (access.csboard !== 'signed-out') {
      await reportPassStatus({ steamSession: 'unreachable', tokenOk: null, outcome: null });
    }
    return;
  }
  if (access.state === 'missing') {
    // Quiet in the log, because this runs on a timer and being signed out is
    // not a fault.
    logger.warn('P2P pass has no Steam session');
    await noteSteamSession('missing');
    /*
      Still call csboard, and skip everything that needs Steam.

      This used to be a bare return, and the return was the whole failure:
      no request reached csboard, so no device was paired, and the site told a
      seller with the extension installed and enabled that he had no client
      (Gemalert, support 2026-09-25 — paired within minutes of logging into
      Steam). The heartbeat is what pairs the device; `steamSession: missing`
      is what keeps csboard from counting it as able to send and lets the site
      say what is actually missing.

      Not when csboard itself says nobody is signed in here: that request
      would only be a 401.
    */
    if (access.csboard !== 'signed-out') {
      await reportPassStatus({ steamSession: 'missing', tokenOk: null, outcome: null });
    }
    return;
  }
  const provider = access.provider;
  await noteSteamSession('ok');

  /*
    Separate jobs, separate failures.

    They used to share one try block with the cancellations last, so ANY fault
    in the reporting half — a Steam history read timing out, say — skipped the
    cancellation entirely. That is the wrong way round: reporting is best-effort
    telemetry, while cancelling an offer for a sale csboard has already closed
    is the step that keeps a skin from leaving for money that went back. It must
    not be starved by the half that only informs.
  */
  /*
    One sent-offer read for the reporting halves of the pass: the P2P tracker
    and the trade-task step ask the same question of the same account a few
    seconds apart, so the second gets the first's answer (or its failure). The
    cancellation proofs read afresh — they exist to see what changed.
  */
  let sentOffers: Promise<SentOfferRow[]> | null = null;
  const sentOffersOnce = (): Promise<SentOfferRow[]> => {
    if (!sentOffers) sentOffers = readSentOffers(provider);
    return sentOffers;
  };

  /*
    The same question for the tracker, with Steam's own page behind it.

    Since 01.12.2026 the token read fails for every seller: Steam removed the
    token from the store as it had from its pages a week before. A sale then
    sat silent with its offer already declined. The tracker's question, «what
    became of this offer», is answered for finished offers by the seller's
    sent-offers page, which needs no token (shared/steam-sent-offers-page.ts).

    For the tracker and the cancellation proofs only. The page carries no
    asset ids, so the trade-task step and its duplicate guard keep the token
    read and fail with it, as before: a guard fed rows without items would
    find no duplicate and send one.
  */
  const pageEndingsOnce = (() => {
    let read: Promise<ReadonlyArray<SentOfferPageRow>> | null = null;
    return () => {
      if (!read) read = provider.readSentOfferEndingsFromPage();
      return read;
    };
  })();
  const notePageFailure = (error: unknown) => {
    logger.warn('Could not read the sent offers page', { error: describeError(error) });
  };
  const offersForTracker = async (): Promise<ReadonlyArray<TrackedOffer>> => {
    const { offers, via } = await offersOrPageEndings<TrackedOffer>(
      sentOffersOnce,
      pageEndingsOnce,
      (ending) => ({
        offerId: ending.offerId,
        state: ending.state,
        // No asset ids on the page: an offer sent outside csboard is not matched from here.
        givenAssetIds: [],
        ...(ending.partnerAccountId ? { partnerSteamId: steam64FromAccountId(ending.partnerAccountId) } : {}),
      }),
      notePageFailure,
    );
    readOffersVia = via;
    if (via === 'page') logger.info('Offer endings read from the sent offers page', { offers: offers.length });
    return offers;
  };
  // What the page showed and this release could not read, for the status report
  // (watched offers only: the tracker filters). Nothing when the token read worked.
  let readOffersVia: 'token' | 'page' | null = null;
  const unreadPageShapes = () => (readOffersVia === 'page' ? provider.lastUnreadOfferShapes() : []);

  let trackOutcome: TrackOutcome | null = null;
  try {
    trackOutcome = await trackP2PTrades(
      offersForTracker,
      /*
        The completed-trade half, PAGED with Steam's own cursor.

        ── HOW IT USED TO FAIL ──────────────────────────────────────────────

        It asked for 200 against a cap of 100, so `readRecentTrades` rejected it
        with INVALID_PAYLOAD before making a single request: this half threw on
        EVERY pass and had never once run. That is why no trade history was ever
        reported and why the reversal detection riding on it has been blind —
        measured on prod 2026-09-03, ONE of the 46 P2P orders taken in ten days
        had a history row against it.

        ── WHY A FIXED PAGE SIZE IS THE WRONG SHAPE ─────────────────────────

        Whatever number goes here is wrong for somebody. What this has to cover
        is Steam's seven-day protection window — the whole time a buyer can
        reverse the trade out of the hold — and a hundred rows is not seven days
        on an account that trades all day. Raise it to be safe for them and every
        seller with three sales pulls two hundred and fifty rows to find three.

        `GetTradeHistory` takes a cursor (`start_after_time` +
        `start_after_tradeid`) and says whether there is `more`, so the read can
        be exactly as long as it needs to be: page until every watched asset has
        been seen, or until the rows are older than the oldest sale could
        possibly be, or until Steam says there is no more history. A seller with
        three sales makes ONE request; a seller with three hundred keeps paging
        until the answer is in hand.

        No descriptions. The tracker matches an order to a trade by asset id and
        never reads a name, and that table is most of the response — icon
        hashes, localized tags and sticker HTML per item, on every row. It is
        also the whole of "жирновато": one page of it is hundreds of kilobytes
        crossing the extension's message boundary to answer "did asset
        52186124273 move". `normalizeTradeItem` treats a missing description as
        "no name, no icon" rather than an error, so this costs nothing.

        Tolerant rows, deliberately: the parser is strict by default and throws
        a whole page away over one malformed trade. Portfolio sync wants that;
        this caller does not — a bad neighbour taking the read down means a
        Steam rollback goes unseen.
      */
      async ({ assetIds, notBefore }) => {
        /** One page. 250 is what Steam serves and what the reference asks for. */
        const PAGE = 250;
        /**
         * A ceiling on paging, so a pathological account cannot spend the whole
         * alarm here. Four pages is a thousand trades — far past seven days for
         * anybody this has to work for — and stopping short only costs the rows
         * the loop already has.
         */
        const MAX_PAGES = 4;

        const wanted = new Set(assetIds);
        const found = new Set<string>();
        const rows: HistoryTrade[] = [];
        let cursor: { startAfterTime: number; startAfterTradeId: string } | undefined;

        for (let page = 0; page < MAX_PAGES; page += 1) {
          const result = await provider.readRecentTrades(PAGE, {
            skipUnreadableRows: true,
            getDescriptions: false,
            ...(cursor ? { cursor } : {}),
          });
          if (result.trades.length === 0) break;

          for (const trade of result.trades) {
            const given = trade.itemsGiven.map((item) => item.assetId);
            // Received items by the id the SELLER held them under: that is the
            // id a csboard order carries, and how a buyer's history proves his
            // purchase arrived.
            const received = trade.itemsReceived.map((item) => item.originalAssetId ?? item.assetId);
            rows.push({
              tradeId: trade.tradeId,
              status: result.statuses[trade.tradeId] ?? 0,
              givenAssetIds: given,
              receivedAssetIds: received,
              partnerSteamId: trade.partnerSteamId,
              occurredAt: trade.occurredAt,
              rollbackTradeId: result.rollbacks[trade.tradeId] ?? null,
              given: given.map((assetId) => ({ assetId, newAssetId: null })),
              // A received item's own id is the NEW one; the id it left the
              // giver under is `originalAssetId`. Both go up: a reversal brings
              // our seller's skin back under the id we sold.
              received: trade.itemsReceived.map((item) => (
                item.originalAssetId
                  ? { assetId: item.originalAssetId, newAssetId: item.assetId }
                  : { assetId: item.assetId, newAssetId: null }
              )),
            });
            for (const assetId of given) if (wanted.has(assetId)) found.add(assetId);
            // A purchase is found on the buyer's side, among what he received.
            for (const assetId of received) if (wanted.has(assetId)) found.add(assetId);
          }

          // Everything we came for is in hand.
          if (found.size >= wanted.size) break;
          // Steam has no more history to give.
          if (!result.hasMore) break;

          const last = result.trades[result.trades.length - 1];
          if (!last) break;
          // Past the window any watched sale could live in. Older rows cannot
          // be the delivery or the rollback of anything still in a hold.
          // `occurredAt` is Steam's `time_init`, in SECONDS; `notBefore` is
          // milliseconds. Compared raw, every page looked older than the window
          // and the read never went past the first 250 trades.
          if (last.occurredAt * 1000 < notBefore) break;
          // Steam's own cursor — a (time, tradeid) pair, not an offset, so a
          // trade landing between requests cannot make the next page skip one.
          cursor = { startAfterTime: last.occurredAt, startAfterTradeId: last.tradeId };
        }

        return rows;
      },
      unreadPageShapes,
    );
    // How the offers were read this pass, for the status report: by token, or how they ended from Steam's page.
    if (trackOutcome && readOffersVia) trackOutcome.via = readOffersVia;

    /*
      Then close the offers csboard has finished with.

      After the reporting, not before: the pass above is what tells the backend
      an offer went Active or Accepted, and an offer that just landed in the
      buyer's hands must not be queued for cancellation on stale information.

      This is the half that keeps a cancelled sale from completing anyway. An
      order can end on the site — send window missed, buyer refunded — with its
      Steam offer still sitting in the seller's outbox, and one tap there sends
      the skin for a sale that no longer exists. Only this browser can close it.
    */
  } catch (error) {
    logger.warn('P2P trade reporting failed', { error: String(error) });
  }

  /*
    Trade tasks: report what Steam says about every offer csboard is watching,
    then cancel the leftovers it lists. After the P2P step on purpose — that
    step re-registers the alarm from its own work, and this one must be able
    to hold it at the fast pace while a task has offers out.
  */
  try {
    await runTradeTaskTracking({
      readSentOffers: sentOffersOnce,
      rereadSentOffers: () => readSentOffers(provider),
      readOfferState: (offerId) => provider.readTradeOfferState(offerId),
    });
  } catch (error) {
    logger.warn('Trade task tracking failed', { error: String(error) });
  }

  // The heartbeat rides on the same pass, after it, with what the pass saw.
  await reportPassStatus({
    steamSession: 'ok',
    tokenOk: provider.hasUsableAccessToken?.() ?? null,
    outcome: trackOutcome,
  });

  /*
    Then the incoming offers: is anyone asking this seller for a skin he sold
    on csboard, while not being its buyer? See shared/p2p-scam-offers.ts for
    the incident. Its own try, like the others: a failed check must not cost
    the cancellations, and the reverse.

    Received and active only, and no descriptions: the rule reads ids, states,
    the partner and asset ids, and an inbox of bot-site withdrawals with their
    description tables is a lot of bytes to answer that.

    One inbox read serves both scam checks (P2P, then buyout), made only if
    one of them has something to look for, and made once: the second caller
    gets the first caller's answer, or its failure.
  */
  let receivedOffers: ReturnType<typeof readReceivedOffers> | null = null;
  const readReceivedOffers = async () => {
    const result = await provider.readTradeOffersForDisplay({
      sent: false,
      activeOnly: true,
      descriptions: false,
    });
    return result.offers.map((offer) => ({
      offerId: offer.tradeofferid,
      direction: offer.direction,
      state: offer.trade_offer_state,
      partnerAccountId: offer.accountid_other,
      // Steam's `items_to_give` is relative to the account that reads it:
      // on a RECEIVED offer these are the seller's own items.
      givenAssetIds: offer.items_to_give.map((item) => item.assetid),
      receivedCount: offer.items_to_receive.length,
      escrowEndDate: offer.escrow_end_date ?? 0,
    }));
  };
  const receivedOffersOnce = () => {
    if (!receivedOffers) receivedOffers = readReceivedOffers();
    return receivedOffers;
  };

  try {
    await runP2PScamGuard(receivedOffersOnce);
  } catch (error) {
    logger.warn('P2P scam check failed', { error: String(error) });
  }

  /*
    The buyout's version of the same danger: a stolen Steam API key used to
    swap the vendor's offer for a lookalike. See shared/buyout-scam-offers.ts.
  */
  try {
    await runBuyoutScamGuard(receivedOffersOnce);
  } catch (error) {
    logger.warn('Buyout scam check failed', { error: String(error) });
  }

  // The user's opt-in: accept csboard's deliveries. A no-op while it is off.
  // The second reader is the same inbox WITH descriptions, asked for only when
  // a gift offer has to be recognised by its items.
  const readGiftNames = async () => {
    const result = await provider.readTradeOffersForDisplay({
      sent: false,
      activeOnly: true,
      descriptions: true,
    });
    const names = new Map<string, readonly string[]>();
    for (const offer of result.offers) {
      const items = namedItems(offer.items_to_receive);
      if (items) names.set(offer.tradeofferid, items);
    }
    return names;
  };
  try {
    await runGiftAutoAccept(receivedOffersOnce, readGiftNames);
  } catch (error) {
    logger.warn('Gift auto-accept pass failed', { error: String(error) });
  }

  try {
    await runP2PCancellations(
      async () => {
        // Same reader, same reason: a cancelled offer is state 6, and the
        // portfolio reader would have thrown it away before we could see it die.
        // Read afresh each time (this pass asks before AND after it cancels),
        // and from the page when there is no token: «Trade Offer Canceled» is
        // one of the endings it states.
        const { offers } = await offersOrPageEndings<{ offerId: string; state: number }>(
          async () => {
            const result = await provider.readTradeOffersForDisplay({ received: false, descriptions: false });
            return result.offers.map((offer) => ({
              offerId: offer.tradeofferid,
              state: offer.trade_offer_state,
            }));
          },
          () => provider.readSentOfferEndingsFromPage(),
          (ending) => ({ offerId: ending.offerId, state: ending.state }),
          notePageFailure,
        );
        return offers;
      },
      // An offer the list does not contain is read on its own before anything
      // is said about it: missing from a list is not the same as dead.
      (offerId) => provider.readTradeOfferState(offerId),
    );
  } catch (error) {
    logger.warn('P2P cancellation pass failed', { error: String(error) });
  }

  try {
    // The pass may have just accepted, sent or expired something, so the number
    // on the icon is stale by the time we get here.
    await runSalesBadgePass();
  } catch (error) {
    logger.warn('Sales badge refresh failed', { error: String(error) });
  }

  /*
    Last: prove to csboard's notary the deliveries it asks about. It is the
    slowest step of the pass (a proof is seconds) and the only one nothing
    above waits on, so a slow notary cannot delay a report or a cancellation.
    A no-op unless csboard hands this account something to prove.
  */
  // The offers with the user's chat partners, for their csboard thread (1.1.49). Its own
  // clock (every 10 min at most) and its own failure: nothing above waits on it.
  await syncChatSteamOffers(provider, false);

  if (provider.readTradeOfferTradeId && provider.notarizeTradeStatus) {
    await runNotaryProofs({
      readTradeOfferTradeId: (offerId) => provider.readTradeOfferTradeId!(offerId),
      notarizeTradeStatus: (tradeId, prove) => provider.notarizeTradeStatus!(tradeId, prove),
    });
  }
}

/** The site asked (CHAT_STEAM_SYNC): open Steam like a pass does, without renewing a lapsed login for it. */
async function runChatSteamOffersSync(forced: boolean): Promise<void> {
  const access = await openSteamForPass();
  if (access.state !== 'ok') return;
  await syncChatSteamOffers(access.provider, forced);
}

/** One sent offer, in the shape both the P2P tracker and the trade-task step read. */
type SentOfferRow = TrackedOffer & SentOfferSnapshot;

/*
  `readTradeOffersForDisplay`, NOT `readTradeOffers`.

  The latter is the portfolio reader, and it drops every offer that is not
  ACCEPTED — `if (state !== 3) return []` — because portfolio sync is a
  record of item movement. Feeding it to a tracker whose whole job is to
  watch offers BEFORE they are accepted meant every pending, cancelled and
  declined offer was invisible: the tracker skipped them with "an offer we
  cannot see is NOT reported", and the cancellation pass could never
  see one turn dead, so it never confirmed a single cancellation.

  The display reader returns every offer with its real state, including
  the settled ones, which is exactly what every caller needs. Received
  offers are excluded: a seller's delivery is always an offer he sent.
*/
async function readSentOffers(provider: SteamReadSessionProvider): Promise<SentOfferRow[]> {
  // No descriptions: the readers use ids, states and asset ids only.
  const result = await provider.readTradeOffersForDisplay({ received: false, descriptions: false });
  return result.offers.map((offer) => ({
    offerId: offer.tradeofferid,
    state: offer.trade_offer_state,
    ...(offer.escrow_end_date !== undefined ? { escrowEndAt: offer.escrow_end_date } : {}),
    // Steam's clock, so a report made after the browser was reopened can
    // still say WHEN the buyer accepted, not merely that he did.
    ...(offer.time_updated !== undefined ? { updatedAt: offer.time_updated } : {}),
    // What the offer hands over and to whom: how an offer the seller sent
    // from Steam itself, outside csboard, is matched to his sale.
    givenAssetIds: offer.items_to_give.map((item) => item.assetid),
    // And what it asks for: a trade task's duplicate guard matches both sides.
    receivedAssetIds: offer.items_to_receive.map((item) => item.assetid),
    partnerSteamId: steam64FromAccountId(offer.accountid_other),
  }));
}

/*
  The trade-task run's duplicate guard, outside any tracking pass. Same way to
  Steam as the pass, so it reads the account csboard knows; anything but a
  usable session throws, and the run sends without the guard.
*/
/*
  Steam's read of one offer for «Принять» on a swap, the pass's own way to
  Steam (the account csboard has linked, when it is the one signed in). An
  account the offer is not addressed to is answered without it: nothing is
  accepted here, and the page goes on to csboard's server.
*/
async function readOfferForSwapAccept(offerId: string) {
  const access = await openSteamForPass();
  if (access.state === 'missing') throw new Error('NO_STEAM_SESSION');
  if (access.state !== 'ok') throw new Error('STEAM_UNREACHABLE');
  const offer = await access.provider.readTradeOfferForAccept(offerId);
  if (!offer) return null;
  const partnerSteamId = steamId64FromAccountId(offer.accountid_other);
  if (!partnerSteamId) return null;
  return {
    state: offer.trade_offer_state,
    partnerSteamId,
    given: offer.items_to_give,
    received: offer.items_to_receive,
  };
}

async function readSentOffersForRun(): Promise<SentOfferSnapshot[]> {
  const access = await openSteamForPass();
  if (access.state !== 'ok') throw new Error(`STEAM_READ_${access.state.toUpperCase()}`);
  return readSentOffers(access.provider);
}

/*
  One tick of the alarm: a full pass when one is due, otherwise a check-in.

  Shared between the alarm and the wake-up catch-up, so the two cannot run the
  same tick twice. A pass a page asked for (P2P_TRACK_NOW) runs on its own: it
  exists because something changed after the tick in flight had already read.
*/
let tickInFlight: Promise<void> | null = null;

function runP2PTick(): Promise<void> {
  tickInFlight ??= performP2PTick().finally(() => {
    tickInFlight = null;
  });
  return tickInFlight;
}

async function performP2PTick(): Promise<void> {
  const now = Date.now();
  const schedule = await patchSchedule({ lastTickAt: now });
  if (tickKind(schedule, now) === 'full') {
    await runP2PTrackingPass();
    return;
  }
  await checkInBetweenPasses(schedule);
}

/*
  The check-in between passes: one POST, no read of Steam or of csboard.

  It repeats what the last pass found, dated by when Steam was last seen, so
  csboard's "is this seller's client here" has an answer a minute old while
  the looking is done every third minute. Nothing to repeat before the first
  pass, and nobody to check in for while csboard says no one is signed in:
  the next full pass asks again.
*/
async function checkInBetweenPasses(schedule: P2PSchedule): Promise<void> {
  const said = checkInSteam(schedule);
  if (!said || schedule.signedOut) return;
  await reportPassStatus({
    steamSession: said.steamSession,
    tokenOk: schedule.lastReport?.tokenOk ?? null,
    outcome: (schedule.lastReport?.outcome as TrackOutcome | null | undefined) ?? null,
    checkIn: true,
  });
}

/*
  A tick on service-worker wake-up, not only on the alarm.

  Chrome's alarm scheduling assumes the browser stays open. Real sellers do
  not: someone opens the laptop, sends a trade, and shuts it again inside a
  minute, and the alarm never fires. CSFloat's extension carries the same
  catch-up for the same stated reason. Until 1.1.42 ours was written inside
  the `onInstalled` listener and so ran on installs only.
*/
async function catchUpP2PTick(): Promise<void> {
  if (!shouldCatchUp(await readSchedule(), Date.now())) return;
  await runP2PTick();
}

/** The heartbeat to csboard. Best-effort: a failure is logged, never thrown. */
async function reportPassStatus(pass: {
  readonly steamSession: SteamVerdict;
  readonly tokenOk: boolean | null;
  readonly outcome: TrackOutcome | null;
  /** A check-in between passes: repeats the last pass, looks at nothing. */
  readonly checkIn?: boolean;
}): Promise<void> {
  try {
    const now = Date.now();
    const before = await readSchedule();
    // Steam was seen by THIS pass, or it was not seen since the stored moment.
    const steamOkAt = pass.steamSession === 'ok' && !pass.checkIn ? now : before.steamOkAt;
    const steamId = pass.checkIn
      ? before.lastReport?.steamId ?? null
      : pass.steamSession === 'ok' ? steamReadProviderAccount ?? null : null;
    if (!pass.checkIn) {
      await patchSchedule({
        steam: pass.steamSession,
        steamOkAt,
        lastReport: { tokenOk: pass.tokenOk, outcome: pass.outcome, steamId },
      });
    }
    const [community, steamApi, steamPowered, cookies] = await Promise.all([
      chrome.permissions.contains({ origins: ['*://steamcommunity.com/*'] }).catch(() => false),
      chrome.permissions.contains({ origins: ['*://api.steampowered.com/*'] }).catch(() => false),
      // The optional renewal grant — CSFloat reports it too; without it we
      // cannot tell a seller who never clicked "Allow" from a broken renewal.
      chrome.permissions.contains({ origins: STEAM_LOGIN_REFRESH_ORIGINS }).catch(() => false),
      // 1.1.48: whether this install may read the Steam login cookie, the token's source.
      canReadLoginCookie(),
    ]);
    const lastFullAt = before.lastFullAt ?? now;
    const answer = await reportExtensionStatus({
      version: chrome.runtime.getManifest().version,
      // Without a login the provider was cleared, so there is no account to name.
      steamId,
      tokenOk: pass.tokenOk,
      permissions: { steamCommunity: community, steamApi, steamPowered, cookies },
      outcome: pass.outcome,
      lastPassAt: lastFullAt,
      nextPassAt: lastFullAt + before.fullPassSec * 1000,
      steamSession: pass.steamSession,
      steamOkAt,
    });
    // 401: nobody is signed in to csboard here, so the check-ins stop until a
    // full pass finds somebody. A request that never arrived says nothing.
    if (answer.status !== 0) {
      const paceChanged = answer.pace !== null &&
        (answer.pace.checkInSec !== before.checkInSec || answer.pace.fullPassSec !== before.fullPassSec);
      await patchSchedule({ signedOut: answer.status === 401, ...(answer.pace ?? {}) });
      if (paceChanged) await ensureP2PTrackAlarm();
    }
    await followAccountGiftSetting(answer.acceptGifts);
  } catch (error) {
    logger.warn('Extension status report failed', { error: String(error) });
  }
}

async function registerAlarms() {
  chrome.alarms.create(PORTFOLIO_AUTO_SYNC_ALARM, {
    periodInMinutes: PORTFOLIO_AUTO_SYNC_MINUTES,
    delayInMinutes: 5,
  });
  chrome.alarms.create('refresh-prices', { periodInMinutes: 5 });
  chrome.alarms.create('refresh-csboard-prices', { periodInMinutes: 10 });
  chrome.alarms.create('refresh-exchange-rates', { periodInMinutes: 60 });
  chrome.alarms.create(STEAM_KEEPALIVE_ALARM, {
    periodInMinutes: STEAM_KEEPALIVE_MINUTES,
    delayInMinutes: 1,
  });
  // Watch the trades this browser sent — see p2p-trade-tracker.ts for why the
  // seller's own session is the only thing that can see their state.
  registerP2PTrackAlarm();
  /*
    The sales counter keeps its own clock: the tracker's drops to hourly exactly
    when a seller has nothing in flight, which is when a NEW sale is most
    newsworthy. See p2p-sales-badge.ts.
  */
  registerSalesBadgeAlarm(5);
}

/**
 * Steam's `accountid_other` on an offer is the 32-bit account id; the sale
 * knows its buyer as a SteamID64. Same arithmetic as p2p-send-protocol.
 */
function steam64FromAccountId(accountId: string): string {
  if (!/^[0-9]{1,10}$/.test(accountId)) return '';
  return (BigInt(accountId) + 76561197960265728n).toString();
}

/*
  At the root, so it runs every time the worker starts, whatever woke it: the
  one alarm is there at the pace csboard set, and a tick missed while the
  browser was shut is run now. Both do nothing when all is well.
*/
void installSteamStoreRefreshRules();
void ensureP2PTrackAlarm();
void catchUpP2PTick().catch((error) => {
  logger.warn('P2P catch-up tick failed', { error: String(error) });
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  switch (alarm.name) {
    case P2P_SALES_BADGE_ALARM:
      await runSalesBadgePass();
      return;
    case P2P_TRACK_ALARM:
      // A full pass when one is due, a check-in otherwise: p2p-pass-schedule.ts.
      await runP2PTick();
      return;
    case 'refresh-prices':
      await refreshAllPrices();
      return;
    case 'refresh-csboard-prices':
      await refreshCsboardPrices();
      return;
    case 'refresh-exchange-rates':
      await refreshExchangeRates();
      return;
    case PORTFOLIO_AUTO_SYNC_ALARM:
      await runAutomaticPortfolioSync();
      return;
    case STEAM_KEEPALIVE_ALARM:
      await keepSteamSessionAlive();
      return;
  }
});
