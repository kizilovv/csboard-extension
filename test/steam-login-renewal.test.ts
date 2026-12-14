/*
  The Steam login renewing itself (owner, 2026-11-23: signed in to Steam,
  1.1.42 with the steampowered.com access, and still told to log in every day).

  Pinned here: how rarely the background page may be opened, what its three
  answers mean, that the tab is closed whatever happens, and that the tracking
  pass really goes through it before it reports `missing`.
*/

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  NO_RENEWAL_YET,
  RENEWAL_SIGNED_OUT_RETRY_MS,
  RENEWAL_UNREACHABLE_RETRY_MS,
  RENEWAL_WINDOW_MS,
  STEAM_RENEWAL_PAGE,
  mayRenewSteamLogin,
  normalizeRenewalState,
  renewSteamLoginInTab,
  type RenewalTab,
} from '../src/background/steam-login-renewal.ts';

const NOW = Date.parse('2026-11-23T04:25:45.000Z');
const HOUR = 60 * 60 * 1_000;
// Shaped like Steam's: three dot-separated parts, no expiry we can read.
const TOKEN = 'eyJhbGciOiJFZERTQSJ9.eyJzdWIiOiI3NjU2MTE5ODAwMDAwMDAwMSJ9.c2lnbmF0dXJlLWJ5dGVz';
const SIGNED_IN = { credential: { pageAccessToken: TOKEN, pageSteamId: '76561198000000001' } };

test('a login seen yesterday is renewed on the first check that misses it', () => {
  assert.equal(mayRenewSteamLogin({ now: NOW, steamOkAt: NOW - 9 * HOUR, state: NO_RENEWAL_YET }), true);
});

test('a browser that never saw Steam signed in gets no tab', () => {
  assert.equal(mayRenewSteamLogin({ now: NOW, steamOkAt: null, state: NO_RENEWAL_YET }), false);
});

test('a login last seen more than a week ago is gone, not lapsed', () => {
  assert.equal(
    mayRenewSteamLogin({ now: NOW, steamOkAt: NOW - RENEWAL_WINDOW_MS - 1, state: NO_RENEWAL_YET }),
    false,
  );
});

test('after Steam said signed out, the page is opened once a day and no more', () => {
  const state = { lastAttemptAt: NOW - 3 * HOUR, lastOutcome: 'signed-out' as const };
  assert.equal(mayRenewSteamLogin({ now: NOW, steamOkAt: NOW - 12 * HOUR, state }), false);
  const later = NOW - 3 * HOUR + RENEWAL_SIGNED_OUT_RETRY_MS;
  assert.equal(mayRenewSteamLogin({ now: later, steamOkAt: NOW - 12 * HOUR, state }), true);
});

test('a page that never answered is tried again in half an hour, not on the next pass', () => {
  const state = { lastAttemptAt: NOW, lastOutcome: 'unreachable' as const };
  assert.equal(mayRenewSteamLogin({ now: NOW + 3 * 60_000, steamOkAt: NOW - HOUR, state }), false);
  assert.equal(
    mayRenewSteamLogin({ now: NOW + RENEWAL_UNREACHABLE_RETRY_MS, steamOkAt: NOW - HOUR, state }),
    true,
  );
});

test('a renewal the next check still could not see is not repeated every pass', () => {
  const state = { lastAttemptAt: NOW, lastOutcome: 'renewed' as const };
  assert.equal(mayRenewSteamLogin({ now: NOW + 3 * 60_000, steamOkAt: NOW - HOUR, state }), false);
});

test('a clock set backwards does not open a tab on every pass', () => {
  const state = { lastAttemptAt: NOW + 5 * HOUR, lastOutcome: 'signed-out' as const };
  assert.equal(mayRenewSteamLogin({ now: NOW, steamOkAt: NOW - HOUR, state }), false);
});

test('stored state that is not ours reads as no attempt yet', () => {
  assert.deepEqual(normalizeRenewalState(null), NO_RENEWAL_YET);
  assert.deepEqual(normalizeRenewalState({ lastAttemptAt: 'x', lastOutcome: 'renewed' }), NO_RENEWAL_YET);
  assert.deepEqual(normalizeRenewalState({ lastAttemptAt: NOW, lastOutcome: 'maybe' }), NO_RENEWAL_YET);
  assert.deepEqual(
    normalizeRenewalState({ lastAttemptAt: NOW, lastOutcome: 'signed-out' }),
    { lastAttemptAt: NOW, lastOutcome: 'signed-out' },
  );
});

function fakeTab(script: {
  window?: number | null;
  tabId?: number | null;
  answers: Array<unknown | Error>;
}) {
  let clock = NOW;
  const log: string[] = [];
  const tab: RenewalTab = {
    findWindow: async () => (script.window === undefined ? 7 : script.window),
    open: async (windowId, url) => {
      log.push(`open ${windowId} ${url}`);
      return script.tabId === undefined ? 42 : script.tabId;
    },
    ask: async (tabId) => {
      log.push(`ask ${tabId}`);
      const next = script.answers.length > 1 ? script.answers.shift() : script.answers[0];
      if (next instanceof Error) throw next;
      return next;
    },
    close: async (tabId) => {
      log.push(`close ${tabId}`);
    },
    now: () => clock,
    wait: async (ms) => {
      clock += ms;
    },
  };
  return { tab, log };
}

test('a signed-in page is a renewal: the check runs while the tab is open, then it is closed', async () => {
  const loading = new Error('Could not establish connection. Receiving end does not exist.');
  const { tab, log } = fakeTab({ answers: [loading, loading, SIGNED_IN] });
  const outcome = await renewSteamLoginInTab(tab, async () => {
    log.push('check');
  });
  assert.equal(outcome, 'renewed');
  assert.deepEqual(log, [
    `open 7 ${STEAM_RENEWAL_PAGE}`,
    'ask 42',
    'ask 42',
    'ask 42',
    'check',
    'close 42',
  ]);
});

