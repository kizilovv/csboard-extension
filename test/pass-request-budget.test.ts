/*
  What a pass costs csboard (1.1.42).

  Measured on 17.11.2026: the seller's sales were read five times a pass by
  four modules, and a notary route the backend does not have was asked for on
  every pass. Pinned here: one read per scope per pass, a fresh one for the
  next pass, and a 404 from the notary remembered for six hours and no longer.
*/

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test, { before, beforeEach } from 'node:test';

const store: Record<string, unknown> = {};
const requests: string[] = [];
let salesStatus = 200;
let notaryStatus = 404;
let failNetwork = false;

(globalThis as Record<string, unknown>)['chrome'] = {
  storage: {
    local: {
      get: async (key: string) => (key in store ? { [key]: store[key] } : {}),
      set: async (values: Record<string, unknown>) => { Object.assign(store, values); },
      remove: async () => {},
    },
  },
  runtime: { id: 'budget-test', getManifest: () => ({ version: '0.0.0-test' }) },
  alarms: { get: async () => undefined, create: async () => {} },
};

globalThis.fetch = (async (input: string | URL) => {
  const url = new URL(String(input));
  if (url.pathname.endsWith('/extension/exchange-rates')) return new Response('{}', { status: 200 });
  requests.push(url.pathname + url.search);
  if (failNetwork) throw new TypeError('Failed to fetch');
  if (url.pathname.endsWith('/p2p/my/sales')) {
    return new Response(JSON.stringify([{ orderId: `order-${url.searchParams.get('scope')}` }]), {
      status: salesStatus, headers: { 'Content-Type': 'application/json' },
    });
  }
  if (url.pathname.endsWith('/p2p/ext/notary/todo')) {
    return new Response(JSON.stringify({ error: 'Not found' }), { status: notaryStatus });
  }
  return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } });
}) as typeof fetch;

let sales: typeof import('../src/background/csboard-sales-read.ts');
let notary: typeof import('../src/background/p2p-notary.ts');
before(async () => {
  sales = await import('../src/background/csboard-sales-read.ts');
  notary = await import('../src/background/p2p-notary.ts');
});
beforeEach(() => {
  for (const key of Object.keys(store)) delete store[key];
  requests.length = 0;
  salesStatus = 200;
  notaryStatus = 404;
  failNetwork = false;
  // Leave no pass open from a test that failed half-way.
  for (let i = 0; i < 4; i++) sales.endMySalesPass();
});
const BASE = 'https://csboard.com/api';
const salesRequests = () => requests.filter((r) => r.startsWith('/api/p2p/my/sales'));

test('five askers in one pass make one request per scope, and each reads the whole answer', async () => {
  sales.beginMySalesPass();
  const answers = await Promise.all([
    sales.fetchMySales(BASE, 'watch'),
    sales.fetchMySales(BASE, 'delivery'),
    sales.fetchMySales(BASE, 'delivery'),
    sales.fetchMySales(BASE, 'watch'),
    sales.fetchMySales(BASE, 'delivery'),
  ]);
  assert.deepEqual(salesRequests().sort(), ['/api/p2p/my/sales?scope=delivery', '/api/p2p/my/sales?scope=watch']);
  // Every caller gets its own readable body, as from its own fetch.
  const bodies = await Promise.all(answers.map((answer) => answer.json()));
  assert.deepEqual(bodies.map((body) => (body as Array<{ orderId: string }>)[0]?.orderId), [
    'order-watch', 'order-delivery', 'order-delivery', 'order-watch', 'order-delivery',
  ]);
  assert.ok(answers.every((answer) => answer.ok && answer.status === 200));
});

test('the next pass reads again', async () => {
  sales.beginMySalesPass();
  await sales.fetchMySales(BASE, 'watch');
  sales.endMySalesPass();
  sales.beginMySalesPass();
  await sales.fetchMySales(BASE, 'watch');
  assert.equal(salesRequests().length, 2);
});

test('outside a pass nothing is shared: every asker goes to csboard, as before', async () => {
  // The sales badge on its own alarm, or a check made right after a sale.
  await sales.fetchMySales(BASE, 'delivery');
  await sales.fetchMySales(BASE, 'delivery');
  assert.equal(salesRequests().length, 2);
  // And what a pass held is gone the moment it ends.
  sales.beginMySalesPass();
  await sales.fetchMySales(BASE, 'delivery');
  sales.endMySalesPass();
  await sales.fetchMySales(BASE, 'delivery');
  assert.equal(salesRequests().length, 4);
});

