import assert from 'node:assert/strict';
import test from 'node:test';
import { offersForPeers, steam64FromAccountId, syncChatSteamOffers } from '../src/background/chat-steam-offers';
import type { SteamOfferDisplayOffer } from '../src/background/steam-read-session-provider';

const PEER = '76561198000000002';
const STRANGER = '76561198000000003';
const acc = (id: string) => (BigInt(id) - 76561197960265728n).toString();

const offer = (id: string, partner: string, extra: Partial<SteamOfferDisplayOffer> = {}): SteamOfferDisplayOffer => ({
  tradeofferid: id,
  accountid_other: acc(partner),
  trade_offer_state: 2,
  time_created: 1_764_900_000,
  direction: 'received',
  items_to_give: [{
    appid: '730', contextid: '2', assetid: '111', classid: '5', instanceid: '0', amount: '1', position: 0,
    market_hash_name: 'AK-47 | Redline (Field-Tested)', icon_url: 'abc', name_color: 'D2D2D2',
    tags: [{ category: 'Rarity', internal_name: 'Rarity_Legendary_Weapon' }],
    descriptions: [{ value: 'secret note' }],
  }],
  items_to_receive: [],
  ...extra,
});

test('account id → SteamID64', () => {
  assert.equal(steam64FromAccountId(acc(PEER)), PEER);
  assert.equal(steam64FromAccountId('x'), null);
});

test('only offers with chat partners are kept, and only the fields the card draws', () => {
  const rows = offersForPeers([offer('1', PEER), offer('2', STRANGER)], new Set([PEER]));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].tradeOfferId, '1');
  assert.equal(rows[0].partnerSteamId, PEER);
  const item = rows[0].itemsToGive[0] as Record<string, unknown>;
  assert.equal(item['market_hash_name'], 'AK-47 | Redline (Field-Tested)');
  assert.equal(item['rarity'], 'Rarity_Legendary_Weapon');
  assert.equal(item['descriptions'], undefined, 'Steam descriptions never leave the browser');
  assert.equal(item['tags'], undefined);
});

function deps(over: Partial<Parameters<typeof syncChatSteamOffers>[2]> = {}) {
  const calls: Array<{ url: string; body?: string }> = [];
  let last = 0;
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    calls.push({ url, body: typeof init?.body === 'string' ? init.body : undefined });
    if (url.endsWith('/chat/ext/peers')) return new Response(JSON.stringify({ peers: [PEER, 'junk'] }), { status: 200 });
    return new Response('{"taken":1}', { status: 200 });
  }) as unknown as typeof fetch;
  return {
    calls,
    deps: {
      fetchImpl,
      now: () => 10_000_000,
      apiBase: async () => 'https://csboard.com/api',
      enabled: async () => true,
      lastRun: { get: async () => last, set: async (at: number) => { last = at; } },
      ...over,
    },
  };
}

const reader = { readTradeOffersForDisplay: async () => ({ complete: true as const, offers: [offer('1', PEER), offer('2', STRANGER)] }) };

test('a sync asks for the peers, then uploads only their offers', async () => {
  const { calls, deps: d } = deps();
  const out = await syncChatSteamOffers(reader, false, d);
  assert.deepEqual(out, { ran: true, uploaded: 1 });
  assert.equal(calls[0].url, 'https://csboard.com/api/chat/ext/peers');
  assert.equal(calls[1].url, 'https://csboard.com/api/chat/ext/steam-offers');
  const sent = JSON.parse(calls[1].body!) as { offers: Array<{ tradeOfferId: string }> };
  assert.deepEqual(sent.offers.map((o) => o.tradeOfferId), ['1']);
});

test('switched off, too soon, or no peers: nothing is read or sent', async () => {
  const off = deps({ enabled: async () => false });
  assert.deepEqual(await syncChatSteamOffers(reader, true, off.deps), { ran: false, reason: 'off' });
  assert.equal(off.calls.length, 0);

  const soon = deps({ lastRun: { get: async () => 10_000_000 - 30_000, set: async () => {} } });
  assert.deepEqual(await syncChatSteamOffers(reader, true, soon.deps), { ran: false, reason: 'too-soon' });
  assert.equal(soon.calls.length, 0);

  let read = false;
  const none = deps({
    fetchImpl: (async () => new Response(JSON.stringify({ peers: [] }), { status: 200 })) as unknown as typeof fetch,
  });
  const out = await syncChatSteamOffers({ readTradeOffersForDisplay: async () => { read = true; return { complete: true as const, offers: [] }; } }, false, none.deps);
  assert.deepEqual(out, { ran: false, reason: 'no-peers' });
  assert.equal(read, false, 'Steam is not read when there is nobody to look for');
});

test('an older csboard without the route: no read', async () => {
  const old = deps({ fetchImpl: (async () => new Response('', { status: 404 })) as unknown as typeof fetch });
  assert.deepEqual(await syncChatSteamOffers(reader, false, old.deps), { ran: false, reason: 'no-route' });
});