test('a page that loaded with nobody signed in is signed out, and the tab is closed', async () => {
  const { tab, log } = fakeTab({ answers: [{ credential: null }] });
  let checked = false;
  const outcome = await renewSteamLoginInTab(tab, async () => {
    checked = true;
  });
  assert.equal(outcome, 'signed-out');
  assert.equal(checked, false);
  assert.equal(log.at(-1), 'close 42');
});

test('a page that never answers is unreachable after its time is up, and the tab is closed', async () => {
  const { tab, log } = fakeTab({ answers: [new Error('no receiver')] });
  assert.equal(await renewSteamLoginInTab(tab), 'unreachable');
  assert.equal(log.at(-1), 'close 42');
  // Twenty seconds of asking every 400 ms, not for ever.
  assert.equal(log.filter((line) => line === 'ask 42').length, 50);
});

test('a check that throws still leaves the tab closed', async () => {
  const { tab, log } = fakeTab({ answers: [SIGNED_IN] });
  const outcome = await renewSteamLoginInTab(tab, async () => {
    throw new Error('Steam read failed');
  });
  assert.equal(outcome, 'renewed');
  assert.equal(log.at(-1), 'close 42');
});

test('with no ordinary window open nothing is opened at all', async () => {
  const { tab, log } = fakeTab({ window: null, answers: [SIGNED_IN] });
  assert.equal(await renewSteamLoginInTab(tab), null);
  assert.deepEqual(log, []);
});

test('a tab the browser would not create is unreachable, with nothing to close', async () => {
  const { tab, log } = fakeTab({ tabId: null, answers: [SIGNED_IN] });
  assert.equal(await renewSteamLoginInTab(tab), 'unreachable');
  assert.deepEqual(log, [`open 7 ${STEAM_RENEWAL_PAGE}`]);
});

test('the tracking pass goes through the renewal before it reports missing', () => {
  const worker = readFileSync(new URL('../src/background/service-worker.ts', import.meta.url), 'utf8');
  const pass = worker.slice(worker.indexOf('async function performP2PTrackingPass'));
  assert.match(pass.slice(0, 200), /const access = await openSteamForPassRenewing\(\);/);
  const renewing = worker.slice(
    worker.indexOf('async function renewLapsedSteamLogin'),
    worker.indexOf('Record what a check found and put it on the toolbar icon.'),
  );
  // Rules first, the attempt stamped before the tab, the read made while it is open.
  const order = ['mayRenewSteamLogin(', "lastOutcome: 'unreachable'", 'renewSteamLoginInTab(', 'openSteamForPass()'];
  let at = -1;
  for (const mark of order) {
    const next = renewing.indexOf(mark, at + 1);
    assert.ok(next > at, `${mark} is missing or out of order`);
    at = next;
  }
});

test('a signed-in Steam page clears the warning without a waiting period', () => {
  const worker = readFileSync(new URL('../src/background/service-worker.ts', import.meta.url), 'utf8');
  const handler = worker.slice(worker.indexOf("router.on('OFFER_STEAM_PAGE_CREDENTIAL'"));
  const body = handler.slice(0, handler.indexOf('getGatewayDeviceKeys'));
  assert.match(body, /if \(current\.state === 'missing'\) return recheckSteamSession\(\);/);
  assert.doesNotMatch(worker, /STEAM_PAGE_RECHECK_MIN_INTERVAL_MS/);
});

test('the renewal page is a steamcommunity.com page the content script runs on', () => {
  const manifest = JSON.parse(
    readFileSync(new URL('../src/manifest.json', import.meta.url), 'utf8'),
  ) as { content_scripts: Array<{ matches: string[]; js: string[] }> };
  const bridge = manifest.content_scripts.find((entry) =>
    entry.js.some((file) => file.endsWith('page-credential-bridge.ts')));
  assert.ok(bridge);
  assert.deepEqual(bridge.matches, ['https://steamcommunity.com/*']);
  assert.ok(STEAM_RENEWAL_PAGE.startsWith('https://steamcommunity.com/'));
});

test("the worker's Steam page request is CSFloat's, with nothing added", async () => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return new Response('<script>g_steamID = "76561198000000001";</script>', { status: 200 });
  }) as typeof fetch;
  try {
    const { fetchSteamSession, STEAM_PAGE_ACCEPT } = await import('../src/background/steam-session.ts');
    await fetchSteamSession();
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, 'https://steamcommunity.com');
    // No `cache`, no `referrerPolicy`: those put headers on the request that a
    // page load, and CSFloat's request, do not carry.
    assert.deepEqual(calls[0]!.init, {
      credentials: 'include',
      redirect: 'follow',
      headers: { Accept: STEAM_PAGE_ACCEPT },
    });
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('the token mint makes the same bare request', () => {
  const provider = readFileSync(
    new URL('../src/background/steam-read-session-provider.ts', import.meta.url),
    'utf8',
  );
  const from = provider.indexOf('this.fetchImpl(STEAM_TOKEN_PAGE, {');
  assert.ok(from > 0);
  // The options object alone: the note above it names what was removed.
  const mint = provider.slice(from, provider.indexOf('});', from));
  assert.match(mint, /credentials: 'include'/);
  assert.match(mint, /headers: \{ Accept: STEAM_PAGE_ACCEPT \}/);
  assert.doesNotMatch(mint, /cache:/);
  assert.doesNotMatch(mint, /referrerPolicy/);
});
