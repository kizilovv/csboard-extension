/*
  «There is no token to read with», as opposed to «Steam failed one request».

  The same question is asked in two places and must get one answer: the
  provider, which stops asking Steam for a token for a minute after it was
  told there is none, and the P2P pass, which then reads offer endings from
  Steam's own page (background/p2p-offers-fallback.ts).

  These reasons mean it: the store gave no token (since 01.12.2026 it gives
  none to anybody), the store access is not granted, the store is signed out;
  and, for an install that reads the browser's Steam login cookie (1.1.48),
  the cookie is not there, is not in the shape known, or holds a login that
  expired and that Steam did not renew.

  A reason that carries an HTTP `status` is none of them, whatever its name: a
  429 or a 502 from the store or from the community page is thrown as
  `steam-session-unavailable` too, and that is Steam having a bad minute. The
  next pass reads properly; answering it with one more page request to the
  same throttled address would only deepen the throttle.

  One reason is «no token» WITH its status: `steam-token-refused`, the trade
  API answering 401 or 403 to the OFFERS read twice, the retry included. That
  is not a bad minute. It is Steam not reading offers with the token this
  install has, and the page is then the only way left to learn how an offer
  ended. A 401 or 403 on another read (inventory, history) stays
  `steam-read-failed`: that read failed, and nothing follows from it here.
*/

import { GatewayPayloadError } from './gateway-dto';

const NO_TOKEN_REASONS: ReadonlySet<string> = new Set([
  'steam-store-config-unreadable',
  'steam-store-access-missing',
  'steam-session-unavailable',
  'steam-login-cookie-missing',
  'steam-login-cookie-unreadable',
  'steam-login-token-expired',
]);

/** See the last paragraph of the note above. */
export const STEAM_TOKEN_REFUSED = 'steam-token-refused';

export function failedForWantOfToken(error: unknown): boolean {
  if (!(error instanceof GatewayPayloadError)) return false;
  const reason = error.safeContext['reason'];
  if (reason === STEAM_TOKEN_REFUSED) return true;
  if (typeof reason !== 'string' || !NO_TOKEN_REASONS.has(reason)) return false;
  return !('status' in error.safeContext);
}
