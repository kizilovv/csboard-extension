/*
  The trade-task step of the tracking pass. Pinned here: every watched id gets
  Steam's own state reported (from the list, or read on its own when the list
  lacks it, and skipped when neither answers); only cancel-listed offers that
  are still live are cancelled, at most five a pass; and what the server hears
  afterwards is a fresh read, not the cancel call's own word.
*/

import assert from 'node:assert/strict';
import test, { before, beforeEach } from 'node:test';

import type { SentOfferSnapshot } from '../src/shared/trade-task-protocol.ts';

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
  runtime: { id: 'tracker-test', getManifest: () => ({ version: '0.0.0-test' }) },
  alarms: { create: (name: string, info: { periodInMinutes?: number }) => { alarms.push({ name, ...info }); } },
  tabs: {
    create: async () => { throw new Error('the test injects cancelOffer; no tab may open'); },
  },
};

let watchList: unknown = { watch: [], cancel: [] };
const stateReports: Array<Array<Record<string, unknown>>> = [];

globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
  const url = String(input);
  if (url.endsWith('/trade-tasks/ext/watch')) {
    return new Response(JSON.stringify(watchList), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  if (url.endsWith('/trade-tasks/ext/offer-state')) {
    stateReports.push(JSON.parse(String(init?.body)).states);
    return new Response('{}', { status: 200 });
  }
  return new Response('', { status: 200 });
}) as typeof fetch;

let runTradeTaskTracking: typeof import('../src/background/trade-task-tracker.ts').runTradeTaskTracking;
before(async () => {
  ({ runTradeTaskTracking } = await import('../src/background/trade-task-tracker.ts'));
});

beforeEach(() => {
  for (const key of Object.keys(local)) delete local[key];
  alarms.length = 0;
  stateReports.length = 0;
  watchList = { watch: [], cancel: [] };
});

const entry = (n: number) => ({ offerId: `off-${n}`, steamTradeOfferId: String(5000 + n) });
const sent = (n: number, state: number, updatedAt?: number): SentOfferSnapshot => ({
  offerId: String(5000 + n),
  state,
  ...(updatedAt ? { updatedAt } : {}),
});

test('nothing watched: no Steam read, no report, no pace change', async () => {
  let reads = 0;
  const outcome = await runTradeTaskTracking({
    readSentOffers: async () => { reads += 1; return []; },
    rereadSentOffers: async () => { reads += 1; return []; },
    readOfferState: async () => { reads += 1; return null; },
  });
  assert.deepEqual(outcome, { watched: 0, reported: 0, cancelled: 0 });
  assert.equal(reads, 0);
  assert.deepEqual(stateReports, []);
  assert.deepEqual(alarms, []);
});

test('every watched id is reported with Steam\'s state; an unread one is skipped, never guessed', async () => {
  watchList = { watch: [entry(1), entry(2), entry(3), entry(4), { offerId: 'bad id', steamTradeOfferId: 'x' }], cancel: [] };
  const singleReads: string[] = [];
  let listReads = 0;

  const outcome = await runTradeTaskTracking({
    readSentOffers: async () => { listReads += 1; return [sent(1, 3, 1_700_000_000), sent(2, 9)]; },
    rereadSentOffers: async () => { throw new Error('no cancels, no re-read'); },
    readOfferState: async (id) => {
      singleReads.push(id);
      if (id === '5003') return 6;
      if (id === '5004') return null;
      throw new Error('unexpected read');
    },
    cancelOffer: async () => { throw new Error('nothing to cancel'); },
  });

  assert.equal(listReads, 1);
  assert.deepEqual(singleReads.sort(), ['5003', '5004']);
  assert.deepEqual(stateReports, [[
    { offerId: 'off-1', steamTradeOfferId: '5001', state: 3, timeUpdated: 1_700_000_000 },
    { offerId: 'off-2', steamTradeOfferId: '5002', state: 9 },
    { offerId: 'off-3', steamTradeOfferId: '5003', state: 6 },
  ]]);
  assert.deepEqual(outcome, { watched: 4, reported: 3, cancelled: 0 });
  // Offers out ask for a full pass at the next tick (1.1.42: the alarm itself
  // is no longer re-created; see p2p-pass-schedule.ts).
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal((local['csboard:p2p:schedule'] as { soon?: boolean } | undefined)?.soon, true);
  assert.deepEqual(alarms, []);
});

test('only live cancel-listed offers are cancelled, five at most, and the proof is a fresh read', async () => {
  // 1..7 live (2 or 9), 8 accepted, 9 already declined.
  const listed = [1, 2, 3, 4, 5, 6, 7, 8, 9].map(entry);
  watchList = { watch: [entry(1)], cancel: listed };
  const listedBefore = [
    ...[1, 2, 3, 4, 5, 6, 7].map((n) => sent(n, n % 2 === 0 ? 9 : 2)),
    sent(8, 3),
    sent(9, 7),
  ];
  const cancelled: Array<{ id: string; ref: string }> = [];
  let rereads = 0;

  const outcome = await runTradeTaskTracking({
    readSentOffers: async () => listedBefore,
    rereadSentOffers: async () => {
      rereads += 1;
      // Steam's word after the cancels: four died, one is still Active.
      return [sent(1, 6), sent(2, 6), sent(3, 6), sent(4, 2), sent(5, 6)];
    },
    readOfferState: async () => null,
    cancelOffer: async (id, ref) => {
      cancelled.push({ id, ref });
      return { ok: true };
    },
  });

  assert.deepEqual(cancelled, [
    { id: '5001', ref: 'off-1' },
    { id: '5002', ref: 'off-2' },
    { id: '5003', ref: 'off-3' },
    { id: '5004', ref: 'off-4' },
    { id: '5005', ref: 'off-5' },
  ]);
  assert.equal(outcome.cancelled, 5);
  assert.equal(rereads, 1);
  // First report: every id once (watch and cancel overlap on off-1).
  assert.equal(stateReports[0]?.length, 9);
  // Second report: the proof for exactly the five cancelled, as Steam now reads them.
  assert.deepEqual(stateReports[1]?.map((row) => [row['offerId'], row['state']]), [
    ['off-1', 6], ['off-2', 6], ['off-3', 6], ['off-4', 2], ['off-5', 6],
  ]);
  // The one that survived its cancel is on the backoff budget; the dead ones are not.
  const attempts = local['csboard_trade_task_cancel_attempts'] as Record<string, { n: number }>;
  assert.deepEqual(Object.keys(attempts), ['off-4']);
});

test('a refused cancel backs off instead of opening a tab every pass', async () => {
  watchList = { watch: [], cancel: [entry(1)] };
  let calls = 0;
  const deps = {
    readSentOffers: async () => [sent(1, 2)],
    rereadSentOffers: async () => [sent(1, 2)],
    readOfferState: async () => null,
    cancelOffer: async () => { calls += 1; return { ok: false as const, code: 'STEAM_REFUSED' as const }; },
  };

  await runTradeTaskTracking(deps);
  await runTradeTaskTracking(deps);

  assert.equal(calls, 1, 'the second pass is inside the backoff window');
});
