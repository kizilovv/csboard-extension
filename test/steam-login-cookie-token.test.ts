import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { createSteamReadSessionProvider } from '../src/background/steam-read-session-provider.ts';
import { loginCookieDeclared, steamAccessToAsk } from '../src/background/steam-login-cookie.ts';
import { offersOrPageEndings } from '../src/background/p2p-offers-fallback.ts';
import { failedForWantOfToken } from '../src/shared/steam-no-token.ts';

/*
  1.1.48: the token is the browser's own Steam login, out of the
  `steamLoginSecure` cookie of steamcommunity.com (`<steamid64>||<jwt>`), read
  only when the install holds the `cookies` permission. Steam's store gave the
  last token out on 01.12.2026; CSFloat has read the cookie since 29.11.

  Nothing here is a real login: the JWTs are made up, with a `sub` and an `exp`.
*/

const STEAM_ID = '76561198000000001';
const OTHER_ID = '76561198000000002';
const HOME = 'https://steamcommunity.com/';
const STORE_CONFIG = 'https://store.steampowered.com/pointssummary/ajaxgetasyncconfig';
const NOW = Date.parse('2026-12-02T12:00:00.000Z');

function jwt(over: { sub?: unknown; exp?: unknown } = {}, tag = 'a'): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const claims = { sub: STEAM_ID, exp: Math.floor(NOW / 1000) + 20 * 3600, aud: ['web:community'], ...over };
  return `${part({ typ: 'JWT', alg: 'EdDSA' })}.${part(claims)}.${tag.repeat(40)}`;
}
const cookieOf = (token: string, steamId: string = STEAM_ID) => encodeURIComponent(`${steamId}||${token}`);

function at(url: string, body: string, status = 200, headers: Record<string, string> = {}): Response {
  const response = new Response(body, { status, headers: { 'Content-Type': 'text/html', ...headers } });
  Object.defineProperty(response, 'url', { value: url });
  return response;
}

const reasonOf = (error: unknown) => (error as { safeContext?: Record<string, unknown> }).safeContext?.['reason'];
const contextOf = (error: unknown) => (error as { safeContext?: Record<string, unknown> }).safeContext ?? {};

interface World {
  cookie: string | null;
  available: boolean;
  /** The answer to the community front page. */
  home: () => Response;
  /** The trade API's answer for a token. */
  api: (token: string) => Response;
  now: number;
}

function world(over: Partial<World> = {}) {
  const state: World = {
    cookie: cookieOf(jwt()),
    available: true,
    home: () => at(HOME, '<html></html>', 200, { Date: new Date(NOW).toUTCString() }),
    api: () => new Response(JSON.stringify({ response: { trade_offers_sent: [] } }), { status: 200 }),
    now: NOW,
    ...over,
  };
  const asked: string[] = [];
  const apiTokens: string[] = [];
  let cookieReads = 0;
  const provider = createSteamReadSessionProvider({
    steamId: STEAM_ID,
    now: () => state.now,
    hasStoreAccess: async () => true,
    loginCookie: {
      available: async () => state.available,
      read: async () => { cookieReads += 1; return state.cookie; },
    },
    fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.origin === 'https://api.steampowered.com') {
        // The token travels only here, as the read's own parameter, with no cookies beside it.
        assert.equal(init?.credentials, 'omit', 'the API read carries no cookies');
        const token = url.searchParams.get('access_token') ?? '';
        apiTokens.push(token);
        asked.push(`${url.origin}${url.pathname}`);
        return state.api(token);
      }
      asked.push(url.href);
      if (url.href === HOME) return state.home();
      return at(url.href, '<html></html>');
    }) as typeof fetch,
  });
  return { provider, state, asked, apiTokens, cookieReads: () => cookieReads };
}

test('with the cookie readable the token is the login cookie\'s, and neither the store nor a page token is asked for', async () => {
  const w = world();
  await w.provider.readTradeOffers();
  assert.deepEqual(w.asked, [HOME, 'https://api.steampowered.com/IEconService/GetTradeOffers/v1/']);
  assert.deepEqual(w.apiTokens, [jwt()]);
  assert.equal(w.asked.includes(STORE_CONFIG), false);
  // The next read in the same pass re-uses it: no second page load, no second cookie read.
  await w.provider.readTradeOffers();
  assert.equal(w.asked.filter((url) => url === HOME).length, 1);
  assert.equal(w.cookieReads(), 1);
});

