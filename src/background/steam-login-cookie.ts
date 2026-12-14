/*
  The one place this extension touches `chrome.cookies`, and the one cookie it
  reads: the browser's Steam login on steamcommunity.com, whose value carries
  the token the trade API takes (steam-read-session-provider.ts,
  mintFromLoginCookie, has what is done with it and what is refused).

  Whether the manifest declares `cookies` is the owner's decision, in one of
  three forms, and nothing else in the code depends on which:

    required  `permissions`: every install reads again after the update.
              Chrome lists no warning for `cookies` (its permissions list has
              no «Warning displayed» line for it), and only a permission with
              a warning disables an extension on update. CSFloat has shipped
              it this way since 5.19.4 (29.11.2026).
    optional  `optional_permissions`: an install reads after its seller
              presses «Разрешить» on csboard (REQUEST_STEAM_ACCESS) once.
    absent    nothing here runs; the build reads as 1.1.47 does.

  Until 1.1.48 a note in p2p-trade-send.ts and three tests kept `cookies` out
  of the manifest on the grounds that Chrome shows it as «read your cookies on
  all sites» and disables the extension until re-approved. Neither is so.

  The value is the seller's Steam login. It is returned to the provider and
  nowhere else: not logged, not stored, not put in any message.
*/

import { STEAM_LOGIN_REFRESH_ORIGINS } from '../shared/steam-session-state';

export const STEAM_LOGIN_COOKIE = { url: 'https://steamcommunity.com', name: 'steamLoginSecure' } as const;

type ManifestPermissions = Pick<chrome.runtime.Manifest, 'permissions' | 'optional_permissions'>;

/** How the manifest declares `cookies`. */
export function loginCookieDeclared(manifest: ManifestPermissions): 'required' | 'optional' | 'absent' {
  if ((manifest.permissions ?? []).includes('cookies')) return 'required';
  if ((manifest.optional_permissions ?? []).includes('cookies')) return 'optional';
  return 'absent';
}

/**
 * What «Разрешить» asks Chrome for. With `cookies` optional it is that
 * permission (no warning, so no prompt is expected: the press itself is the
 * consent). Otherwise it is what it has been since 1.1.42: the steampowered.com
 * hosts, through which the worker renews an expired Steam login by itself.
 */
export function steamAccessToAsk(manifest: ManifestPermissions): chrome.permissions.Permissions {
  return loginCookieDeclared(manifest) === 'optional'
    ? { permissions: ['cookies'] }
    : { origins: [...STEAM_LOGIN_REFRESH_ORIGINS] };
}

/** Whether this install may read the login cookie right now. Never throws. */
export async function canReadLoginCookie(): Promise<boolean> {
  try {
    if (loginCookieDeclared(chrome.runtime.getManifest()) === 'absent') return false;
    if (typeof chrome.cookies?.get !== 'function') return false;
    return await chrome.permissions.contains({ permissions: ['cookies'] });
  } catch {
    return false;
  }
}

/** The raw cookie value, or null when the browser has no such cookie. */
export async function readLoginCookie(): Promise<string | null> {
  const cookie = await chrome.cookies.get({ ...STEAM_LOGIN_COOKIE });
  return typeof cookie?.value === 'string' && cookie.value.length > 0 ? cookie.value : null;
}
