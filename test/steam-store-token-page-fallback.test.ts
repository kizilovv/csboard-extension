/*
  1.1.47: when the store has no token to give, the community page is tried.

  01.12.2026, 23:18 UTC: Steam's store stopped answering the token request (the
  endpoint returns its front page). Every 1.1.46 install failed with
  `steam-store-config-unreadable`. The five installs still on 1.1.33, which
  never ask the store and read the token off the community front page, went on
  reading: for their accounts that page still prints it. 1.1.46 looked at that
  page only when it had no store access at all.

  Pinned here: the page is tried after a store that gave no token, its token is
  used when it is there, and when it is not the STORE's reason is what csboard
  hears. A token the store did give and this account may not use is not a
  reason to look elsewhere.
*/

import assert from 'node:assert/strict';
import test from 'node:test';

import { createSteamReadSessionProvider } from '../src/background/steam-read-session-provider.ts';
import { failedForWantOfToken } from '../src/shared/steam-no-token.ts';

const STEAM_ID = '76561198000000000';
const STORE_CONFIG_URL = 'https://store.steampowered.com/pointssummary/ajaxgetasyncconfig';
const STORE_HOME_URL = 'https://store.steampowered.com/';
const LOGIN_REFRESH_URL = 'https://login.steampowered.com/jwt/ajaxrefresh';
const COMMUNITY_HOME_URL = 'https://steamcommunity.com/';
const EMPTY_HISTORY = JSON.stringify({ response: { trades: [], descriptions: [], more: false, total_trades: 0 } });

