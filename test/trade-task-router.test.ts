/*
  TRADE_TASK_RUN is the page naming a task and nothing else. Pinned here: the
  exact envelope is accepted and answered at once, a second press while the run
  is going says so, and every other shape — an extra key at either level, a
  task id off the pattern, a foreign origin — is refused before the handler.
*/

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  dispatchExternalMessage,
  type ExternalPairAndEnableHandlers,
  type ExternalSyncHandlers,
} from '../src/background/external-router.ts';

const STATUS_ORIGINS = new Set(['https://csboard.com', 'https://csboard.trade']);
const PAIRING_ORIGINS = new Set(['https://csfolder.com']);
const SYNC_ORIGINS = new Set(['https://csboard.com', 'https://csboard.trade']);

const pairingHandlers: ExternalPairAndEnableHandlers = {
  async isPaired() { return false; },
  async pair() { throw new Error('not here'); },
  async enablePortfolioSync() { throw new Error('not here'); },
  async syncNow() { throw new Error('not here'); },
  async disablePortfolioSync() {},
};

function harness(alreadyRunning = false) {
  const runs: string[] = [];
  const syncHandlers: ExternalSyncHandlers = {
    async requestManualSync() { return { started: true }; },
    async readSyncStatus() { return { paired: false, syncState: 'idle' }; },
    async sendTradeForOrder() { throw new Error('not here'); },
    async trackTradesNow() { throw new Error('not here'); },
    async requestSteamAccess() { throw new Error('not here'); },
    async sendTopUpDeal() { throw new Error('not here'); },
    async runTradeTask(taskId: string) {
      runs.push(taskId);
      return { alreadyRunning };
    },
  };
  const dispatch = (message: unknown, origin: string | null = 'https://csboard.com') =>
    dispatchExternalMessage(message, origin, {
      statusAllowedOrigins: STATUS_ORIGINS,
      pairingAllowedOrigins: PAIRING_ORIGINS,
      syncAllowedOrigins: SYNC_ORIGINS,
      extensionVersion: '1.1.34',
      handlers: pairingHandlers,
      syncHandlers,
    });
  return { runs, dispatch };
}

function request(overrides: Record<string, unknown> = {}) {
  return {
    version: 1,
    type: 'TRADE_TASK_RUN',
    requestId: 'task_req_01',
    payload: { taskId: 'task_ABC-123' },
    ...overrides,
  };
}

test('the exact envelope starts a run and is answered at once', async () => {
  const { runs, dispatch } = harness();
  assert.deepEqual(await dispatch(request()), {
    version: 1,
    requestId: 'task_req_01',
    ok: true,
    data: { started: true },
  });
  assert.deepEqual(runs, ['task_ABC-123']);
  // csboard.trade is the same product for RU visitors.
  assert.equal((await dispatch(request(), 'https://csboard.trade'))?.ok, true);
});

test('a run already in flight for the task says so', async () => {
  const { dispatch } = harness(true);
  assert.deepEqual(await dispatch(request()), {
    version: 1,
    requestId: 'task_req_01',
    ok: true,
    data: { started: true, alreadyRunning: true },
  });
});

test('extra keys, a bad task id or a bad payload are refused before the handler', async () => {
  const { runs, dispatch } = harness();
  const refused = [
    request({ extra: true }),
    request({ payload: { taskId: 'task_1', partnerSteamId: '76561198000000001' } }),
    request({ payload: { taskId: 'task_1', assetIds: ['1'] } }),
    request({ payload: {} }),
    request({ payload: { taskId: '' } }),
    request({ payload: { taskId: 'x'.repeat(65) } }),
    request({ payload: { taskId: 'task/../1' } }),
    request({ payload: { taskId: 'task 1' } }),
    request({ payload: { taskId: 42 } }),
    request({ payload: ['task_1'] }),
    request({ payload: null }),
    request({ requestId: 'bad id with spaces' }),
    { version: 1, type: 'TRADE_TASK_RUN', requestId: 'task_req_01', taskId: 'task_1' },
  ];
  for (const message of refused) {
    const response = await dispatch(message);
    assert.equal(response.ok, false, JSON.stringify(message));
    assert.equal((response as { error: { code: string } }).error.code, 'INVALID_MESSAGE', JSON.stringify(message));
  }
  const wrongVersion = await dispatch(request({ version: 2 }));
  assert.equal((wrongVersion as { error: { code: string } }).error.code, 'UNSUPPORTED_VERSION');
  assert.deepEqual(runs, []);
});

test('only the csboard origins may run a task', async () => {
  const { runs, dispatch } = harness();
  for (const origin of ['https://csfolder.com', 'https://steamcommunity.com', 'https://evil.example', null]) {
    const response = await dispatch(request(), origin);
    assert.equal(response.ok, false, String(origin));
    assert.equal((response as { error: { code: string } }).error.code, 'UNAUTHORIZED_ORIGIN', String(origin));
  }
  assert.deepEqual(runs, []);
});

test('a handler that throws leaves one bounded verdict', async () => {
  const throwing = await dispatchExternalMessage(request(), 'https://csboard.com', {
    statusAllowedOrigins: STATUS_ORIGINS,
    pairingAllowedOrigins: PAIRING_ORIGINS,
    syncAllowedOrigins: SYNC_ORIGINS,
    extensionVersion: '1.1.34',
    handlers: pairingHandlers,
    syncHandlers: {
      async requestManualSync() { return { started: true }; },
      async readSyncStatus() { return { paired: false, syncState: 'idle' }; },
      async sendTradeForOrder() { throw new Error('x'); },
      async trackTradesNow() {},
      async requestSteamAccess() { return false; },
      async sendTopUpDeal() { throw new Error('x'); },
      async runTradeTask() { throw new Error('storage path /secret'); },
    },
  });
  assert.deepEqual(throwing, { version: 1, requestId: 'task_req_01', ok: false, error: { code: 'SYNC_TRIGGER_FAILED' } });
});
