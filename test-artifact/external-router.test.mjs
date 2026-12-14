import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/*
  The one local key the status probe may read (1.1.26): the stored Steam-login
  verdict, which it reports as a single word. Every other local read, and any
  session read, is still a failure below.
*/
const STEAM_SESSION_KEY = 'csboard_steam_session';

const P2P_SCHEDULE_KEY = 'csboard:p2p:schedule';

function createChromeMock(manifest) {
  const listeners = { external: null, internal: null };
  const effects = { fetches: 0, localReads: 0, steamSessionReads: 0, sessionReads: 0 };
  const noopEvent = { addListener() {} };
  const local = { [STEAM_SESSION_KEY]: { state: 'missing', checkedAt: 1_700_000_000_000 } };
  const storageArea = (kind) => ({
    async get(keys) {
      if (kind !== 'local') {
        effects.sessionReads += 1;
        return {};
      }
      const list = Array.isArray(keys) ? keys : [keys];
      // The worker's own start-up, not the router: from 1.1.42 it reads its
      // pass schedule at the root to keep the alarm and catch up a missed
      // tick. Served as a worker that has just ticked, so no pass runs here,
      // and not counted against the router's storage and network budget.
      if (list.length === 1 && list[0] === P2P_SCHEDULE_KEY) {
        return { [P2P_SCHEDULE_KEY]: { lastTickAt: Date.now(), lastFullAt: Date.now() } };
      }
      if (list.length === 1 && list[0] === STEAM_SESSION_KEY) {
        effects.steamSessionReads += 1;
        return { [STEAM_SESSION_KEY]: local[STEAM_SESSION_KEY] };
      }
      effects.localReads += 1;
      return {};
    },
    async set() {},
    async remove() {},
    async clear() {},
  });

  const chrome = {
    runtime: {
      id: 'artifact-test',
      getManifest: () => manifest,
      getURL: (path) => `chrome-extension://artifact-test/${path}`,
      onMessage: { addListener(listener) { listeners.internal = listener; } },
      onMessageExternal: { addListener(listener) { listeners.external = listener; } },
      onInstalled: noopEvent,
      onStartup: noopEvent,
      lastError: undefined,
    },
    storage: { local: storageArea('local'), session: storageArea('session'), onChanged: noopEvent },
    alarms: { create() {}, onAlarm: noopEvent },
    permissions: { onAdded: noopEvent },
    tabs: { create() {}, query: async () => [], sendMessage: async () => undefined },
  };

  return { chrome, listeners, effects };
}

function dispatch(listener, message, url, id) {
  return new Promise((resolveResponse, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) reject(new Error('external listener did not answer'));
    }, 1_000);
    const sendResponse = (response) => {
      settled = true;
      clearTimeout(timer);
      resolveResponse(response);
    };
    listener(message, { url, ...(id ? { id } : {}) }, sendResponse);
  });
}