function steamJwt(tag: string, steamId: string = STEAM_ID): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${part({ typ: 'JWT', alg: 'EdDSA' })}.${part({ sub: steamId, exp: 4_000_000_000 })}.${tag.repeat(40)}`;
}

function at(url: string, body: string, status = 200, type = 'text/html'): Response {
  const response = new Response(body, { status, headers: { 'Content-Type': type } });
  Object.defineProperty(response, 'url', { value: url });
  return response;
}

const reasonOf = (error: unknown) => (error as { safeContext?: Record<string, unknown> }).safeContext?.['reason'];

/** The store as it answers since 01.12.2026: the token endpoint returns the front page. */
function storeWithoutToken(url: string): Response | null {
  if (url === STORE_CONFIG_URL) return at(STORE_HOME_URL, '<!DOCTYPE html><html><body>Steam Store</body></html>');
  if (url === LOGIN_REFRESH_URL) return at(url, '', 404);
  if (url === STORE_HOME_URL) return at(url, '<!DOCTYPE html><html></html>');
  return null;
}

function communityPage(token: string | null, steamId: string = STEAM_ID): Response {
  return at(
    COMMUNITY_HOME_URL,
    `<script>var g_steamID = "${steamId}";</script>` +
    (token ? `<div id="application_config" data-loyalty_webapi_token="&quot;${token}&quot;"></div>` : '<div id="application_config"></div>'),
  );
}

function provider(answer: (url: string) => Response | null) {
  const asked: string[] = [];
  const sentTokens: string[] = [];
  const p = createSteamReadSessionProvider({
    steamId: STEAM_ID,
    hasStoreAccess: async () => true,
    fetchImpl: (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('https://api.steampowered.com/')) {
        sentTokens.push(new URL(url).searchParams.get('access_token') ?? '');
        return new Response(EMPTY_HISTORY, { status: 200 });
      }
      asked.push(url);
      const response = answer(url);
      if (!response) throw new Error(`unexpected request: ${url}`);
      return response;
    }) as typeof fetch,
  });
  return { provider: p, asked, sentTokens };
}

test('the store answers its front page: the community page\'s token is used, where the page has one', async () => {
  const token = steamJwt('c');
  const { provider: p, asked, sentTokens } = provider((url) => storeWithoutToken(url) ?? (url === COMMUNITY_HOME_URL ? communityPage(token) : null));
  await p.readRecentTrades(1);
  assert.deepEqual(sentTokens, [token]);
  // The store first, always: the page is the fallback, not the source.
  assert.equal(asked[0], STORE_CONFIG_URL);
  assert.equal(asked[asked.length - 1], COMMUNITY_HOME_URL);
});

test('neither has a token: csboard hears the store\'s reason, not «access missing»', async () => {
  const { provider: p, asked } = provider((url) => storeWithoutToken(url) ?? (url === COMMUNITY_HOME_URL ? communityPage(null) : null));
  await assert.rejects(p.readRecentTrades(1), (error) => {
    assert.equal(reasonOf(error), 'steam-store-config-unreadable');
    return true;
  });
  assert.equal(asked.includes(COMMUNITY_HOME_URL), true, 'the page was tried');
});

test('the store signed out and not renewable: the page is tried too, and its token used', async () => {
  const token = steamJwt('s');
  const { provider: p, sentTokens } = provider((url) => {
    if (url === STORE_CONFIG_URL) return at(url, JSON.stringify({ success: 1, data: [] }), 200, 'application/json');
    if (url === LOGIN_REFRESH_URL) return at(url, '', 404);
    if (url === STORE_HOME_URL) return at(url, '<html></html>');
    return url === COMMUNITY_HOME_URL ? communityPage(token) : null;
  });
  await p.readRecentTrades(1);
  assert.deepEqual(sentTokens, [token]);
});

test('a token the store gave for another account is refused, and nothing else is asked for one', async () => {
  const other = steamJwt('o', '76561198000000009');
  const { provider: p, asked } = provider((url) => (
    url === STORE_CONFIG_URL ? at(url, JSON.stringify({ success: 1, data: { webapi_token: other } }), 200, 'application/json') : null
  ));
  await assert.rejects(p.readRecentTrades(1), (error) => {
    assert.equal(reasonOf(error), 'steam-account-mismatch');
    return true;
  });
  assert.equal(asked.includes(COMMUNITY_HOME_URL), false, 'the community page must not be asked');
});

test('the community page open on another account: that is what is reported', async () => {
  const { provider: p } = provider((url) => storeWithoutToken(url) ?? (url === COMMUNITY_HOME_URL ? communityPage(steamJwt('x'), '76561198000000009') : null));
  await assert.rejects(p.readRecentTrades(1), (error) => {
    assert.equal(reasonOf(error), 'steam-account-mismatch');
    return true;
  });
});

test('a store that gives its token is the only thing asked, as before', async () => {
  const token = steamJwt('t');
  const { provider: p, asked, sentTokens } = provider((url) => (
    url === STORE_CONFIG_URL ? at(url, JSON.stringify({ success: 1, data: { webapi_token: token } }), 200, 'application/json') : null
  ));
  await p.readRecentTrades(1);
  assert.deepEqual(asked, [STORE_CONFIG_URL]);
  assert.deepEqual(sentTokens, [token]);
});

test('the store answering 429 or 502 is not «the store has no token»: the community page is not asked', async () => {
  for (const status of [429, 502]) {
    const { provider: p, asked } = provider((url) => (url === STORE_CONFIG_URL ? at(url, '', status) : null));
    await assert.rejects(p.readRecentTrades(1), (error) => {
      assert.equal(reasonOf(error), 'steam-session-unavailable');
      return true;
    });
    assert.deepEqual(asked, [STORE_CONFIG_URL], `status ${status}`);
  }
});

test('a community page whose token names another account, with no account id printed, is not used', async () => {
  const foreign = steamJwt('f', '76561198000000009');
  const page = at(COMMUNITY_HOME_URL, `<div id="application_config" data-loyalty_webapi_token="&quot;${foreign}&quot;"></div>`);
  const { provider: p, sentTokens } = provider((url) => storeWithoutToken(url) ?? (url === COMMUNITY_HOME_URL ? page : null));
  await assert.rejects(p.readRecentTrades(1), (error) => {
    assert.equal(reasonOf(error), 'steam-store-config-unreadable');
    return true;
  });
  assert.deepEqual(sentTokens, []);
});

/*
  A pass makes a dozen token reads. Told once that there is no token, the
  provider answers the rest of the pass from memory: one store request and one
  community page, not ten of each.
*/
test('«no token» is asked of Steam once a minute, not once a read', async () => {
  let now = 2_000_000_000_000;
  const asked: string[] = [];
  const p = createSteamReadSessionProvider({
    steamId: STEAM_ID,
    now: () => now,
    hasStoreAccess: async () => true,
    fetchImpl: (async (input: RequestInfo | URL) => {
      const url = String(input);
      asked.push(url);
      return storeWithoutToken(url) ?? communityPage(null);
    }) as typeof fetch,
  });
  const fails = async () => assert.rejects(p.readRecentTrades(1), (error) => {
    assert.equal(reasonOf(error), 'steam-store-config-unreadable');
    return true;
  });
  await fails();
  const firstCost = asked.length;
  assert.equal(asked.filter((url) => url === STORE_CONFIG_URL).length >= 1, true, 'the store was asked');
  for (let read = 0; read < 9; read += 1) {
    now += 2_000;
    await fails();
  }
  assert.equal(asked.length, firstCost, 'nine more reads in the same pass cost no request');
  // The next pass, three minutes on, asks afresh.
  now += 3 * 60_000;
  await fails();
  assert.equal(asked.length > firstCost, true, 'the next pass asked Steam again');
  // And a token offered by a Steam page in the meantime is used at once.
  const fresh = steamJwt('n');
  p.offerAccessToken(fresh, STEAM_ID);
  assert.equal(p.hasUsableAccessToken?.(), true);
});

test('Steam failing the token request once is not remembered: the next read asks again', async () => {
  let storeStatus = 502;
  const token = steamJwt('r');
  const { provider: p, sentTokens } = provider((url) => {
    if (url !== STORE_CONFIG_URL) return null;
    return storeStatus === 200
      ? at(url, JSON.stringify({ success: 1, data: { webapi_token: token } }), 200, 'application/json')
      : at(url, '', storeStatus);
  });
  await assert.rejects(p.readRecentTrades(1), /INVALID_PAYLOAD/);
  storeStatus = 200;
  await p.readRecentTrades(1);
  assert.deepEqual(sentTokens, [token]);
});

test('the community page itself answering 429 or 502 is reported as that, with its status', async () => {
  for (const status of [429, 502]) {
    const { provider: p } = provider((url) => storeWithoutToken(url) ?? (url === COMMUNITY_HOME_URL ? at(url, '', status) : null));
    await assert.rejects(p.readRecentTrades(1), (error) => {
      const context = (error as { safeContext?: Record<string, unknown> }).safeContext ?? {};
      // Status-bearing, so it is not «no token»: the offers page is not asked of the same throttled address.
      assert.equal(context['status'], status);
      assert.equal(failedForWantOfToken(error), false);
      return true;
    });
  }
});

test('a clock that steps back does not make «no token» last', async () => {
  let now = 2_000_000_000_000;
  const asked: string[] = [];
  const p = createSteamReadSessionProvider({
    steamId: STEAM_ID,
    now: () => now,
    hasStoreAccess: async () => true,
    fetchImpl: (async (input: RequestInfo | URL) => {
      const url = String(input);
      asked.push(url);
      return storeWithoutToken(url) ?? communityPage(null);
    }) as typeof fetch,
  });
  await assert.rejects(p.readRecentTrades(1), /INVALID_PAYLOAD/);
  const firstCost = asked.length;
  now -= 60 * 60_000;
  await assert.rejects(p.readRecentTrades(1), /INVALID_PAYLOAD/);
  assert.equal(asked.length > firstCost, true, 'Steam was asked again after the clock went back');
});
