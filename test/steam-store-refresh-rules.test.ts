import assert from 'node:assert/strict';
import test from 'node:test';

import { steamStoreRefreshRules } from '../src/background/steam-store-refresh-rules';

test('the store-login renewal rules touch only its two URLs, only for our own requests', () => {
  const rules = steamStoreRefreshRules('ourextensionid');
  assert.deepEqual(
    rules.map((rule) => rule.condition.urlFilter),
    ['|https://login.steampowered.com/jwt/ajaxrefresh', '|https://store.steampowered.com/login/settoken'],
  );
  for (const rule of rules) {
    assert.deepEqual(rule.condition.initiatorDomains, ['ourextensionid']);
    assert.deepEqual(rule.condition.resourceTypes, ['xmlhttprequest']);
    assert.equal(rule.action.type, 'modifyHeaders');
    assert.deepEqual(rule.action.requestHeaders, [
      { header: 'origin', operation: 'set', value: 'https://store.steampowered.com' },
      { header: 'referer', operation: 'set', value: 'https://store.steampowered.com/' },
    ]);
  }
  // Distinct ids, clear of the static ruleset's.
  assert.equal(new Set(rules.map((rule) => rule.id)).size, rules.length);
  assert.ok(rules.every((rule) => rule.id > 1));
});