test('the page is loaded before the cookie is read: that load is what lets Steam renew an expired login', async () => {
  const fresh = jwt({}, 'b');
  const w = world({ cookie: cookieOf(jwt({ exp: Math.floor(NOW / 1000) - 60 })) });
  // Steam renews on the load: the cookie holds a new token by the time it is read.
  w.state.home = () => { w.state.cookie = cookieOf(fresh); return at(HOME, '<html></html>', 200, { Date: new Date(NOW).toUTCString() }); };
  await w.provider.readTradeOffers();
  assert.deepEqual(w.apiTokens, [fresh]);
});

test('another account\'s login is refused, by the cookie\'s own id and by the token\'s subject', async () => {
  for (const cookie of [cookieOf(jwt({ sub: OTHER_ID }), OTHER_ID), cookieOf(jwt({ sub: OTHER_ID })), cookieOf(jwt(), OTHER_ID)]) {
    const w = world({ cookie });
    await assert.rejects(w.provider.readTradeOffers(), (error) => {
      assert.equal(reasonOf(error), 'steam-account-mismatch');
      // Not «no token»: the page of that other account is not read either.
      assert.equal(failedForWantOfToken(error), false);
      return true;
    });
    assert.deepEqual(w.apiTokens, [], 'nothing is read with a token that is not this account\'s');
  }
});

test('an expired login is refused by Steam\'s own clock, whatever the seller\'s says', async () => {
  const expSec = Math.floor(NOW / 1000) + 600;
  // Steam says it is 20 minutes later than this browser thinks: the token is dead.
  const late = world({ cookie: cookieOf(jwt({ exp: expSec })) });
  late.state.home = () => at(HOME, '', 200, { Date: new Date(NOW + 20 * 60_000).toUTCString() });
  await assert.rejects(late.provider.readTradeOffers(), (error) => {
    assert.equal(reasonOf(error), 'steam-login-token-expired');
    assert.equal(failedForWantOfToken(error), true);
    return true;
  });
  assert.deepEqual(late.apiTokens, []);
  // The seller's clock a day ahead, Steam's right: the token is alive and is used.
  const ahead = world({ cookie: cookieOf(jwt({ exp: expSec })), now: NOW + 24 * 3600_000 });
  await ahead.provider.readTradeOffers();
  assert.equal(ahead.apiTokens.length, 1);
  // No Date header: this browser's clock is all there is.
  const noDate = world({ cookie: cookieOf(jwt({ exp: Math.floor(NOW / 1000) - 5 })) });
  noDate.state.home = () => at(HOME, '');
  await assert.rejects(noDate.provider.readTradeOffers(), (error) => reasonOf(error) === 'steam-login-token-expired');
});

test('no cookie, or one that is not `<steamid>||<jwt>`, is «no token», said as what it is', async () => {
  const none = world({ cookie: null });
  await assert.rejects(none.provider.readTradeOffers(), (error) => {
    assert.equal(reasonOf(error), 'steam-login-cookie-missing');
    assert.equal(failedForWantOfToken(error), true);
    return true;
  });
  const shapes = [
    'lab',
    `${STEAM_ID}%7C%7C`,
    `${STEAM_ID}%7C%7Cnot-a-jwt-but-long-enough-to-pass-a-length-check`,
    cookieOf(jwt({ sub: 'someone' })),
    cookieOf(jwt({ exp: 'never' })),
    cookieOf(`${jwt()} trailing`),
    `%E0%A4%A${STEAM_ID}`,
  ];
  for (const cookie of shapes) {
    const w = world({ cookie });
    await assert.rejects(w.provider.readTradeOffers(), (error) => {
      assert.equal(reasonOf(error), 'steam-login-cookie-unreadable', cookie.slice(0, 24));
      assert.equal(failedForWantOfToken(error), true);
      return true;
    });
    assert.deepEqual(w.apiTokens, []);
  }
  // A cookie read that throws is no cookie, not a crash.
  const throwing = createSteamReadSessionProvider({
    steamId: STEAM_ID,
    now: () => NOW,
    loginCookie: { available: async () => true, read: async () => { throw new Error('cookies API gone'); } },
    fetchImpl: (async () => at(HOME, '')) as typeof fetch,
  });
  await assert.rejects(throwing.readTradeOffers(), (error) => reasonOf(error) === 'steam-login-cookie-missing');
});

