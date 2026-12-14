/*
  The trade-task run: fetch the task, check who is signed into Steam, send the
  offers one by one and report each to csboard. Pinned here: the happy path,
  the wrong account (nothing posted), a trade link that points at somebody
  else, a rate limit that stops the batch without failing the rest, the
  duplicate guard, and one run per task.
*/

import assert from 'node:assert/strict';
import test, { before, beforeEach } from 'node:test';

const SENDER = '76561198000000100';
const STEAM_BASE = 76561197960265728n;

const local: Record<string, unknown> = {};
const alarms: Array<{ name: string; periodInMinutes?: number }> = [];

(globalThis as Record<string, unknown>)['chrome'] = {
  storage: {
    local: {
      get: async (keys: string | string[]) => {
        const out: Record<string, unknown> = {};
        for (const key of Array.isArray(keys) ? keys : [keys]) if (key in local) out[key] = local[key];
        return out;
      },
      set: async (values: Record<string, unknown>) => { Object.assign(local, values); },
      remove: async () => {},
    },
  },
  runtime: { id: 'task-test', getManifest: () => ({ version: '0.0.0-test' }), getPlatformInfo: async () => ({}) },
  alarms: { create: (name: string, info: { periodInMinutes?: number }) => { alarms.push({ name, ...info }); } },
};

interface Posted { partner: string; offer: { me: { assets: Array<{ assetid: string }> }; them: { assets: Array<{ assetid: string }> } } }

let task: unknown = null;
let taskGate: Promise<void> | null = null;
let signedInAs: string | null = SENDER;
let steamAnswers: Array<{ status: number; body: unknown }> = [];
const posted: Posted[] = [];
const sentReports: Array<Record<string, unknown>> = [];
const failedReports: Array<Record<string, unknown>> = [];

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
  const url = String(input);
  if (url === 'https://steamcommunity.com/market/') {
    const steamId = signedInAs ? `"${signedInAs}"` : 'false';
    return new Response(`<script>g_sessionID = "sess123"; g_steamID = ${steamId};</script>`, { status: 200 });
  }
  if (url === 'https://steamcommunity.com/tradeoffer/new/send') {
    const form = new URLSearchParams(String(init?.body));
    posted.push({ partner: form.get('partner') ?? '', offer: JSON.parse(form.get('json_tradeoffer') ?? '{}') });
    const answer = steamAnswers.shift() ?? { status: 200, body: { tradeofferid: String(7000 + posted.length) } };
    return json(answer.body, answer.status);
  }
  if (url.endsWith('/trade-tasks/ext/offer-sent')) {
    sentReports.push(JSON.parse(String(init?.body)));
    return json({});
  }
  if (url.endsWith('/trade-tasks/ext/offer-failed')) {
    failedReports.push(JSON.parse(String(init?.body)));
    return json({});
  }
  if (url.includes('/trade-tasks/ext/')) {
    if (taskGate) await taskGate;
    return task ? json(task) : json({ code: 'task_not_found', error: 'no' }, 404);
  }
  // The csboard origin probe in shared/config.
  return new Response('', { status: 200 });
}) as typeof fetch;

function tradeUrl(steamId: string): string {
  return `https://steamcommunity.com/tradeoffer/new/?partner=${BigInt(steamId) - STEAM_BASE}&token=tok${steamId.slice(-3)}`;
}

function offer(n: number, overrides: Record<string, unknown> = {}) {
  const partner = `7656119800000${String(n).padStart(4, '0')}`;
  return {
    offerId: `off-${n}`,
    partnerSteamId: partner,
    partnerTradeUrl: tradeUrl(partner),
    assetIdsToGive: [`${n}00`],
    assetIdsToReceive: [`${n}01`, `${n}02`],
    appId: 730,
    contextId: '2',
    message: `csboard super offer ${n}`,
    ...overrides,
  };
}

function setTask(taskId: string, offers: unknown[]) {
  task = { taskId, senderSteamId: SENDER, offers };
}

let runTradeTask: typeof import('../src/background/trade-task-run.ts').runTradeTask;
let startTradeTaskRun: typeof import('../src/background/trade-task-run.ts').startTradeTaskRun;
before(async () => {
  ({ runTradeTask, startTradeTaskRun } = await import('../src/background/trade-task-run.ts'));
});

const sleeps: number[] = [];
const deps = {
  sleep: async (ms: number) => { sleeps.push(ms); },
  random: () => 0.5,
};

