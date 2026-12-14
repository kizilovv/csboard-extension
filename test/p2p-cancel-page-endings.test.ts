/*
  1.1.47: the cancellation pass fed from Steam's «sent offers» page.

  With no token, the pass's list of offers is the page's: FINISHED offers only
  (shared/steam-sent-offers-page.ts). An offer still open is simply not in it,
  and the one-offer read that would settle it needs the token and throws.
  Pinned here: such an offer is neither cancelled nor confirmed (missing is
  not dead), an ending the page does state is believed exactly as the token's
  would be, and an accepted offer is never confirmed as cancelled.
*/

import assert from 'node:assert/strict';
import test, { before, beforeEach } from 'node:test';

import { offersOrPageEndings } from '../src/background/p2p-offers-fallback.ts';
import { GatewayPayloadError } from '../src/shared/gateway-dto.ts';

const local: Record<string, unknown> = {};
const confirmed: string[] = [];
const tabsOpened: string[] = [];
let queue: Array<{ orderId: string; steamTradeOfferId: string }> = [];

(globalThis as Record<string, unknown>)['chrome'] = {
  storage: {
    local: {
      get: async (keys: string | string[]) => {
        const out: Record<string, unknown> = {};
        for (const key of Array.isArray(keys) ? keys : [keys]) if (key in local) out[key] = local[key];
        return out;
      },
      set: async (values: Record<string, unknown>) => { Object.assign(local, values); },
      remove: async () => {},
    },
  },
  runtime: { id: 'cancel-page-test', getManifest: () => ({ version: '0.0.0-test' }) },
  alarms: { create() {} },
  tabs: {
    create: async ({ url }: { url: string }) => { tabsOpened.push(url); return { id: tabsOpened.length }; },
    sendMessage: async () => ({ ok: true }),
    remove: async () => {},
  },
};

globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
  const url = String(input);
  if (url.includes('/p2p/ext/pending-cancellations')) {
    return new Response(JSON.stringify({ orders: queue }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  if (url.includes('/p2p/ext/confirm-cancel')) {
    confirmed.push(JSON.parse(String(init?.body)).orderId);
    return new Response('{}', { status: 200 });
  }
  return new Response('', { status: 200 });
}) as typeof fetch;

let runP2PCancellations: typeof import('../src/background/p2p-trade-cancel.ts').runP2PCancellations;
before(async () => {
  ({ runP2PCancellations } = await import('../src/background/p2p-trade-cancel.ts'));
});

beforeEach(() => {
  for (const key of Object.keys(local)) delete local[key];
  confirmed.length = 0;
  tabsOpened.length = 0;
});

const noToken = () => new GatewayPayloadError('INVALID_PAYLOAD', { reason: 'steam-store-config-unreadable' });

/** The pass's list read as the service worker wires it: the token first, the page's endings when there is none. */
function listFromPage(endings: Array<{ offerId: string; state: number }>) {
  return async () => (await offersOrPageEndings(
    async () => { throw noToken(); },
    async () => endings.map((ending) => ({ ...ending, partnerAccountId: null })),
    (ending) => ({ offerId: ending.offerId, state: ending.state }),
  )).offers;
}

test('an offer the page does not list (still open) is neither cancelled nor confirmed', async () => {
  queue = [{ orderId: 'o-open', steamTradeOfferId: '9519713033' }];
  let singleReads = 0;
  await runP2PCancellations(
    listFromPage([{ offerId: '9519000002', state: 6 }]),
    async () => { singleReads += 1; throw noToken(); },
  );
  assert.deepEqual(confirmed, []);
  assert.deepEqual(tabsOpened, [], 'no cancel was attempted on an offer whose state nobody read');
  assert.equal(singleReads, 1);
});

test('an ending the page states is believed: a cancelled or declined offer is confirmed, an accepted one never', async () => {
  queue = [
    { orderId: 'o-cancelled', steamTradeOfferId: '9519000002' },
    { orderId: 'o-declined', steamTradeOfferId: '9519823555' },
    { orderId: 'o-accepted', steamTradeOfferId: '9519000001' },
  ];
  await runP2PCancellations(
    listFromPage([
      { offerId: '9519000002', state: 6 },
      { offerId: '9519823555', state: 7 },
      { offerId: '9519000001', state: 3 },
    ]),
    async () => { throw noToken(); },
  );
  assert.deepEqual([...confirmed].sort(), ['o-cancelled', 'o-declined']);
  assert.deepEqual(tabsOpened, []);
});

test('no token and no page: the pass stops before it touches anything', async () => {
  queue = [{ orderId: 'o-open', steamTradeOfferId: '9519713033' }];
  await runP2PCancellations(
    async () => (await offersOrPageEndings(
      async () => { throw noToken(); },
      async () => { throw new GatewayPayloadError('INVALID_PAYLOAD', { reason: 'steam-session-unavailable' }); },
      (ending) => ({ offerId: ending.offerId, state: ending.state }),
    )).offers,
    async () => { throw noToken(); },
  );
  assert.deepEqual(confirmed, []);
  assert.deepEqual(tabsOpened, []);
});