test('Steam failing the page load is a bad minute, not «no token»: its status goes up and nothing else is asked', async () => {
  for (const status of [429, 502]) {
    const w = world();
    w.state.home = () => at(HOME, '', status);
    await assert.rejects(w.provider.readTradeOffers(), (error) => {
      assert.equal(contextOf(error)['status'], status);
      assert.equal(failedForWantOfToken(error), false);
      return true;
    });
    assert.equal(w.cookieReads(), 0, 'the cookie is not read after a failed load');
    assert.deepEqual(w.apiTokens, []);
  }
});

/*
  An expired login is renewed through login.steampowered.com, and an install
  without the optional steampowered.com access cannot follow the page load
  there: the load fails outright. The cookie is read all the same.
*/
test('a page load that does not complete does not hide a login that is alive, and an expired one is said to be that', async () => {
  const alive = world();
  alive.state.home = () => { throw new TypeError('Failed to fetch'); };
  await alive.provider.readTradeOffers();
  assert.deepEqual(alive.apiTokens, [jwt()]);

  const expired = world({ cookie: cookieOf(jwt({ exp: Math.floor(NOW / 1000) - 3600 })) });
  expired.state.home = () => { throw new TypeError('Failed to fetch'); };
  await assert.rejects(expired.provider.readTradeOffers(), (error) => {
    assert.equal(reasonOf(error), 'steam-login-token-expired');
    assert.equal(failedForWantOfToken(error), true);
    return true;
  });
  assert.deepEqual(expired.apiTokens, []);
});

test('«no token» is remembered for a minute: one page load a pass, not one per read', async () => {
  const w = world({ cookie: null });
  for (let i = 0; i < 6; i += 1) await assert.rejects(w.provider.readTradeOffers(), /INVALID_PAYLOAD/);
  assert.equal(w.asked.filter((url) => url === HOME).length, 1);
  w.state.now += 61_000;
  w.state.cookie = cookieOf(jwt());
  await w.provider.readTradeOffers();
  assert.equal(w.apiTokens.length, 1);
});

/*
  Nobody has seen Steam take this token for the trade API since 01.12 (it
  could be checked only by putting a real login into a request). If Steam does
  not, 1.1.48 must not be worse than 1.1.47: the refusal is «no token», the
  endings are read from the page, and Steam is not asked a dozen times a pass.
*/
test('Steam refusing the token twice is «no token»: the page is read instead, and the refusal is remembered', async () => {
  const w = world();
  w.state.api = () => new Response('', { status: 403 });
  let refusal: unknown;
  await assert.rejects(w.provider.readTradeOffers(), (error) => { refusal = error; return true; });
  assert.equal(reasonOf(refusal), 'steam-token-refused');
  assert.equal(contextOf(refusal)['status'], 403);
  assert.equal(failedForWantOfToken(refusal), true);
  assert.equal(w.apiTokens.length, 2, 'asked once, and once more on the retry');

  // The rest of the pass: the same answer, with no request at all.
  const before = w.asked.length;
  for (let i = 0; i < 8; i += 1) await assert.rejects(w.provider.readRecentTrades(1), (error) => reasonOf(error) === 'steam-token-refused');
  assert.equal(w.asked.length, before);

  // And the pass reads how the offers ended from the page.
  const read = await offersOrPageEndings(
    () => w.provider.readTradeOffers(),
    async () => [{ offerId: '1', state: 3, partnerAccountId: null }],
    (ending) => ending.offerId,
  );
  assert.deepEqual(read, { offers: ['1'], via: 'page' });

  // A minute on Steam is asked again, and a token it takes is used.
  w.state.now += 61_000;
  w.state.api = () => new Response(JSON.stringify({ response: {} }), { status: 200 });
  await w.provider.readTradeOffers();
});