test('real bundled service worker exposes only reviewed bounded external messages', async () => {
  const root = resolve(import.meta.dirname, '..');
  const manifest = JSON.parse(await readFile(resolve(root, 'build/manifest.json'), 'utf8'));
  const { chrome, listeners, effects } = createChromeMock(manifest);
  globalThis.chrome = chrome;
  globalThis.fetch = async (...args) => {
    effects.fetches += 1;
    throw new Error(`unexpected external fetch: ${String(args[0])}`);
  };

  await import(`${pathToFileURL(resolve(root, 'build/service-worker.js')).href}?artifact=${Date.now()}`);
  assert.equal(typeof listeners.external, 'function', 'onMessageExternal listener missing');
  assert.deepEqual(manifest.externally_connectable?.matches, [
    'https://csboard.com/*',
    'https://csboard.trade/*',
    'https://csfolder.com/*',
  ]);

  const valid = await dispatch(listeners.external, {
    version: 1,
    type: 'GET_EXTENSION_STATUS',
    requestId: 'artifact_test_1',
    payload: {},
  }, 'https://csboard.com/extension');
  assert.deepEqual(valid, {
    version: 1,
    requestId: 'artifact_test_1',
    ok: true,
    data: {
      installed: true,
      extensionVersion: manifest.version,
      capabilityVersion: 1,
      steamSession: 'missing',
      // This mock has no chrome.permissions.contains: "could not tell".
      steamAccess: null,
    },
  });
  assert.equal(effects.steamSessionReads, 1, 'status read the Steam-login verdict once');

  const denied = [
    { type: 'GET_AUTH_STATUS' },
    { type: 'REFRESH_STEAM_READ_SESSION' },
    { type: 'FETCH_TRADE_HISTORY', data: { maxTrades: 1 } },
    { type: 'FETCH_STEAM_TRADE_OFFERS' },
    { type: 'FETCH_INVENTORY_WITH_PROPERTIES', data: { steamId: '76561198000000000' } },
    { type: 'CREATE_STEAM_TRADE', data: {} },
    { type: 'P2P_CREATE_AND_ANNOTATE', data: {} },
    { type: 'GET_P2P_ELIGIBLE_ASSETS', version: 1 },
    { type: 'PREPARE_P2P_LISTING', version: 1, data: {} },
    { type: 'CONFIRM_P2P_LISTING', version: 1, data: { reviewId: 'external-review' } },
    { type: 'CANCEL_P2P_LISTING_REVIEW', version: 1, data: { reviewId: 'external-review' } },
    // The two commands CSBOARD did gain are exact-shape. Anything carrying a
    // parameter is refused before the handler, so a page cannot smuggle a
    // source list or an identity into a command that takes none.
    { version: 1, type: 'RUN_MANUAL_SYNC', requestId: 'x', payload: {} },
    { version: 1, type: 'RUN_MANUAL_SYNC', requestId: 'x', sources: ['inventory'] },
    { version: 1, type: 'RUN_MANUAL_SYNC' },
    { version: 2, type: 'RUN_MANUAL_SYNC', requestId: 'x' },
    { version: 1, type: 'GET_PORTFOLIO_SYNC_STATUS', requestId: 'x', payload: {} },
    { version: 1, type: 'GET_EXTENSION_STATUS', requestId: 'x', payload: {}, extra: true },
    { version: 1, type: 'GET_EXTENSION_STATUS', requestId: 'x'.repeat(65), payload: {} },
    { version: 1, type: 'GET_EXTENSION_STATUS', requestId: 'x', payload: { nested: true } },
    { version: 1, type: 'GET_EXTENSION_STATUS', requestId: 'x', payload: {}, pad: 'x'.repeat(2_048) },
    // A trade task is named by its id and nothing else (1.1.34). Every shape
    // that carries more, or a task id off the pattern, is refused before any
    // fetch — the assertion on `effects.fetches` below holds it to that.
    { version: 1, type: 'TRADE_TASK_RUN', requestId: 'x', payload: { taskId: 't1' }, extra: true },
    { version: 1, type: 'TRADE_TASK_RUN', requestId: 'x', payload: { taskId: 't1', assetIds: ['1'] } },
    { version: 1, type: 'TRADE_TASK_RUN', requestId: 'x', payload: { taskId: '../t1' } },
    { version: 1, type: 'TRADE_TASK_RUN', requestId: 'x', payload: { taskId: '' } },
    { version: 1, type: 'TRADE_TASK_RUN', requestId: 'x', payload: {} },
    { version: 1, type: 'TRADE_TASK_RUN', requestId: 'x', taskId: 't1' },
    { version: 2, type: 'TRADE_TASK_RUN', requestId: 'x', payload: { taskId: 't1' } },
  ];

  for (const request of denied) {
    const response = await dispatch(listeners.external, request, 'https://csboard.com/extension');
    assert.equal(response?.ok, false, `sensitive message was not rejected: ${request.type}`);
    assert.match(response?.error?.code || '', /INVALID_MESSAGE|UNSUPPORTED_VERSION/);
  }

  const wrongOrigin = await dispatch(listeners.external, {
    version: 1,
    type: 'GET_EXTENSION_STATUS',
    requestId: 'wrong_origin',
    payload: {},
  }, 'https://steamcommunity.com/id/example');
  assert.equal(wrongOrigin?.ok, false);
  assert.equal(wrongOrigin?.error?.code, 'UNAUTHORIZED_ORIGIN');

  // Sync is CSBOARD's, not CSFolder's: the origin lists are separate on
  // purpose and neither site inherits the other's commands.
  for (const type of ['RUN_MANUAL_SYNC', 'GET_PORTFOLIO_SYNC_STATUS']) {
    const csfolderCannotSync = await dispatch(listeners.external, {
      version: 1,
      type,
      requestId: 'wrong_sync_origin',
    }, 'https://csfolder.com/portfolio');
    assert.equal(csfolderCannotSync?.ok, false, `${type} was not origin-pinned`);
    assert.equal(csfolderCannotSync?.error?.code, 'UNAUTHORIZED_ORIGIN');
  }
  // Nor may CSFolder, or anybody else, send a trade task.
  for (const origin of ['https://csfolder.com/portfolio', 'https://steamcommunity.com/id/example']) {
    const foreignTask = await dispatch(listeners.external, {
      version: 1,
      type: 'TRADE_TASK_RUN',
      requestId: 'wrong_task_origin',
      payload: { taskId: 'task_1' },
    }, origin);
    assert.equal(foreignTask?.ok, false, `TRADE_TASK_RUN was not origin-pinned for ${origin}`);
    assert.equal(foreignTask?.error?.code, 'UNAUTHORIZED_ORIGIN');
  }

  const csboardCannotPair = await dispatch(listeners.external, {
    version: 1,
    type: 'PAIR_AND_ENABLE_PORTFOLIO_SYNC',
    requestId: 'wrong_pair_origin',
    code: 'CSF-2345-6789-ABCD-EFGH',
  }, 'https://csboard.com/extension');
  assert.equal(csboardCannotPair?.ok, false);
  assert.equal(csboardCannotPair?.error?.code, 'UNAUTHORIZED_ORIGIN');

  const malformedCsfolderPair = await dispatch(listeners.external, {
    version: 1,
    type: 'PAIR_AND_ENABLE_PORTFOLIO_SYNC',
    requestId: 'malformed_pair',
    code: 'CSF-INVALID',
  }, 'https://csfolder.com/portfolio');
  assert.equal(malformedCsfolderPair?.ok, false);
  assert.equal(malformedCsfolderPair?.error?.code, 'INVALID_MESSAGE');

  const csboardCannotReactivate = await dispatch(listeners.external, {
    version: 1,
    type: 'REACTIVATE_PORTFOLIO_SYNC',
    requestId: 'wrong_reactivate_origin',
  }, 'https://csboard.com/extension');
  assert.equal(csboardCannotReactivate?.ok, false);
  assert.equal(csboardCannotReactivate?.error?.code, 'UNAUTHORIZED_ORIGIN');

  const callerCannotChooseSources = await dispatch(listeners.external, {
    version: 1,
    type: 'REACTIVATE_PORTFOLIO_SYNC',
    requestId: 'reactivate_with_sources',
    sources: ['inventory'],
  }, 'https://csfolder.com/portfolio');
  assert.equal(callerCannotChooseSources?.ok, false);
  assert.equal(callerCannotChooseSources?.error?.code, 'INVALID_MESSAGE');

  assert.equal(typeof listeners.internal, 'function', 'onMessage listener missing');
  // An extension page that is not the popup still cannot drive the popup-only
  // internal commands, even now that the site can trigger a sync of its own.
  const internalNonPopup = await dispatch(listeners.internal, {
    type: 'RUN_MANUAL_SYNC',
    version: 1,
  }, 'chrome-extension://artifact-test/pages/trade-history.html', 'artifact-test');
  assert.deepEqual(internalNonPopup, { error: 'POPUP_ONLY_OPERATION' });

  assert.equal(effects.fetches, 0, 'external status router performed network I/O');
  assert.equal(effects.localReads, 0, 'external status router read local storage beyond the Steam-login verdict');
  // Refused probes (the malformed statuses above) never reach storage at all.
  assert.equal(effects.steamSessionReads, 1, 'a refused status probe read the Steam-login verdict');
  assert.equal(effects.sessionReads, 0, 'external status router read session/credential storage');
});
