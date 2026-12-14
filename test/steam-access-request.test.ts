/*
  REQUEST_STEAM_ACCESS: csboard's page asking, from a click, for Chrome's
  prompt for the optional steampowered.com access (1.1.42).

  The page can cause the prompt and learn the answer. It cannot choose what is
  asked for, and nothing but the two csboard origins may ask.
*/

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  dispatchExternalMessage,
  type ExternalPairAndEnableHandlers,
  type ExternalSyncHandlers,
} from '../src/background/external-router.ts';

const CSBOARD = new Set(['https://csboard.com', 'https://csboard.trade']);
const pairingHandlers: ExternalPairAndEnableHandlers = {
  async isPaired() { return false; },
  async pair() { throw new Error('not here'); },
  async enablePortfolioSync() { throw new Error('not here'); },
  async syncNow() { throw new Error('not here'); },
  async disablePortfolioSync() {},
};

function harness(answer: () => Promise<boolean>) {
  let asked = 0;
  const syncHandlers: ExternalSyncHandlers = {
    async requestManualSync() { return { started: true }; },
    async readSyncStatus() { return { paired: false, syncState: 'idle' }; },
    async sendTradeForOrder() { throw new Error('not here'); },
    async trackTradesNow() { throw new Error('not here'); },
    async requestSteamAccess() { asked += 1; return answer(); },
    async sendTopUpDeal() { throw new Error('not here'); },
    async runTradeTask() { throw new Error('not here'); },
  };
  const dispatch = (message: unknown, origin: string | null = 'https://csboard.com') =>
    dispatchExternalMessage(message, origin, {
      statusAllowedOrigins: CSBOARD,
      pairingAllowedOrigins: new Set(['https://csfolder.com']),
      syncAllowedOrigins: CSBOARD,
      extensionVersion: '1.1.42',
      handlers: pairingHandlers,
      syncHandlers,
    });
  return { dispatch, asked: () => asked };
}

const request = (over: Record<string, unknown> = {}) =>
  ({ version: 1, type: 'REQUEST_STEAM_ACCESS', requestId: 'access_req_01', ...over });

test('csboard asks, and is told what the seller answered', async () => {
  const yes = harness(async () => true);
  assert.deepEqual(await yes.dispatch(request()), { version: 1, requestId: 'access_req_01', ok: true, data: { granted: true } });
  assert.equal(yes.asked(), 1);
  const no = harness(async () => false);
  assert.deepEqual(await no.dispatch(request(), 'https://csboard.trade'), { version: 1, requestId: 'access_req_01', ok: true, data: { granted: false } });
});

test('nobody else may ask, and the pairing site is not csboard', async () => {
  for (const origin of ['https://csfolder.com', 'https://steamcommunity.com', 'https://evil.example', null]) {
    const h = harness(async () => true);
    const answer = await h.dispatch(request(), origin) as { ok: boolean; error?: { code: string } };
    assert.equal(answer.ok, false, String(origin));
    assert.equal(answer.error?.code, 'UNAUTHORIZED_ORIGIN', String(origin));
    assert.equal(h.asked(), 0);
  }
});

test('a message that carries anything is refused before the prompt', async () => {
  for (const bad of [
    request({ payload: {} }),
    request({ origins: ['<all_urls>'] }),
    request({ version: 2 }),
    { version: 1, type: 'REQUEST_STEAM_ACCESS' },
  ]) {
    const h = harness(async () => true);
    const answer = await h.dispatch(bad) as { ok: boolean };
    assert.equal(answer.ok, false);
    assert.equal(h.asked(), 0);
  }
});

test('a prompt Chrome refuses to show leaves one bounded verdict', async () => {
  const h = harness(async () => { throw new Error('This function must be called during a user gesture'); });
  assert.deepEqual(await h.dispatch(request()), { version: 1, requestId: 'access_req_01', ok: false, error: { code: 'SYNC_TRIGGER_FAILED' } });
});

test('what is asked for is fixed in the worker, and asked before anything is awaited', () => {
  const worker = readFileSync(new URL('../src/background/service-worker.ts', import.meta.url), 'utf8');
  // One synchronous call, with what the manifest makes optional (steam-login-cookie.ts, steamAccessToAsk):
  // nothing is awaited before Chrome is asked.
  assert.match(worker, /requestSteamAccess: \(\) => chrome\.permissions\.request\(steamAccessToAsk\(chrome\.runtime\.getManifest\(\)\)\),/);
  const manifest = JSON.parse(readFileSync(new URL('../src/manifest.json', import.meta.url), 'utf8')) as Record<string, unknown>;
  // Optional, as before: a new REQUIRED host disables the extension for everyone until accepted.
  assert.deepEqual(manifest['optional_host_permissions'], ['*://*.steampowered.com/*']);
  assert.ok(!(manifest['host_permissions'] as string[]).includes('*://*.steampowered.com/*'));
});

test('the status probe says whether the access is granted in this browser', async () => {
  const probe = { version: 1, type: 'GET_EXTENSION_STATUS', requestId: 'probe_01', payload: {} };
  const ask = (readSteamAccess?: () => Promise<boolean>) => dispatchExternalMessage(probe, 'https://csboard.com', {
    statusAllowedOrigins: CSBOARD,
    pairingAllowedOrigins: new Set(['https://csfolder.com']),
    syncAllowedOrigins: CSBOARD,
    extensionVersion: '1.1.42',
    handlers: pairingHandlers,
    syncHandlers: {
      async requestManualSync() { return { started: true }; },
      async readSyncStatus() { return { paired: false, syncState: 'idle' }; },
      async sendTradeForOrder() { throw new Error('not here'); },
      async trackTradesNow() {},
      async requestSteamAccess() { return false; },
      async sendTopUpDeal() { throw new Error('not here'); },
      async runTradeTask() { throw new Error('not here'); },
    },
    ...(readSteamAccess ? { readSteamAccess } : {}),
  }) as Promise<{ data: { steamAccess: boolean | null } }>;
  assert.equal((await ask(async () => false)).data.steamAccess, false);
  assert.equal((await ask(async () => true)).data.steamAccess, true);
  // Could not tell: the page offers nothing rather than a button that may be wrong.
  assert.equal((await ask(async () => { throw new Error('no permissions API'); })).data.steamAccess, null);
  assert.equal((await ask()).data.steamAccess, null);
});
