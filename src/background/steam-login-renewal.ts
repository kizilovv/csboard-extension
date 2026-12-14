/*
  Renewing the Steam login without the seller, by the page load he was told to make.

  ── WHAT WAS WRONG ────────────────────────────────────────────────────────

  Steam's web login is two cookies: a long one that lasts for months and a
  short one that Steam renews about once a day. The renewal only happens when
  a Steam PAGE is opened in the browser: the page load is sent round through
  login.steampowered.com and comes back with a fresh short cookie.

  The worker cannot be relied on to make that round trip itself. Its read of
  steamcommunity.com is a `fetch`, not a page load, and on 2026-11-23 the
  owner's own browser showed it plainly: extension 1.1.42, the optional
  steampowered.com access granted, and every pass from the moment the short
  cookie ran out answered "nobody is signed in" until a Steam tab was opened by
  hand. He is signed in the whole time; the popup said «Войдите в Steam» and
  sent him to press a button once a day («я в стиме, какого я должен каждый
  день сам нажимать войти»). Across the installs the same day, 43% of the ones
  without the access and 8% of the ones with it reported no Steam login.

  ── WHAT THIS DOES ────────────────────────────────────────────────────────

  The button's own effect, without the button. When a check finds nobody
  signed in, a Steam page is opened in a background tab, asked whether it is
  signed in (the page bridge, `page-credential-bridge.ts`), and closed again —
  the same inactive, closed-whatever-happens tab the gift accept and the cancel
  already use. If the long cookie is alive, that page load IS the renewal and
  the check that follows finds the login. If the seller really signed out of
  Steam, the page says so, and the warning stands.

  ── WHAT KEEPS IT QUIET ───────────────────────────────────────────────────

  A tab nobody asked for is the cost, so it is spent rarely:
    · only in a browser that has seen this Steam login before, and only for a
      week after it last did — past that the login is gone, not lapsed;
    · once a day while Steam keeps answering "signed out";
    · sooner, but not at once, when the page never answered at all;
    · never into a browser with no ordinary window open, where the tab would
      arrive as a window of its own.

  The rules are pure and the tab is behind `RenewalTab`, so both are tested
  without a browser.
*/

import {
  normalizeSteamPageCredentialResponse,
  STEAM_COMMUNITY_ORIGIN,
  type SteamPageCredentialRequest,
} from '../shared/steam-page-credential';

/**
 * A signed-in community page that is small: the trade-link privacy page. It
 * carries the same account bootstrap as every other community page (measured
 * 2026-11-23: about a second to load), and signed out it lands on Steam's own
 * login page, which the bridge answers for just as well.
 */
export const STEAM_RENEWAL_PAGE = `${STEAM_COMMUNITY_ORIGIN}/my/tradeoffers/privacy`;

export const STEAM_RENEWAL_STATE_KEY = 'csboard_steam_renewal';

/** After Steam's page said "signed out": the seller's own doing, asked once a day. */
export const RENEWAL_SIGNED_OUT_RETRY_MS = 24 * 60 * 60 * 1_000;
/** After a page that never answered: Steam was down or slow, not a verdict. */
export const RENEWAL_UNREACHABLE_RETRY_MS = 30 * 60 * 1_000;
/** A login this browser last saw longer ago than this is not a lapsed one. */
export const RENEWAL_WINDOW_MS = 7 * 24 * 60 * 60 * 1_000;

const TAB_ANSWER_TIMEOUT_MS = 20_000;
const TAB_POLL_MS = 400;

/**
 *   renewed      the page is signed in: the round trip has happened
 *   signed-out   the page loaded and nobody is signed in
 *   unreachable  the page never answered
 */
export type RenewalOutcome = 'renewed' | 'signed-out' | 'unreachable';

export interface RenewalState {
  readonly lastAttemptAt: number | null;
  readonly lastOutcome: RenewalOutcome | null;
}

export const NO_RENEWAL_YET: RenewalState = { lastAttemptAt: null, lastOutcome: null };

export function normalizeRenewalState(value: unknown): RenewalState {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return NO_RENEWAL_YET;
  const record = value as Record<string, unknown>;
  const at = record['lastAttemptAt'];
  const outcome = record['lastOutcome'];
  if (typeof at !== 'number' || !Number.isFinite(at) || at <= 0) return NO_RENEWAL_YET;
  if (outcome !== 'renewed' && outcome !== 'signed-out' && outcome !== 'unreachable') {
    return NO_RENEWAL_YET;
  }
  return { lastAttemptAt: at, lastOutcome: outcome };
}