beforeEach(() => {
  task = null;
  taskGate = null;
  signedInAs = SENDER;
  steamAnswers = [];
  posted.length = 0;
  sentReports.length = 0;
  failedReports.length = 0;
  alarms.length = 0;
  sleeps.length = 0;
});

test('happy path: every offer is posted once, paced, and reported with its confirmation flag', async () => {
  setTask('task-happy', [offer(1), offer(2), offer(3)]);
  steamAnswers = [
    { status: 200, body: { tradeofferid: '9001', needs_mobile_confirmation: true } },
    { status: 200, body: { tradeofferid: '9002', needs_mobile_confirmation: false } },
    { status: 200, body: { tradeofferid: '9003', needs_mobile_confirmation: true } },
  ];

  const summary = await runTradeTask('task-happy', deps);

  assert.deepEqual(summary, { sent: 3, failed: 0, duplicates: 0, stoppedOn: null });
  assert.deepEqual(posted.map((post) => post.partner), [offer(1).partnerSteamId, offer(2).partnerSteamId, offer(3).partnerSteamId]);
  // Both sides of each offer come from the task, never from anywhere else.
  assert.deepEqual(posted[0]?.offer.me.assets.map((asset) => asset.assetid), ['100']);
  assert.deepEqual(posted[0]?.offer.them.assets.map((asset) => asset.assetid), ['101', '102']);
  assert.deepEqual(sentReports, [
    { taskId: 'task-happy', offerId: 'off-1', steamTradeOfferId: '9001', needsMobileConfirmation: true },
    { taskId: 'task-happy', offerId: 'off-2', steamTradeOfferId: '9002', needsMobileConfirmation: false },
    { taskId: 'task-happy', offerId: 'off-3', steamTradeOfferId: '9003', needsMobileConfirmation: true },
  ]);
  assert.deepEqual(failedReports, []);
  // 2-4 s between POSTs, none before the first.
  assert.deepEqual(sleeps, [3000, 3000]);
  // A fresh send asks for a full pass at the next tick (1.1.42: the alarm
  // itself is no longer re-created; see p2p-pass-schedule.ts).
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal((local['csboard:p2p:schedule'] as { soon?: boolean } | undefined)?.soon, true);
  assert.deepEqual(alarms, []);
});

test('an ask-only offer (nothing given) is still posted', async () => {
  setTask('task-ask', [offer(4, { assetIdsToGive: [] })]);
  const summary = await runTradeTask('task-ask', deps);
  assert.equal(summary.sent, 1);
  assert.deepEqual(posted[0]?.offer.me.assets, []);
  assert.equal(posted[0]?.offer.them.assets.length, 2);
});

test('the wrong Steam account fails every offer and posts nothing', async () => {
  setTask('task-wrong', [offer(1), offer(2)]);
  signedInAs = '76561198000000999';

  const summary = await runTradeTask('task-wrong', deps);

  assert.equal(summary.stoppedOn, 'WRONG_STEAM_ACCOUNT');
  assert.equal(posted.length, 0);
  assert.deepEqual(failedReports, [
    { taskId: 'task-wrong', offerId: 'off-1', code: 'WRONG_STEAM_ACCOUNT' },
    { taskId: 'task-wrong', offerId: 'off-2', code: 'WRONG_STEAM_ACCOUNT' },
  ]);
  assert.deepEqual(sentReports, []);
});

test('signed out of Steam: the first offer says so, the rest lapse', async () => {
  setTask('task-signed-out', [offer(1), offer(2)]);
  signedInAs = null;
  await runTradeTask('task-signed-out', deps);
  assert.equal(posted.length, 0);
  assert.deepEqual(failedReports, [{ taskId: 'task-signed-out', offerId: 'off-1', code: 'NO_STEAM_SESSION' }]);
});

test('a trade link for somebody else is PARTNER_MISMATCH and the rest still go', async () => {
  setTask('task-partner', [offer(1, { partnerTradeUrl: tradeUrl('76561198000009999') }), offer(2)]);

  const summary = await runTradeTask('task-partner', deps);

  assert.deepEqual(failedReports, [{ taskId: 'task-partner', offerId: 'off-1', code: 'PARTNER_MISMATCH' }]);
  assert.equal(posted.length, 1);
  assert.equal(posted[0]?.partner, offer(2).partnerSteamId);
  assert.equal(summary.sent, 1);
});