/*
  Inventory can be refused where offers are read: a 403 on one method must not
  take the token away from the others. Only the offers read decides «Steam
  does not read offers with this token».
*/
test('inventory or history refused is that read failing: the offers read keeps its token, however often', async () => {
  const w = world();
  let refuse = (url: string) => url.includes('GetInventoryItemsWithDescriptions');
  const provider = createSteamReadSessionProvider({
    steamId: STEAM_ID,
    now: () => w.state.now,
    loginCookie: { available: async () => true, read: async () => w.state.cookie },
    fetchImpl: (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === HOME) return w.state.home();
      w.asked.push(url.split('?')[0]!);
      if (refuse(url)) return new Response('', { status: 403 });
      return new Response(JSON.stringify({ response: {} }), { status: 200 });
    }) as typeof fetch,
  });
  await provider.readTradeOffers();
  const failedRead = (error: unknown) => {
    assert.equal(reasonOf(error), 'steam-read-failed');
    assert.equal(contextOf(error)['status'], 403);
    assert.equal(failedForWantOfToken(error), false);
    return true;
  };
  // The portfolio sync's own pair, at once, and again, with no offers read in between.
  for (let round = 0; round < 3; round += 1) {
    const pair = await Promise.allSettled([provider.readInventoryContext('2'), provider.readInventoryContext('16')]);
    for (const one of pair) {
      assert.equal(one.status, 'rejected');
      if (one.status === 'rejected') failedRead(one.reason);
    }
  }
  const before = w.asked.length;
  await provider.readTradeOffers();
  assert.equal(w.asked.length - before, 1, 'the offers read asks Steam once and is answered');
  // The same for the history read.
  refuse = (url) => url.includes('GetTradeHistory');
  await assert.rejects(provider.readRecentTrades(1), failedRead);
  await assert.rejects(provider.readRecentTrades(1), failedRead);
  await provider.readTradeOffers();
  // The offers read refused is the one that is «no token», at once, and remembered.
  refuse = () => true;
  const viaPage = () => offersOrPageEndings(() => provider.readTradeOffers(), async () => [{ offerId: '1', state: 3, partnerAccountId: null }], (ending) => ending.offerId);
  const asked = w.asked.length;
  assert.deepEqual(await viaPage(), { offers: ['1'], via: 'page' });
  assert.equal(w.asked.length - asked, 2, 'asked, and once more on the retry');
  assert.deepEqual(await viaPage(), { offers: ['1'], via: 'page' });
  await assert.rejects(provider.readInventoryContext('2'), (error) => reasonOf(error) === 'steam-token-refused');
  assert.equal(w.asked.length - asked, 2, 'and for a minute nobody asks Steam again');
});

test('a mint under way when the session is let go does not put its token back', async () => {
  const w = world();
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let cookieReads = 0;
  const provider = createSteamReadSessionProvider({
    steamId: STEAM_ID,
    now: () => w.state.now,
    loginCookie: { available: async () => true, read: async () => { cookieReads += 1; if (cookieReads === 1) await held; return w.state.cookie; } },
    fetchImpl: (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === HOME) return w.state.home();
      w.apiTokens.push(new URL(url).searchParams.get('access_token') ?? '');
      return new Response(JSON.stringify({ response: {} }), { status: 200 });
    }) as typeof fetch,
  });
  const first = provider.readTradeOffers();
  await new Promise((resolve) => setTimeout(resolve, 5));
  // The `cookies` permission is taken back while the cookie is being read.
  provider.forgetSession();
  release();
  await assert.rejects(first, (error) => reasonOf(error) === 'steam-session-unavailable');
  assert.deepEqual(w.apiTokens, [], 'the token of the session let go was not used');
  assert.equal(provider.hasUsableAccessToken(), false, 'nor kept');
  // And nothing was remembered against the new session: the next read asks at once.
  await provider.readTradeOffers();
  assert.equal(w.apiTokens.length, 1);
});

test('one refusal that does not repeat is Steam\'s hiccup: the retry reads, and nothing is remembered', async () => {
  const w = world();
  let calls = 0;
  w.state.api = () => (calls++ === 0 ? new Response('', { status: 401 }) : new Response(JSON.stringify({ response: {} }), { status: 200 }));
  await w.provider.readTradeOffers();
  await w.provider.readTradeOffers();
  assert.equal(w.apiTokens.length, 3);
});

test('a 429 or a 502 from the trade API is still «Steam failed one request», never «no token»', async () => {
  for (const status of [429, 502]) {
    const w = world();
    w.state.api = () => new Response('', { status });
    await assert.rejects(w.provider.readTradeOffers(), (error) => {
      assert.equal(reasonOf(error), 'steam-read-failed');
      assert.equal(failedForWantOfToken(error), false);
      return true;
    });
  }
});

