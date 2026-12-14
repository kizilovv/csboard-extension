/*
  When the extension checks in and when it looks at Steam (1.1.42).

  Three faults are pinned here, all found on 2026-11-17 behind one support
  ticket ("it says sell without the extension; the extension is on and I am
  signed in to Steam"):
    - a pass that could not reach Steam told csboard nothing;
    - every pass re-created its alarm a minute out, so the pace was a pass a
      minute whatever the comments said, and an hour after a failed one;
    - the wake-up catch-up sat inside the onInstalled listener.
*/

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test, { before, beforeEach } from 'node:test';

import {
  DEFAULT_CHECK_IN_SEC,
  DEFAULT_FULL_PASS_SEC,
  EMPTY_SCHEDULE,
  P2P_SCHEDULE_KEY,
  alarmNeedsReset,
  alarmPeriodMinutes,
  checkInSteam,
  clampPace,
  normalizeSchedule,
  shouldCatchUp,
  tickKind,
  type P2PSchedule,
} from '../src/background/p2p-pass-schedule.ts';

const NOW = 1_800_000_000_000;
const MIN = 60_000;
const schedule = (over: Partial<P2PSchedule> = {}): P2PSchedule => ({ ...EMPTY_SCHEDULE, ...over });

test('a browser open and idle: one full pass in three ticks, check-ins between', () => {
  const kinds = [0, 1, 2, 3, 4, 5, 6].map((minute) =>
    tickKind(schedule({ lastFullAt: NOW }), NOW + minute * MIN));
  // minute 0 is the pass itself having just run; then two check-ins, then a pass.
  assert.deepEqual(kinds, ['check-in', 'check-in', 'check-in', 'full', 'full', 'full', 'full']);
  assert.equal(DEFAULT_CHECK_IN_SEC, 60);
  assert.equal(DEFAULT_FULL_PASS_SEC, 180);
});

test('the first tick, a tick something asked for, and a clock set back are full passes', () => {
  assert.equal(tickKind(schedule(), NOW), 'full');
  assert.equal(tickKind(schedule({ lastFullAt: NOW - MIN, soon: true }), NOW), 'full');
  assert.equal(tickKind(schedule({ lastFullAt: NOW + 60 * MIN }), NOW), 'full');
  // An alarm a few seconds early still counts as the third minute.
  assert.equal(tickKind(schedule({ lastFullAt: NOW }), NOW + 3 * MIN - 3_000), 'full');
});

test('a healthy alarm is left alone; that is what ends the pass a minute', () => {
  const healthy = { periodInMinutes: 1, scheduledTime: NOW + 40_000 };
  assert.equal(alarmNeedsReset(healthy, 1, NOW), false);
  assert.equal(alarmNeedsReset(undefined, 1, NOW), true);
  // What 1.1.40 leaves behind on update: three minutes, or the hour.
  assert.equal(alarmNeedsReset({ periodInMinutes: 3, scheduledTime: NOW + MIN }, 1, NOW), true);
  assert.equal(alarmNeedsReset({ periodInMinutes: 60, scheduledTime: NOW + 59 * MIN }, 1, NOW), true);
  // A bad system clock: right period, next run hours away.
  assert.equal(alarmNeedsReset({ periodInMinutes: 1, scheduledTime: NOW + 120 * MIN }, 1, NOW), true);
});

test('the pace comes from csboard and is held to bounds', () => {
  assert.deepEqual(clampPace({ checkInSec: 60, fullPassSec: 180 }), { checkInSec: 60, fullPassSec: 180 });
  assert.deepEqual(clampPace({}), { checkInSec: 60, fullPassSec: 180 });
  assert.deepEqual(clampPace(null), { checkInSec: 60, fullPassSec: 180 });
  // Never under a minute, never past five: ten minutes is the delivery window.
  assert.deepEqual(clampPace({ checkInSec: 5, fullPassSec: 5 }), { checkInSec: 60, fullPassSec: 60 });
  assert.deepEqual(clampPace({ checkInSec: 86_400, fullPassSec: 86_400 }), { checkInSec: 300, fullPassSec: 900 });
  assert.deepEqual(clampPace({ checkInSec: 'soon', fullPassSec: Number.NaN }), { checkInSec: 60, fullPassSec: 180 });
  assert.equal(alarmPeriodMinutes(60), 1);
  assert.equal(alarmPeriodMinutes(180), 3);
});