/**
 * Whether a check that just found nobody signed in may open the page.
 *
 * `steamOkAt` is when this browser last saw Steam signed in (the schedule's
 * own stamp). Null means never: a fresh install, or a browser where the seller
 * has not signed in to Steam at all, and a tab there would only show a login
 * form to somebody who has not been told why.
 */
export function mayRenewSteamLogin(input: {
  readonly now: number;
  readonly steamOkAt: number | null;
  readonly state: RenewalState;
}): boolean {
  const { now, steamOkAt, state } = input;
  if (steamOkAt === null || now - steamOkAt > RENEWAL_WINDOW_MS) return false;
  if (state.lastAttemptAt === null) return true;
  // A clock that went backwards must not open a tab on every pass.
  const since = Math.abs(now - state.lastAttemptAt);
  if (state.lastOutcome === 'unreachable') return since >= RENEWAL_UNREACHABLE_RETRY_MS;
  // `signed-out`, and `renewed` too: a renewal the next check still could not
  // see is not worth repeating every three minutes.
  return since >= RENEWAL_SIGNED_OUT_RETRY_MS;
}

/** The browser, as much of it as a renewal touches. */
export interface RenewalTab {
  /** An ordinary window to put the tab in, or null when there is none. */
  readonly findWindow: () => Promise<number | null>;
  readonly open: (windowId: number, url: string) => Promise<number | null>;
  /** Rejects until the page's content script is there to answer. */
  readonly ask: (tabId: number, request: SteamPageCredentialRequest) => Promise<unknown>;
  readonly close: (tabId: number) => Promise<void>;
  readonly now: () => number;
  readonly wait: (ms: number) => Promise<void>;
}

/**
 * Opens the page, asks it, closes it. `onSignedIn` runs while the tab is still
 * open, so the check it makes can borrow the page's own proof of the login.
 *
 * Null when there was no window to open it in: nothing was tried, and nothing
 * is recorded against the next attempt.
 */
export async function renewSteamLoginInTab(
  tab: RenewalTab,
  onSignedIn: () => Promise<void> = async () => {},
): Promise<RenewalOutcome | null> {
  const windowId = await tab.findWindow().catch((): null => null);
  if (windowId === null) return null;
  const tabId = await tab.open(windowId, STEAM_RENEWAL_PAGE).catch((): null => null);
  if (tabId === null) return 'unreachable';
  try {
    const deadline = tab.now() + TAB_ANSWER_TIMEOUT_MS;
    const request: SteamPageCredentialRequest = { type: 'REQUEST_STEAM_PAGE_CREDENTIAL', version: 1 };
    while (tab.now() < deadline) {
      let answer: unknown;
      let answered = false;
      try {
        answer = await tab.ask(tabId, request);
        answered = typeof answer === 'object' && answer !== null && 'credential' in answer;
      } catch {
        // The page is still loading, or still on its way round through the login host.
      }
      if (answered) {
        if (normalizeSteamPageCredentialResponse(answer) === null) return 'signed-out';
        await onSignedIn().catch(() => {});
        return 'renewed';
      }
      await tab.wait(TAB_POLL_MS);
    }
    return 'unreachable';
  } finally {
    await tab.close(tabId).catch(() => {});
  }
}

// ── The browser's side ──────────────────────────────────────────────────────

export async function readRenewalState(): Promise<RenewalState> {
  try {
    const stored = await chrome.storage.local.get(STEAM_RENEWAL_STATE_KEY);
    return normalizeRenewalState(stored?.[STEAM_RENEWAL_STATE_KEY]);
  } catch {
    return NO_RENEWAL_YET;
  }
}

export async function writeRenewalState(state: RenewalState): Promise<void> {
  try {
    await chrome.storage.local.set({ [STEAM_RENEWAL_STATE_KEY]: state });
  } catch {
    // Worst case the page is opened once more than the rules meant.
  }
}

export const browserRenewalTab: RenewalTab = {
  findWindow: async () => {
    const windows = await chrome.windows.getAll({ windowTypes: ['normal'] });
    // Not an incognito window: its cookies are another login altogether.
    const usable = windows.filter((w) => !w.incognito && typeof w.id === 'number');
    const chosen = usable.find((w) => w.focused) ?? usable[0];
    return chosen?.id ?? null;
  },
  open: async (windowId, url) => {
    const tab = await chrome.tabs.create({ windowId, url, active: false });
    return typeof tab.id === 'number' ? tab.id : null;
  },
  ask: (tabId, request) => chrome.tabs.sendMessage(tabId, request),
  close: async (tabId) => {
    await chrome.tabs.remove(tabId);
  },
  now: () => Date.now(),
  wait: (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }),
};
