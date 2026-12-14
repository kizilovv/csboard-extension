import { createLogger } from '../shared/logger';
import { Fail, Ok, type Result } from '../shared/result';

const logger = createLogger('steam-session');

export const STEAM_HOME_URL = 'https://steamcommunity.com';

/*
  CSFloat's exact request. Steam renews an expired login only for what looks
  like a browser page load — this Accept — by redirecting it through
  login.steampowered.com and back, so the redirect has to be followed. With the
  optional *.steampowered.com access (STEAM_LOGIN_REFRESH_ORIGINS) that hop
  works from the worker and the seller never opens a Steam tab; without it the
  hop fails exactly as `redirect: 'error'` used to.
*/
export const STEAM_PAGE_ACCEPT =
  'text/html,application/xhtml+xml,application/xml;q=0.9;q=0.8,application/signed-exchange;v=b3;q=0.7';

export interface SteamSessionInfo {
  readonly isLoggedIn: boolean;
  readonly steamId?: string;
}

/**
 * Reads the active Steam account from the authenticated community page.
 * It extracts only the account id required for account-binding checks; no
 * session credential is returned, stored, logged, or uploaded.
 */
export async function fetchSteamSession(): Promise<Result<SteamSessionInfo>> {
  try {
    /*
      CSFloat's request and nothing added to it (their `access_token.ts`:
      credentials, this Accept, the default redirect). Until 1.1.43 this also
      said `cache: 'no-store'`, which makes the browser send `Cache-Control:
      no-cache` and `Pragma: no-cache` — two headers their request does not
      carry, on the one request whose whole point is to look to Steam like the
      page load it renews a login on. Whether those headers are what stopped
      the renewal was not established; the owner's login lapsed daily with
      them (2026-11-23) and CSFloat's users are not asked to log in. Nothing is
      lost by dropping them: Steam answers this page `Cache-Control: no-cache`
      with no validator, so the browser fetches it afresh every time anyway.
    */
    const response = await fetch(STEAM_HOME_URL, {
      credentials: 'include',
      redirect: 'follow',
      headers: {
        Accept: STEAM_PAGE_ACCEPT,
      },
    });
    if (!response.ok) {
      return Fail(`Steam returned HTTP ${response.status}`, 'API_ERROR', response.status >= 500);
    }
    // Wherever the redirects went, the page we read must be Steam's own.
    if (response.url && new URL(response.url).origin !== STEAM_HOME_URL) {
      return Fail('Steam session check left steamcommunity.com', 'API_ERROR', true);
    }

    const html = await response.text();
    const steamId = html.match(/g_steamID\s*=\s*"(\d+)"/)?.[1];
    const result: SteamSessionInfo = {
      isLoggedIn: typeof steamId === 'string',
      ...(steamId ? { steamId } : {}),
    };
    logger.debug('Steam account session checked', {
      isLoggedIn: result.isLoggedIn,
    });
    return Ok(result);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Steam session request failed';
    logger.warn('Steam account session check failed', { error: message });
    return Fail(message, 'NETWORK_ERROR', true);
  }
}