test('a wake-up runs a tick only when one was missed', () => {
  assert.equal(shouldCatchUp(schedule(), NOW), true);
  assert.equal(shouldCatchUp(schedule({ lastTickAt: NOW - 50_000 }), NOW), false);
  assert.equal(shouldCatchUp(schedule({ lastTickAt: NOW - 2 * MIN }), NOW), true);
  assert.equal(shouldCatchUp(schedule({ lastTickAt: NOW + 60 * MIN }), NOW), true);
});

test('a check-in repeats the last verdict, dated by when Steam was seen', () => {
  assert.equal(checkInSteam(schedule()), null);
  assert.deepEqual(checkInSteam(schedule({ steam: 'ok', steamOkAt: NOW - 2 * MIN })), { steamSession: 'ok', steamOkAt: NOW - 2 * MIN });
  assert.deepEqual(checkInSteam(schedule({ steam: 'unreachable', steamOkAt: NOW - 40 * MIN })), { steamSession: 'unreachable', steamOkAt: NOW - 40 * MIN });
});

test('storage written by anything else reads as an empty schedule', () => {
  assert.deepEqual(normalizeSchedule(undefined), EMPTY_SCHEDULE);
  assert.deepEqual(normalizeSchedule('x'), EMPTY_SCHEDULE);
  const read = normalizeSchedule({ lastFullAt: NOW, soon: true, steam: 'bogus', checkInSec: 1, lastReport: { tokenOk: true, outcome: null, steamId: 7 } });
  assert.equal(read.lastFullAt, NOW);
  assert.equal(read.soon, true);
  assert.equal(read.steam, null);
  assert.equal(read.checkInSec, 60);
  assert.deepEqual(read.lastReport, { tokenOk: true, outcome: null, steamId: null });
});

/* ── the tracker against a stand-in for chrome ───────────────────────────── */

const store: Record<string, unknown> = {};
const created: Array<{ name: string; info: Record<string, unknown> }> = [];
let existingAlarm: { periodInMinutes: number; scheduledTime: number } | undefined;
const posted: Array<Record<string, unknown>> = [];
let statusAnswer: { status: number; body: unknown } = { status: 200, body: {} };

(globalThis as Record<string, unknown>)['chrome'] = {
  storage: {
    local: {
      get: async (key: string) => ({ [key]: store[key] }),
      set: async (values: Record<string, unknown>) => { Object.assign(store, values); },
      remove: async () => {},
    },
  },
  runtime: { id: 'schedule-test', getManifest: () => ({ version: '0.0.0-test' }) },
  alarms: {
    get: async () => existingAlarm,
    create: async (name: string, info: Record<string, unknown>) => { created.push({ name, info }); },
  },
};

globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
  const url = String(input);
  if (url.includes('/p2p/ext/status')) {
    posted.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return new Response(JSON.stringify(statusAnswer.body), { status: statusAnswer.status, headers: { 'Content-Type': 'application/json' } });
  }
  return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } });
}) as typeof fetch;

let tracker: typeof import('../src/background/p2p-trade-tracker.ts');
before(async () => {
  tracker = await import('../src/background/p2p-trade-tracker.ts');
});
beforeEach(() => {
  for (const key of Object.keys(store)) delete store[key];
  created.length = 0;
  posted.length = 0;
  existingAlarm = undefined;
  statusAnswer = { status: 200, body: {} };
  tracker.setP2PPassInFlight(false);
});
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

test('"look soon" marks the next tick as a full pass and does not move a healthy alarm', async () => {
  existingAlarm = { periodInMinutes: 1, scheduledTime: Date.now() + 30_000 };
  tracker.registerP2PTrackAlarm(tracker.TRACK_PERIOD_FAST_MINUTES);
  await settle();
  assert.deepEqual(created, []);
  assert.equal(normalizeSchedule(store[P2P_SCHEDULE_KEY]).soon, true);
});

test('the same call from inside a pass asks for nothing: the next pass is already three minutes off', async () => {
  existingAlarm = { periodInMinutes: 1, scheduledTime: Date.now() + 30_000 };
  tracker.setP2PPassInFlight(true);
  tracker.registerP2PTrackAlarm(tracker.TRACK_PERIOD_FAST_MINUTES);
  await settle();
  assert.equal(normalizeSchedule(store[P2P_SCHEDULE_KEY]).soon, false);
  assert.deepEqual(created, []);
});

test('the alarm is created when missing, a minute out, at the check-in pace', async () => {
  await tracker.ensureP2PTrackAlarm();
  assert.deepEqual(created, [{ name: tracker.P2P_TRACK_ALARM, info: { periodInMinutes: 1, delayInMinutes: 1 } }]);
});

