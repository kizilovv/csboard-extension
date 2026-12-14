import assert from 'node:assert/strict';
import test from 'node:test';

import { dopplerPhases, iconToPhaseMapping } from '../src/shared/dopplerPhases';
import {
  economyIconHash,
  historyPhaseOf,
  priceHistoryTrade,
  type HistoryPriceOf,
} from '../src/shared/history-pricing';

const CDN = 'https://community.cloudflare.steamstatic.com/economy/image/';
const KNIFE = '★ Karambit | Doppler (Factory New)';

const hashOf = (phase: unknown): string => {
  const entry = Object.entries(iconToPhaseMapping).find(([, value]) => value === phase);
  assert.ok(entry, 'the phase table has an icon for this phase');
  return entry[0];
};

const PHASE_2 = hashOf(dopplerPhases.p2);
const RUBY = hashOf(dopplerPhases.rb);

/* The feed as production answers: one figure under the bare name, the real
   ones under "<name> - <phase>". */
const FEED: Record<string, number> = {
  [KNIFE]: 1018.2,
  [`${KNIFE} - Phase 2`]: 1310.5,
  [`${KNIFE} - Ruby`]: 9400,
  'MP9 | Hydra (Field-Tested)': 5.3,
};
const priceOf: HistoryPriceOf = (name, phase) => {
  const raw = (phase ? FEED[`${name} - ${phase}`] : undefined) ?? FEED[name];
  return raw === undefined ? null : { raw, display: `$${raw.toFixed(2)}` };
};

const item = (classId: string, marketHashName: string, extra: Record<string, string> = {}) => ({
  classId,
  instanceId: '0',
  amount: '1',
  marketHashName,
  ...extra,
});

test('the icon hash is found in every form the icon arrives in', () => {
  assert.equal(economyIconHash(PHASE_2), PHASE_2);
  assert.equal(economyIconHash(`${PHASE_2}/96fx96f`), PHASE_2);
  assert.equal(economyIconHash(`${CDN}${PHASE_2}`), PHASE_2);
  assert.equal(economyIconHash(`${CDN}${PHASE_2}/96fx96f`), PHASE_2);
});

test('a sized CDN icon still names its phase', () => {
  // The trap: the last path segment of this URL is the render size.
  assert.deepEqual(historyPhaseOf(`${CDN}${PHASE_2}/96fx96f`), { name: 'Phase 2', short: 'P2' });
  assert.deepEqual(historyPhaseOf(`${CDN}${RUBY}/96fx96f`), { name: 'Ruby', short: 'RB' });
  assert.equal(historyPhaseOf(`${CDN}notAPhaseIcon/96fx96f`), null);
  assert.equal(historyPhaseOf(undefined), null);
});

test('a Doppler is priced by the phase its icon shows, and the totals follow', () => {
  const trade = {
    tradeId: '1',
    itemsGiven: [item('10', KNIFE)],
    itemsReceived: [item('20', KNIFE), item('30', 'MP9 | Hydra (Field-Tested)')],
  };
  const priced = priceHistoryTrade(trade, {
    icons: {
      '10:0': `${CDN}${PHASE_2}/96fx96f`,
      '20:0': `${CDN}${RUBY}/96fx96f`,
      '30:0': `${CDN}plainSkinIcon/96fx96f`,
    },
    nameColors: {},
  }, priceOf);

  assert.equal(priced.itemsGiven[0]?.priceUsd, 1310.5);
  assert.deepEqual(priced.itemsGiven[0]?.phase, { name: 'Phase 2', short: 'P2' });
  assert.equal(priced.itemsReceived[0]?.priceUsd, 9400);
  assert.equal(priced.itemsReceived[1]?.priceUsd, 5.3);
  assert.equal(priced.itemsReceived[1]?.phase, undefined);
  assert.equal(priced.totalGivenUsd, 1310.5);
  assert.equal(priced.totalReceivedUsd, 9405.3);
  assert.equal(priced.profitLossUsd, 8094.8);
  assert.equal(priced.unpricedCount, 0);
  assert.equal(priced.tradeId, '1');
});

test('the item\'s own icon places the phase when Steam sent no description', () => {
  const priced = priceHistoryTrade({
    itemsGiven: [item('10', KNIFE, { iconUrl: `${CDN}${RUBY}` })],
    itemsReceived: [],
  }, { icons: {}, nameColors: {} }, priceOf);
  assert.equal(priced.itemsGiven[0]?.priceUsd, 9400);
});

test('an icon the table does not place keeps the bare-name price', () => {
  const priced = priceHistoryTrade({
    itemsGiven: [item('10', KNIFE)],
    itemsReceived: [],
  }, { icons: { '10:0': `${CDN}someNewKnifeIcon/96fx96f` }, nameColors: {} }, priceOf);
  assert.equal(priced.itemsGiven[0]?.priceUsd, 1018.2);
  assert.equal(priced.itemsGiven[0]?.phase, undefined);
});

test('an unpriced item is counted, not hidden in the sum', () => {
  const priced = priceHistoryTrade({
    itemsGiven: [item('10', 'Some Unlisted Thing')],
    itemsReceived: [item('30', 'MP9 | Hydra (Field-Tested)', { amount: '3' })],
  }, { icons: {}, nameColors: {} }, priceOf);
  assert.equal(priced.unpricedCount, 1);
  assert.equal(priced.totalGivenUsd, 0);
  assert.equal(priced.totalReceivedUsd, 15.9);
  assert.equal(priced.itemsGiven[0]?.priceDisplay, undefined);
});
