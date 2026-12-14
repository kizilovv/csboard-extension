/*
  Steam's CSRF token and the signed-in account, without a page and without the
  `cookies` permission.

  Neither needs `cookies`, which this build may or may not hold (the manifest's
  line since 1.1.48; steam-login-cookie.ts has what it is for). Steam prints
  both values into every page it serves: `g_sessionID` always, and
  `g_steamID` as the SteamID64 when someone is signed in or `false` when nobody
  is. One authenticated GET therefore answers both "may I post?" and "as whom?".

  The second question matters as soon as a send is for a specific account: a
  trade task names the SteamID64 that must send it, and a browser signed into a
  different Steam account would otherwise post the offers from the wrong
  inventory. Note that `g_sessionID` is present for a signed-OUT visitor too,
  so a session id alone never proved a login.
*/

const SESSION_PAGE = 'https://steamcommunity.com/market/';

export interface SteamWebSession {
  readonly sessionId: string;
  /** SteamID64 of the signed-in account, or null when the page says nobody is. */
  readonly steamId: string | null;
}

export async function readSteamWebSession(): Promise<SteamWebSession | null> {
  try {
    const response = await fetch(SESSION_PAGE, { credentials: 'include', cache: 'no-store' });
    if (!response.ok) return null;
    const html = await response.text();
    const sessionId = /g_sessionID\s*=\s*"([^"]+)"/.exec(html)?.[1];
    if (!sessionId) return null;
    const steamId = /g_steamID\s*=\s*"(\d{17})"/.exec(html)?.[1] ?? null;
    return { sessionId, steamId };
  } catch {
    return null;
  }
}
