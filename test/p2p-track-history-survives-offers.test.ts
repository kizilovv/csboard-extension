import assert from 'node:assert/strict';
import test, { before } from 'node:test';

/*
  2026-10-02: a seller's browser was open and signed in, the extension reported
  in every minute, and his payout still waited — the offers read was failing
  and the pass stopped there, so the trade history the payout needed was never
  read at all.
*/

const HOLD_ENDED = Date.now() - 60 * 60_000;
const posts: Array<{ path: string; body: Record<string, unknown> }> = [];
/** An older backend has no rows endpoint; the tracker must fall back. */
let rowsEndpointLive = true;

(globalThis as Record<string, unknown>)['chrome'] = {
  storage: {
    local: {
      get: async () => ({}),
      set: async () => {},
      remove: async () => {},
    },
  },
  runtime: { id: 'track-test', getManifest: () => ({ version: '0.0.0-test' }) },
  alarms: { create() {} },
};

globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
  const url = new URL(String(input));
  const json = (value: unknown) => new Response(JSON.stringify(value), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
  if (init?.method === 'POST') {
    posts.push({ path: url.pathname, body: JSON.parse(String(init.body)) as Record<string, unknown> });
    if (url.pathname.endsWith('/p2p/ext/trade-history/rows') && !rowsEndpointLive) {
      return new Response('{"error":"Not found"}', { status: 404 });
    }
    return json({});
  }
  if (url.pathname.endsWith('/p2p/my/sales') && url.searchParams.get('scope') === 'watch') {
    return json([{
      orderId: 'order-1',
      steamTradeOfferId: '9001',
      assetIdToGive: '555',
      holdUntil: new Date(HOLD_ENDED).toISOString(),
    }]);
  }
  return json([]);
}) as typeof fetch;

let trackP2PTrades: typeof import('../src/background/p2p-trade-tracker.ts').trackP2PTrades;
before(async () => {
  ({ trackP2PTrades } = await import('../src/background/p2p-trade-tracker.ts'));
});

test('a failed offers read does not cost the history read a payout is waiting on', async () => {
  posts.length = 0;
  rowsEndpointLive = false;
  let historyAsked: { assetIds: readonly string[] } | null = null;

  const outcome = await trackP2PTrades(
    async () => { throw new Error('steam-read-failed, status=403'); },
    async (want) => {
      historyAsked = want;
      return [{
        tradeId: '7001',
        status: 3,
        givenAssetIds: ['555'],
        receivedAssetIds: [],
        partnerSteamId: '76561198000000001',
        occurredAt: HOLD_ENDED - 7 * 24 * 60 * 60_000,
      }];
    },
  );

  assert.match(outcome.errors.offers ?? '', /403/);
  assert.equal(outcome.errors.history, undefined);
  assert.deepEqual(historyAsked?.assetIds, ['555']);

  // No offer was seen, so no offer state is claimed; the completed trade is.
  assert.equal(posts.some((post) => post.path.endsWith('/p2p/ext/trade-status')), false);
  const history = posts.filter((post) => post.path.endsWith('/p2p/ext/trade-history'));
  assert.equal(history.length, 1);
  assert.equal(history[0]?.body['orderId'], 'order-1');
  assert.equal(history[0]?.body['steamTradeId'], '7001');
  assert.equal(history[0]?.body['status'], 3);
});

/*
  2026-10-22: the newest give-away of a knife was three weeks old and had been
  reversed; the row that showed it coming back was a RECEIVED one and was never
  sent. Every row naming the asset goes up now, with Steam's time and rollback
  link, and the server decides which order each belongs to.
*/
test('every history row naming a watched asset goes up in one request, either direction', async () => {
  posts.length = 0;
  rowsEndpointLive = true;
  const october = HOLD_ENDED - 19 * 24 * 60 * 60_000;

  await trackP2PTrades(
    async () => [],
    async () => [
      {
        tradeId: '8002', status: 3, givenAssetIds: [], receivedAssetIds: ['900'],
        partnerSteamId: '76561198000000077', occurredAt: Math.floor((october + 3_600_000) / 1000),
        rollbackTradeId: null, given: [], received: [{ assetId: '900', newAssetId: '555' }],
      },
      {
        tradeId: '8001', status: 3, givenAssetIds: ['555'], receivedAssetIds: [],
        partnerSteamId: '76561198000000077', occurredAt: Math.floor(october / 1000),
        rollbackTradeId: '8002', given: [{ assetId: '555', newAssetId: null }], received: [],
      },
      {
        tradeId: '8003', status: 3, givenAssetIds: ['777'], receivedAssetIds: [],
        partnerSteamId: '76561198000000009', occurredAt: Math.floor(october / 1000),
      },
    ],
  );

  const uploads = posts.filter((post) => post.path.endsWith('/p2p/ext/trade-history/rows'));
  assert.equal(uploads.length, 1);
  const rows = uploads[0]?.body['rows'] as Array<Record<string, unknown>>;
  // The skin coming back (received, new id = ours) goes up too; a trade of
  // some other skin does not.
  assert.deepEqual(rows.map((row) => row['steamTradeId']), ['8002', '8001']);
  assert.equal(rows[1]?.['rollbackTradeId'], '8002');
  assert.equal(rows[1]?.['timeInit'], Math.floor(october / 1000));
  assert.deepEqual(rows[0]?.['received'], [{ assetId: '900', newAssetId: '555' }]);
  // The server took it, so the one-row-per-order report is not sent as well.
  assert.equal(posts.some((post) => post.path.endsWith('/p2p/ext/trade-history')), false);
});
