/*
  «Принимать подарки» follows the account: what the browser does with the
  account's answer. The safe direction (off) must always come through.
*/

import assert from 'node:assert/strict';
import test from 'node:test';

import { LOCAL_FLIP_GRACE_MS, decideGiftSetting } from '../src/shared/gift-setting-sync.ts';

const NOW = 1_800_000_000_000;
const base = { local: false, remote: false, movedUp: true, localFlipAt: 0, now: NOW };

test('an unreadable account changes nothing', () => {
  assert.deepEqual(decideGiftSetting({ ...base, local: true, remote: null }), { kind: 'none', settled: false });
});

test('turned off on the phone, off here too', () => {
  assert.deepEqual(decideGiftSetting({ ...base, local: true, remote: false }), { kind: 'adopt', value: false });
});

test('turned on on the phone, on here too', () => {
  assert.deepEqual(decideGiftSetting({ ...base, local: false, remote: true }), { kind: 'adopt', value: true });
});

test('agreeing sides settle', () => {
  assert.deepEqual(decideGiftSetting({ ...base, local: true, remote: true }), { kind: 'none', settled: true });
});

test('a flip made here a moment ago is not undone by an answer that left before it', () => {
  const recent = { ...base, local: true, remote: false, localFlipAt: NOW - 5_000 };
  assert.deepEqual(decideGiftSetting(recent), { kind: 'none', settled: false });
  const later = { ...recent, localFlipAt: NOW - LOCAL_FLIP_GRACE_MS - 1 };
  assert.deepEqual(decideGiftSetting(later), { kind: 'adopt', value: false });
});

test('once, an «on» from before the switch was shared goes up', () => {
  assert.deepEqual(decideGiftSetting({ ...base, local: true, remote: false, movedUp: false }), { kind: 'push-on' });
});

test('an «off» from before the switch was shared never overrides the account', () => {
  assert.deepEqual(
    decideGiftSetting({ ...base, local: false, remote: true, movedUp: false }),
    { kind: 'adopt', value: true },
  );
});