test('a pass a page asked for while another is running reads afresh', async () => {
  sales.beginMySalesPass();
  await sales.fetchMySales(BASE, 'watch');
  sales.beginMySalesPass();
  await sales.fetchMySales(BASE, 'watch');
  sales.endMySalesPass();
  // The first pass is still running and still shares.
  await sales.fetchMySales(BASE, 'watch');
  sales.endMySalesPass();
  assert.equal(salesRequests().length, 3);
});

test('a signed-out answer is shared as it is; a request that failed is not kept', async () => {
  salesStatus = 401;
  sales.beginMySalesPass();
  const [first, second] = await Promise.all([sales.fetchMySales(BASE, 'delivery'), sales.fetchMySales(BASE, 'delivery')]);
  assert.equal(first.ok, false);
  assert.equal(second.status, 401);
  assert.equal(salesRequests().length, 1);
  sales.endMySalesPass();
  sales.beginMySalesPass();
  requests.length = 0;
  failNetwork = true;
  await assert.rejects(sales.fetchMySales(BASE, 'watch'));
  failNetwork = false;
  salesStatus = 200;
  const retried = await sales.fetchMySales(BASE, 'watch');
  assert.equal(retried.ok, true);
  assert.equal(salesRequests().length, 2);
});

test('the pass forgets the held sales before its steps, and no module fetches them on its own', () => {
  const read = (name: string) => readFileSync(new URL(`../src/background/${name}`, import.meta.url), 'utf8');
  const worker = read('service-worker.ts');
  const pass = worker.slice(worker.indexOf('async function runP2PTrackingPass()'), worker.indexOf('async function performP2PTrackingPass()'));
  assert.match(pass, /beginMySalesPass\(\);[\s\S]*await performP2PTrackingPass\(\);[\s\S]*finally \{[\s\S]*endMySalesPass\(\);/);
  for (const name of ['p2p-trade-tracker.ts', 'p2p-scam-guard.ts', 'p2p-sales-badge.ts', 'service-worker.ts']) {
    assert.doesNotMatch(read(name), /fetch\(`\$\{base\}\/p2p\/my\/sales/, `${name} reads the sales with its own fetch`);
  }
});

test('a notary route that is not there is asked for once in six hours', async () => {
  const source = readFileSync(new URL('../src/background/p2p-notary.ts', import.meta.url), 'utf8');
  const run = /export async function (run\w+)\(/.exec(source)?.[1];
  assert.ok(run, 'the notary entry point was not found');
  const entry = (notary as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>)[run];
  const call = () => entry({}).catch(() => undefined);
  await call();
  await call();
  await call();
  assert.equal(requests.filter((r) => r === '/api/p2p/ext/notary/todo').length, 1);
  const until = store[notary.NOTARY_ABSENT_KEY] as number;
  assert.ok(until > Date.now() + notary.NOTARY_ABSENT_MS - 5_000 && until <= Date.now() + notary.NOTARY_ABSENT_MS);
  // Six hours on, it asks again.
  store[notary.NOTARY_ABSENT_KEY] = Date.now() - 1;
  await call();
  assert.equal(requests.filter((r) => r === '/api/p2p/ext/notary/todo').length, 2);
});

test('only a 404 is remembered: signed out or a server fault asks again next pass', async () => {
  const source = readFileSync(new URL('../src/background/p2p-notary.ts', import.meta.url), 'utf8');
  const run = /export async function (run\w+)\(/.exec(source)?.[1] as string;
  const entry = (notary as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>)[run];
  for (const status of [401, 500]) {
    notaryStatus = status;
    await entry({}).catch(() => undefined);
    await entry({}).catch(() => undefined);
  }
  assert.equal(requests.filter((r) => r === '/api/p2p/ext/notary/todo').length, 4);
  assert.equal(store[notary.NOTARY_ABSENT_KEY], undefined);
  // A stored time further out than the hold is a clock that moved: ask.
  notaryStatus = 404;
  store[notary.NOTARY_ABSENT_KEY] = Date.now() + 10 * notary.NOTARY_ABSENT_MS;
  requests.length = 0;
  await entry({}).catch(() => undefined);
  assert.equal(requests.filter((r) => r === '/api/p2p/ext/notary/todo').length, 1);
});