test('without the permission nothing changes: the cookie is never read and the 1.1.47 sources are asked', async () => {
  const w = world({ available: false });
  await assert.rejects(w.provider.readTradeOffers(), /INVALID_PAYLOAD/);
  assert.equal(w.cookieReads(), 0);
  assert.equal(w.asked.includes(STORE_CONFIG), true, 'the store is asked, as in 1.1.47');
  // A provider that was given no cookie reader at all behaves the same.
  const asked: string[] = [];
  const bare = createSteamReadSessionProvider({
    steamId: STEAM_ID,
    fetchImpl: (async (input: RequestInfo | URL) => { asked.push(String(input)); return at(String(input), '<html></html>'); }) as typeof fetch,
  });
  await assert.rejects(bare.readTradeOffers(), /INVALID_PAYLOAD/);
  assert.equal(asked.includes(STORE_CONFIG), true);
});

// ── the manifest's one line, and what «Разрешить» asks for ──────────────────

test('how the manifest declares `cookies` decides what is asked on a press, and nothing else', () => {
  assert.equal(loginCookieDeclared({ permissions: ['storage', 'cookies'] }), 'required');
  assert.equal(loginCookieDeclared({ permissions: ['storage'], optional_permissions: ['cookies'] }), 'optional');
  assert.equal(loginCookieDeclared({ permissions: ['storage'] }), 'absent');
  assert.equal(loginCookieDeclared({}), 'absent');
  assert.deepEqual(steamAccessToAsk({ optional_permissions: ['cookies'] }), { permissions: ['cookies'] });
  // Required or absent: the press asks for what it always did, the hosts the login is renewed through.
  assert.deepEqual(steamAccessToAsk({ permissions: ['cookies'] }), { origins: ['*://*.steampowered.com/*'] });
  assert.deepEqual(steamAccessToAsk({}), { origins: ['*://*.steampowered.com/*'] });
});

test('the manifest declares `cookies` at most once, and holds the host whose cookie is read', () => {
  const manifest = JSON.parse(readFileSync(new URL('../src/manifest.json', import.meta.url), 'utf8')) as {
    permissions?: string[]; optional_permissions?: string[]; host_permissions?: string[];
  };
  const required = (manifest.permissions ?? []).includes('cookies');
  const optional = (manifest.optional_permissions ?? []).includes('cookies');
  assert.equal(required && optional, false, 'required or optional, not both');
  // chrome.cookies returns only the cookies of hosts the extension holds.
  assert.equal(manifest.host_permissions?.includes('*://steamcommunity.com/*'), true);
});

/*
  `cookies` lets an extension read every cookie of every host it holds. This
  one reads exactly one, in one file: a second use anywhere is a decision
  somebody has to make on purpose, so it fails here first.
*/
test('chrome.cookies is used in one file, for one cookie of one host', () => {
  const root = new URL('../src/', import.meta.url).pathname;
  const users: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) { walk(path); continue; }
      if (!/\.(ts|tsx|js)$/.test(name)) continue;
      const code = readFileSync(path, 'utf8').replace(/\/\*[\s\S]*?\*\/|^\s*\/\/[^\n]*/gm, '');
      // Plain, bracketed or destructured: any way of reaching the API counts.
      if (/(?:chrome|browser)\s*(?:\?\.|\.)\s*cookies\b|(?:chrome|browser)\s*\[\s*['"`]cookies|\bcookies\b[^;\n]*\}\s*=\s*(?:chrome|browser)\b/.test(code)) users.push(path.slice(root.length));
    }
  };
  walk(root);
  assert.deepEqual(users, ['background/steam-login-cookie.ts']);
  const code = readFileSync(join(root, 'background/steam-login-cookie.ts'), 'utf8').replace(/\/\*[\s\S]*?\*\/|^\s*\/\/[^\n]*/gm, '');
  assert.equal((code.match(/chrome\.cookies\.\w+/g) ?? []).join(','), 'chrome.cookies.get', 'read only, one call');
  assert.match(code, /url: 'https:\/\/steamcommunity\.com', name: 'steamLoginSecure'/);
  assert.doesNotMatch(code, /console\.|logger\.|storage\./, 'the value is neither logged nor stored');
  // Nor where the token then lives: the provider has no log line and no storage call of its own.
  const provider = readFileSync(join(root, 'background/steam-read-session-provider.ts'), 'utf8').replace(/\/\*[\s\S]*?\*\/|^\s*\/\/[^\n]*/gm, '');
  assert.doesNotMatch(provider, /console\.|logger\.|chrome\.storage|localStorage|sessionStorage/, 'the provider neither logs nor stores');
});