test('RATE_LIMITED stops the batch and does not fail the offers after it', async () => {
  setTask('task-rate', [offer(1), offer(2), offer(3), offer(4)]);
  steamAnswers = [
    { status: 200, body: { tradeofferid: '9101' } },
    { status: 429, body: {} },
  ];

  const summary = await runTradeTask('task-rate', deps);

  assert.equal(summary.stoppedOn, 'RATE_LIMITED');
  assert.equal(posted.length, 2);
  assert.deepEqual(sentReports.map((report) => report['offerId']), ['off-1']);
  // Only the offer that hit the limit is reported; 3 and 4 lapse and are re-queued.
  assert.deepEqual(failedReports, [{ taskId: 'task-rate', offerId: 'off-2', code: 'RATE_LIMITED' }]);
});

test('a Steam refusal fails that offer only, with Steam\'s words', async () => {
  setTask('task-refused', [offer(1), offer(2)]);
  steamAnswers = [{ status: 200, body: { strError: 'They have a trade ban and are unable to receive items' } }];

  await runTradeTask('task-refused', deps);

  assert.equal(failedReports.length, 1);
  assert.equal(failedReports[0]?.['offerId'], 'off-1');
  assert.ok(['STEAM_REFUSED', 'PARTNER_UNAVAILABLE'].includes(String(failedReports[0]?.['code'])));
  assert.match(String(failedReports[0]?.['detail']), /trade ban/);
  assert.deepEqual(sentReports.map((report) => report['offerId']), ['off-2']);
});

test('the duplicate guard reports the existing offer instead of posting a second', async () => {
  setTask('task-dup', [offer(1), offer(2)]);
  const existing = offer(1);
  const summary = await runTradeTask('task-dup', {
    ...deps,
    readSentOffers: async () => [
      // Same partner, same items in another order, waiting on Steam Guard.
      {
        offerId: '8800',
        state: 9,
        partnerSteamId: existing.partnerSteamId,
        givenAssetIds: existing.assetIdsToGive,
        receivedAssetIds: [...existing.assetIdsToReceive].reverse(),
      },
      // Same partner and items as offer 2 but already declined: not a duplicate.
      {
        offerId: '8801',
        state: 7,
        partnerSteamId: offer(2).partnerSteamId,
        givenAssetIds: offer(2).assetIdsToGive,
        receivedAssetIds: offer(2).assetIdsToReceive,
      },
    ],
  });

  assert.equal(summary.duplicates, 1);
  assert.deepEqual(posted.map((post) => post.partner), [offer(2).partnerSteamId]);
  assert.deepEqual(sentReports[0], {
    taskId: 'task-dup', offerId: 'off-1', steamTradeOfferId: '8800', needsMobileConfirmation: true,
  });
  assert.equal(sentReports[1]?.['offerId'], 'off-2');
});

test('a malformed task is refused whole: nothing posted, nothing reported', async () => {
  for (const bad of [
    { taskId: 'task-bad', senderSteamId: 'not-a-steam-id', offers: [offer(1)] },
    { taskId: 'task-bad', senderSteamId: SENDER, offers: [offer(1, { appId: 570 })] },
    { taskId: 'task-bad', senderSteamId: SENDER, offers: [offer(1, { contextId: '6' })] },
    { taskId: 'task-bad', senderSteamId: SENDER, offers: [offer(1, { assetIdsToGive: ['12a'] })] },
    { taskId: 'task-bad', senderSteamId: SENDER, offers: [offer(1, { message: 'x'.repeat(129) })] },
    { taskId: 'task-bad', senderSteamId: SENDER, offers: [offer(1, { assetIdsToGive: [], assetIdsToReceive: [] })] },
    { taskId: 'task-bad', senderSteamId: SENDER, offers: Array.from({ length: 16 }, (_, i) => offer(i + 1)) },
    { taskId: 'another-task', senderSteamId: SENDER, offers: [offer(1)] },
  ]) {
    task = bad;
    await runTradeTask('task-bad', deps);
  }
  assert.equal(posted.length, 0);
  assert.deepEqual(sentReports, []);
  assert.deepEqual(failedReports, []);
});

test('one run per task: a second start while the first is going says alreadyRunning', async () => {
  setTask('task-once', [offer(1)]);
  let open!: () => void;
  taskGate = new Promise<void>((resolve) => { open = resolve; });

  const first = startTradeTaskRun('task-once', deps);
  const second = startTradeTaskRun('task-once', deps);
  assert.equal(first.alreadyRunning, false);
  assert.equal(second.alreadyRunning, true);
  assert.equal(second.done, first.done);

  open();
  await first.done;
  assert.equal(posted.length, 1);

  // Finished runs release the task: the next press starts afresh.
  taskGate = null;
  const third = startTradeTaskRun('task-once', deps);
  assert.equal(third.alreadyRunning, false);
  await third.done;
});
