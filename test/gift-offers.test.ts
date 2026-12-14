/*
  The gift auto-accept's one rule: accept only what takes nothing.
  An offer that would send even one item away must never pass.
*/

import assert from 'node:assert/strict';
import test from 'node:test';

import { giftOffers, steamId64FromAccountId, type ReceivedOfferView } from '../src/shared/gift-offers.ts';

const gift: ReceivedOfferView = {
  offerId: '9412660845',
  direction: 'received',
  state: 2,
  partnerAccountId: '339734273',
  givenAssetIds: [],
  receivedCount: 1,
  escrowEndDate: 0,
};

test('a received active offer that gives nothing and gets something is a gift', () => {
  assert.deepEqual(giftOffers([gift]).map((o) => o.offerId), ['9412660845']);
});

test('anything that gives an item away, or is not a live incoming delivery, is not', () => {
  const notGifts: ReceivedOfferView[] = [
    { ...gift, offerId: '1', givenAssetIds: ['42000000001'] },
    { ...gift, offerId: '2', direction: 'sent' },
    { ...gift, offerId: '3', state: 9 },
    { ...gift, offerId: '4', state: 3 },
    { ...gift, offerId: '5', receivedCount: 0 },
    { ...gift, offerId: '6', escrowEndDate: 1_800_000_000 },
    { ...gift, offerId: 'abc' },
  ];
  assert.deepEqual(giftOffers(notGifts), []);
});

test('partner account id becomes the SteamID64 Steam wants', () => {
  assert.equal(steamId64FromAccountId('339734273'), '76561198300000001');
  assert.equal(steamId64FromAccountId('0'), null);
  assert.equal(steamId64FromAccountId('4294967296'), null);
  assert.equal(steamId64FromAccountId('12x'), null);
});

/*
  1.1.39: of the offers that take nothing, only csboard's own deliveries.
*/
import {
  giftCheckOffers, namedItems, readGiftCheckAnswer,
} from '../src/shared/gift-offers.ts';

test('csboard is asked about each gift offer by id and sender, and by items when they are known', () => {
  const second: ReceivedOfferView = { ...gift, offerId: '9490000001', partnerAccountId: '1' };
  assert.deepEqual(giftCheckOffers([gift, second]), [
    { tradeOfferId: '9412660845', partnerSteamId: '76561198300000001' },
    { tradeOfferId: '9490000001', partnerSteamId: '76561197960265729' },
  ]);
  const names = new Map([['9490000001', ['Recoil Case', 'Recoil Case']]]);
  assert.deepEqual(giftCheckOffers([second], names), [
    { tradeOfferId: '9490000001', partnerSteamId: '76561197960265729', items: ['Recoil Case', 'Recoil Case'] },
  ]);
  assert.equal(giftCheckOffers(Array.from({ length: 80 }, (_, i) => ({ ...gift, offerId: String(9_000_000_000 + i) }))).length, 50);
});

test('only what csboard names is allowed; an answer of any other shape allows nothing', () => {
  const ok = readGiftCheckAnswer({ ok: true, allowed: [{ tradeOfferId: '9412660845', match: 'offer_id' }], awaiting: true });
  assert.deepEqual([...ok.allowed], ['9412660845']);
  assert.equal(ok.awaiting, true);
  for (const body of [null, 'x', {}, { ok: false, allowed: [{ tradeOfferId: '1' }] }, { ok: true }, { ok: true, allowed: 'all' }]) {
    const answer = readGiftCheckAnswer(body);
    assert.equal(answer.allowed.size, 0);
    assert.equal(answer.awaiting, false);
  }
  assert.equal(readGiftCheckAnswer({ ok: true, allowed: [{ tradeOfferId: 'abc' }, { nope: 1 }, null] }).allowed.size, 0);
});

test('an offer is named only when every item it gives has a name', () => {
  assert.deepEqual(namedItems([{ market_hash_name: 'Recoil Case' }, { market_hash_name: 'Recoil Case' }]), ['Recoil Case', 'Recoil Case']);
  assert.equal(namedItems([{ market_hash_name: 'Recoil Case' }, {}]), null);
  assert.equal(namedItems([]), null);
});
