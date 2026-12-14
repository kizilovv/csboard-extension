import assert from 'node:assert/strict';
import test, { before } from 'node:test';
import type { NotaryJob } from '../src/shared/notary-protocol.ts';

/*
  A notary proof is a TLS session with Steam that carries the seller's access
  token. These pin the two things that decide where it goes: the notary's
  address is only ever a csboard host over TLS, and nothing is proved unless
  csboard asked for it.
*/

let todo: unknown = { verifier: null, items: [] };
let todoStatus = 200;

(globalThis as Record<string, unknown>)['chrome'] = {
  storage: {
    local: {
      // A resolved origin on file, so the pass does not probe the network.
      get: async () => ({ csboard_resolved_origin: 'https://csboard.trade', csboard_resolved_origin_at: Date.now() }),
      set: async () => {},
      remove: async () => {},
    },
  },
  runtime: { id: 'notary-test' },
};

globalThis.fetch = (async (input: string | URL) => {
  const url = new URL(String(input));
  if (url.pathname.endsWith('/p2p/ext/notary/todo')) {
    return new Response(JSON.stringify(todo), { status: todoStatus, headers: { 'Content-Type': 'application/json' } });
  }
  return new Response('{}', { status: 404 });
}) as typeof fetch;

let resolveVerifierUrl: typeof import('../src/background/p2p-notary.ts').resolveVerifierUrl;
let runNotaryProofs: typeof import('../src/background/p2p-notary.ts').runNotaryProofs;
before(async () => {
  ({ resolveVerifierUrl, runNotaryProofs } = await import('../src/background/p2p-notary.ts'));
});

test('the notary is a path on the site, or a wss csboard host, and nothing else', () => {
  assert.equal(resolveVerifierUrl('/notary', 'https://csboard.trade'), 'wss://csboard.trade/notary');
  assert.equal(resolveVerifierUrl('/notary/', 'https://csboard.com'), 'wss://csboard.com/notary');
  assert.equal(resolveVerifierUrl('wss://notary.csboard.com', 'https://csboard.com'), 'wss://notary.csboard.com');
  for (const refused of [
    'ws://csboard.com/notary', // no TLS
    'wss://evil.example/notary',
    'wss://csboard.com.evil.example/notary',
    'wss://notcsboard.com/notary',
    'wss://user:pass@csboard.com/notary',
    'wss://csboard.com/notary?x=1',
    'https://csboard.com/notary',
    '//evil.example/notary',
    '',
    null,
    42,
  ]) {
    assert.equal(resolveVerifierUrl(refused, 'https://csboard.com'), null, String(refused));
  }
});

/** A pass with fakes; returns the jobs the prover was handed and the page's lifecycle. */
async function pass(steam: { tradeIdByOffer?: Record<string, string | null> } = {}) {
  const jobs: NotaryJob[] = [];
  const lifecycle: string[] = [];
  await runNotaryProofs({
    readTradeOfferTradeId: async (offerId) => steam.tradeIdByOffer?.[offerId] ?? null,
    notarizeTradeStatus: (tradeId, prove) => prove({ uri: `/IEconService/GetTradeStatus/v1/?tradeid=${tradeId}&access_token=TOK`, secret: 'TOK' }),
  }, {
    prove: async (job) => { jobs.push(job); return { accepted: true, reason: null }; },
    open: async () => { lifecycle.push('open'); },
    close: async () => { lifecycle.push('close'); },
  });
  return { jobs, lifecycle };
}

test('nothing to prove: the prover page is never opened', async () => {
  for (const [status, body] of [
    [200, { verifier: null, items: [] }],
    [200, { verifier: '/notary', items: [] }],
    [404, { error: 'Not found' }], // a backend without the endpoint
    [401, {}],
  ] as const) {
    todoStatus = status;
    todo = body;
    assert.deepEqual(await pass(), { jobs: [], lifecycle: [] });
  }
});

test('a notary address that is not csboard is refused with its items', async () => {
  todoStatus = 200;
  todo = { verifier: 'wss://evil.example/notary', items: [{ orderId: 'o1', tradeOfferId: '9001', tradeId: '7001', token: 't1' }] };
  assert.deepEqual(await pass(), { jobs: [], lifecycle: [] });
});

test('each asked order is proved with its own ticket; the page is closed after', async () => {
  todoStatus = 200;
  todo = {
    verifier: '/notary',
    items: [
      { orderId: 'o1', tradeOfferId: '9001', tradeId: null, token: 't1' },
      // Steam's read gives no trade id here: csboard's copy is used.
      { orderId: 'o2', tradeOfferId: '9002', tradeId: '7002', token: 't2' },
      // Not accepted yet and nothing on file: skipped, not guessed.
      { orderId: 'o3', tradeOfferId: '9003', tradeId: null, token: 't3' },
      // Malformed rows never reach the prover.
      { orderId: 'o4', tradeOfferId: 'abc', tradeId: null, token: 't4' },
      { orderId: 'o5', tradeOfferId: '9005', tradeId: null, token: '' },
    ],
  };
  const { jobs, lifecycle } = await pass({ tradeIdByOffer: { '9001': '7001' } });
  assert.deepEqual(jobs.map((job) => [job.token, job.uri]), [
    ['t1', '/IEconService/GetTradeStatus/v1/?tradeid=7001&access_token=TOK'],
    ['t2', '/IEconService/GetTradeStatus/v1/?tradeid=7002&access_token=TOK'],
  ]);
  assert.ok(jobs.every((job) => job.verifier === 'wss://csboard.trade/notary' && job.secret === 'TOK'));
  assert.deepEqual(lifecycle, ['open', 'close']);
});

test('one failed proof does not stop the next, and the page still closes', async () => {
  todoStatus = 200;
  todo = {
    verifier: '/notary',
    items: [
      { orderId: 'o1', tradeOfferId: '9001', tradeId: '7001', token: 't1' },
      { orderId: 'o2', tradeOfferId: '9002', tradeId: '7002', token: 't2' },
    ],
  };
  const seen: string[] = [];
  const lifecycle: string[] = [];
  await runNotaryProofs({
    readTradeOfferTradeId: async () => null,
    notarizeTradeStatus: (tradeId, prove) => prove({ uri: `/x?tradeid=${tradeId}`, secret: 'TOK' }),
  }, {
    prove: async (job) => {
      seen.push(job.token);
      if (job.token === 't1') throw new Error('notary unreachable');
      return { accepted: false, reason: 'steam_http_403' };
    },
    open: async () => { lifecycle.push('open'); },
    close: async () => { lifecycle.push('close'); },
  });
  assert.deepEqual(seen, ['t1', 't2']);
  assert.deepEqual(lifecycle, ['open', 'close']);
});
