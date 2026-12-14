import assert from 'node:assert/strict';
import test from 'node:test';

import { getBuffLink } from '../src/shared/items.ts';

// Tag ids are ModestSerhat/cs2-marketplace-ids' `buff163_phase_ids`, the data
// the link is built from — this pins the lookup, not Buff's numbering.

test('a Doppler lands on its own phase on Buff', () => {
  assert.equal(
    getBuffLink('★ Karambit | Doppler (Factory New)', 'Phase 2'),
    'https://buff.163.com/goods/42998?from=market#tag_ids=446954',
  );
  assert.equal(
    getBuffLink('★ Karambit | Doppler (Factory New)', 'Ruby'),
    'https://buff.163.com/goods/42998?from=market#tag_ids=446958',
  );
});

test('Gamma Doppler phases have their own tags', () => {
  assert.match(getBuffLink('★ Karambit | Gamma Doppler (Minimal Wear)', 'Emerald'), /#tag_ids=3193257$/);
});

test('no phase, an unknown phase, or a non-Doppler keeps the plain goods page', () => {
  assert.equal(getBuffLink('★ Karambit | Doppler (Factory New)'), 'https://buff.163.com/goods/42998');
  assert.equal(getBuffLink('★ Karambit | Doppler (Factory New)', 'Unknown'), 'https://buff.163.com/goods/42998');
  assert.equal(getBuffLink('AK-47 | Redline (Field-Tested)', 'Phase 2'), 'https://buff.163.com/goods/33960');
});