test('a tracking pass leaves the alarm alone', async () => {
  existingAlarm = { periodInMinutes: 1, scheduledTime: Date.now() + 30_000 };
  await tracker.trackP2PTrades(async () => []);
  await settle();
  assert.deepEqual(created, []);
  assert.equal(normalizeSchedule(store[P2P_SCHEDULE_KEY]).soon, false);
});

test('the status report dates Steam, and brings the pace back', async () => {
  statusAnswer = { status: 200, body: { ok: true, acceptGifts: true, checkInSec: 120, fullPassSec: 360 } };
  const answer = await tracker.reportExtensionStatus({
    version: '1.1.42', steamId: null, tokenOk: null, permissions: {}, outcome: null,
    lastPassAt: NOW, nextPassAt: NOW + 3 * MIN, steamSession: 'unreachable', steamOkAt: NOW - 20 * MIN,
  });
  assert.equal(posted[0]?.['steamSession'], 'unreachable');
  assert.equal(posted[0]?.['steamOkAt'], new Date(NOW - 20 * MIN).toISOString());
  assert.deepEqual(answer, { status: 200, acceptGifts: true, pace: { checkInSec: 120, fullPassSec: 360 } });
});

test('a backend older than the pace leaves the defaults; a 401 is told apart from no answer', async () => {
  statusAnswer = { status: 200, body: { ok: true, acceptGifts: false } };
  const old = await tracker.reportExtensionStatus({
    version: '1.1.42', steamId: null, tokenOk: null, permissions: {}, outcome: null,
    lastPassAt: NOW, nextPassAt: null, steamSession: 'ok', steamOkAt: NOW,
  });
  assert.deepEqual(old, { status: 200, acceptGifts: false, pace: null });
  statusAnswer = { status: 401, body: { error: 'Unauthorized' } };
  const signedOut = await tracker.reportExtensionStatus({
    version: '1.1.42', steamId: null, tokenOk: null, permissions: {}, outcome: null,
    lastPassAt: NOW, nextPassAt: null, steamSession: 'missing', steamOkAt: null,
  });
  assert.equal(signedOut.status, 401);
});

/* ── the service worker's wiring ─────────────────────────────────────────── */

const worker = readFileSync(new URL('../src/background/service-worker.ts', import.meta.url), 'utf8');
const trackerSource = readFileSync(new URL('../src/background/p2p-trade-tracker.ts', import.meta.url), 'utf8');

test('a pass that cannot reach Steam still tells csboard', () => {
  const pass = worker.slice(worker.indexOf('async function performP2PTrackingPass()'));
  const branch = pass.slice(
    pass.indexOf("if (access.state === 'unreachable') {"),
    pass.indexOf("if (access.state === 'missing') {"),
  );
  assert.ok(branch.length > 0, 'the unreachable branch of the pass was not found');
  assert.match(branch, /reportPassStatus\(\{\s*steamSession: 'unreachable'/);
  // Not for a browser csboard itself says is signed out: that is only a 401.
  assert.match(branch, /access\.csboard !== 'signed-out'/);
});

test('the wake-up catch-up runs at the root of the worker, not inside a listener', () => {
  const call = worker.indexOf('void catchUpP2PTick()');
  assert.ok(call > 0, 'the catch-up is gone');
  const line = worker.slice(worker.lastIndexOf('\n', call) + 1, call);
  assert.equal(line, '', 'the catch-up is indented: it sits inside a function or a listener');
  const installed = worker.indexOf('chrome.runtime.onInstalled.addListener');
  const installedEnd = worker.indexOf('\n});', installed);
  assert.ok(call < installed || call > installedEnd, 'the catch-up is inside the onInstalled listener again');
  assert.match(worker, /\nvoid ensureP2PTrackAlarm\(\);/);
});

test('the alarm runs a tick, and only one place creates the alarm', () => {
  const listener = worker.slice(worker.indexOf('chrome.alarms.onAlarm.addListener'));
  assert.match(listener.slice(0, 900), /case P2P_TRACK_ALARM:[\s\S]{0,200}await runP2PTick\(\);/);
  assert.equal(trackerSource.match(/chrome\.alarms\.create\(P2P_TRACK_ALARM/g)?.length, 1);
  assert.doesNotMatch(worker, /chrome\.alarms\.create\(P2P_TRACK_ALARM/);
  // The pass no longer sets its own pace.
  const track = trackerSource.slice(trackerSource.indexOf('export async function trackP2PTrades('), trackerSource.indexOf('export async function reportExtensionStatus('));
  assert.doesNotMatch(track, /registerP2PTrackAlarm|chrome\.alarms/);
});
