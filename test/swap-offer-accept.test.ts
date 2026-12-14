/*
  «Принять» on a swap's offer (1.1.44): accepted only on the user's press, only
  the offer csboard's record names, only when Steam's own read matches it.
  Pinned here: the rule (the server's, word for word), the page command's exact
  envelope, and the press from csboard's task to the tab and back.
*/

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  dispatchExternalMessage,
  type ExternalPairAndEnableHandlers,
  type ExternalSyncHandlers,
} from '../src/background/external-router.ts';
import { acceptSwapOffer, type SwapAcceptDeps } from '../src/background/swap-offer-accept.ts';
import { acceptVerdict, readAcceptTask, type AcceptOfferRead, type AcceptTask } from '../src/shared/swap-offer-accept.ts';
import type { GiftTabAcceptCommand, GiftTabAcceptResult } from '../src/shared/p2p-send-protocol.ts';

const BOT = '76561198000000001';
const OFFER = '9503442507';
const row = (assetid: string, over: Partial<{ appid: string; contextid: string; amount: string }> = {}) =>
  ({ assetid, appid: '730', contextid: '2', amount: '1', ...over });
const read = (over: Partial<AcceptOfferRead> = {}): AcceptOfferRead =>
  ({ state: 2, partnerSteamId: BOT, given: [], received: [row('a1')], ...over });
const take: AcceptTask = { tradeOfferId: OFFER, side: 'take', partnerSteamId: BOT, saleItems: null };
const give: AcceptTask = { tradeOfferId: OFFER, side: 'give', partnerSteamId: BOT, saleItems: [{ assetId: 's1', appId: 730 }] };

/* ── the rule ─────────────────────────────────────────────────────────────── */

test('a delivery from the named bot is accepted only while Active', () => {
  assert.deepEqual(acceptVerdict(read(), take), { do: 'accept' });
  assert.deepEqual(acceptVerdict(read({ state: 9 }), take), { do: 'wait' });
  assert.deepEqual(acceptVerdict(null, take), { do: 'wait' });
  assert.deepEqual(acceptVerdict(read({ state: 3 }), take), { do: 'closed', taken: true });
  assert.deepEqual(acceptVerdict(read({ state: 7 }), take), { do: 'closed', taken: false });
});

test('another sender, a delivery that asks items, a sale with other items: refused', () => {
  assert.deepEqual(acceptVerdict(read({ partnerSteamId: '76561198000000666' }), take), { do: 'refuse', code: 'sender_mismatch' });
  assert.deepEqual(acceptVerdict(read({ given: [row('mine')] }), take), { do: 'refuse', code: 'asks_items' });
  assert.deepEqual(acceptVerdict(read({ received: [] }), take), { do: 'refuse', code: 'unexpected_shape' });
  assert.deepEqual(acceptVerdict(read({ given: [row('s1')], received: [] }), give), { do: 'accept' });
  for (const bad of [row('s2'), row('s1', { appid: '570' }), row('s1', { contextid: '' }), row('s1', { amount: '2' })]) {
    assert.deepEqual(acceptVerdict(read({ given: [bad], received: [] }), give), { do: 'refuse', code: 'other_items' });
  }
  assert.deepEqual(acceptVerdict(read({ given: [row('s1'), row('s1')], received: [] }), give), { do: 'refuse', code: 'other_items' });
});

test('csboard task is read strictly: wrong offer id, side, sender or sale rows are no task', () => {
  assert.deepEqual(readAcceptTask({ tradeOfferId: OFFER, side: 'take', partnerSteamId: BOT, saleItems: null }, OFFER), take);
  assert.equal(readAcceptTask({ tradeOfferId: '9503442508', side: 'take', partnerSteamId: BOT }, OFFER), null);
  assert.equal(readAcceptTask({ tradeOfferId: OFFER, side: 'both' }, OFFER), null);
  assert.equal(readAcceptTask({ tradeOfferId: OFFER, side: 'take', partnerSteamId: 'skinsback' }, OFFER), null);
  assert.equal(readAcceptTask({ tradeOfferId: OFFER, side: 'give', partnerSteamId: BOT, saleItems: [] }, OFFER), null);
  assert.equal(readAcceptTask({ tradeOfferId: OFFER, side: 'give', partnerSteamId: BOT, saleItems: [{ assetId: 's1', appId: '730' }] }, OFFER), null);
  assert.deepEqual(readAcceptTask({ tradeOfferId: OFFER, side: 'take', partnerSteamId: null }, OFFER)?.partnerSteamId, null);
});

/* ── the press ────────────────────────────────────────────────────────────── */

function pressHarness(opts: {
  task?: { status: number; body: unknown };
  read?: AcceptOfferRead | null | Error;
  tab?: GiftTabAcceptResult;
}) {
  const calls = { tabs: [] as GiftTabAcceptCommand[], reports: [] as unknown[], urls: [] as string[] };
  const deps: SwapAcceptDeps = {
    apiBase: async () => 'https://csboard.test/api',
    fetchImpl: (async (input: string, init?: RequestInit) => {
      calls.urls.push(String(input));
      if (String(input).includes('/offer-accept-result')) {
        calls.reports.push(JSON.parse(String(init?.body)));
        return new Response('{"ok":true}', { status: 200 });
      }
      const t = opts.task ?? { status: 200, body: { tradeOfferId: OFFER, side: 'take', partnerSteamId: BOT, saleItems: null } };
      return new Response(JSON.stringify(t.body), { status: t.status });
    }) as unknown as typeof fetch,
    readOffer: async () => {
      if (opts.read instanceof Error) throw opts.read;
      return opts.read === undefined ? read() : opts.read;
    },
    acceptInTab: async (command) => {
      calls.tabs.push(command);
      return opts.tab ?? { ok: true, tradeId: '1' };
    },
  };
  return { deps, calls };
}

test('the press asks csboard for the offer, accepts it in a tab, and reports what Steam took', async () => {
  const { deps, calls } = pressHarness({});
  assert.deepEqual(await acceptSwapOffer('cswap1', OFFER, deps), { result: 'accepted' });
  assert.equal(calls.urls[0], `https://csboard.test/api/p2p/ext/accept-task/cswap1/${OFFER}`);
  assert.deepEqual(calls.tabs, [{ type: 'CSBOARD_GIFT_TAB_ACCEPT', steamTradeOfferId: OFFER, partnerSteamId: BOT }]);
  assert.deepEqual(calls.reports, [{ swapId: 'cswap1', tradeOfferId: OFFER, result: 'accepted' }]);
});

test('a sale accepted on the press waits for the phone, or for the email', async () => {
  const task = { status: 200, body: { tradeOfferId: OFFER, side: 'give', partnerSteamId: BOT, saleItems: [{ assetId: '53951306769', appId: 730 }] } };
  const saleRead = read({ given: [row('53951306769')], received: [] });
  let h = pressHarness({ task, read: saleRead, tab: { ok: false, code: 'NEEDS_CONFIRMATION' } });
  assert.deepEqual(await acceptSwapOffer('cswap1', OFFER, h.deps), { result: 'needs_phone' });
  h = pressHarness({ task, read: saleRead, tab: { ok: false, code: 'NEEDS_CONFIRMATION', detail: 'email' } });
  assert.deepEqual(await acceptSwapOffer('cswap1', OFFER, h.deps), { result: 'needs_email' });
  assert.equal(h.calls.reports.length, 1);
});

test('csboard refusing the offer, or the off switch, means no Steam read and no tab', async () => {
  for (const [status, code] of [[404, 'not_found'], [409, 'disabled'], [401, 'not_signed_in_csboard']] as const) {
    const { deps, calls } = pressHarness({ task: { status, body: { code } } });
    assert.deepEqual(await acceptSwapOffer('cswap1', OFFER, deps), { result: 'refused', code });
    assert.equal(calls.tabs.length, 0);
  }
});

test('not signed in to Steam here, not active yet, or not the described offer: answered, nothing accepted, nothing reported', async () => {
  const cases: Array<[Parameters<typeof pressHarness>[0], unknown]> = [
    [{ read: new Error('NO_STEAM_SESSION') }, { result: 'no_session' }],
    [{ read: new Error('Steam HTTP 500') }, { result: 'refused', code: 'steam_unreachable' }],
    [{ read: read({ state: 9 }) }, { result: 'not_active', code: 'confirming' }],
    [{ read: read({ state: 6 }) }, { result: 'not_active', code: 'offer_closed' }],
    [{ read: read({ given: [row('mine')] }) }, { result: 'refused', code: 'asks_items' }],
  ];
  for (const [opts, expected] of cases) {
    const { deps, calls } = pressHarness(opts);
    assert.deepEqual(await acceptSwapOffer('cswap1', OFFER, deps), expected);
    assert.equal(calls.tabs.length, 0);
    assert.equal(calls.reports.length, 0);
  }
});

test('a tab that could not accept is refused (the site then asks the server); nothing is reported', async () => {
  const { deps, calls } = pressHarness({ tab: { ok: false, code: 'TAB_UNREACHABLE' } });
  assert.deepEqual(await acceptSwapOffer('cswap1', OFFER, deps), { result: 'refused', code: 'tab_unreachable' });
  assert.equal(calls.reports.length, 0);
});

/* ── the page command ─────────────────────────────────────────────────────── */

const pairingHandlers: ExternalPairAndEnableHandlers = {
  async isPaired() { return false; },
  async pair() { throw new Error('not here'); },
  async enablePortfolioSync() { throw new Error('not here'); },
  async syncNow() { throw new Error('not here'); },
  async disablePortfolioSync() {},
};

function routerHarness(outcome: unknown = { result: 'accepted' }) {
  const asked: Array<[string, string]> = [];
  const syncHandlers: ExternalSyncHandlers = {
    async requestManualSync() { return { started: true }; },
    async readSyncStatus() { return { paired: false, syncState: 'idle' }; },
    async sendTradeForOrder() { throw new Error('not here'); },
    async trackTradesNow() { throw new Error('not here'); },
    async requestSteamAccess() { throw new Error('not here'); },
    async sendTopUpDeal() { throw new Error('not here'); },
    async runTradeTask() { throw new Error('not here'); },
    async acceptSwapOffer(swapId: string, offerId: string) {
      asked.push([swapId, offerId]);
      return outcome as never;
    },
  };
  const dispatch = (message: unknown, origin: string | null = 'https://csboard.com') =>
    dispatchExternalMessage(message, origin, {
      statusAllowedOrigins: new Set(['https://csboard.com', 'https://csboard.trade']),
      pairingAllowedOrigins: new Set(['https://csfolder.com']),
      syncAllowedOrigins: new Set(['https://csboard.com', 'https://csboard.trade']),
      extensionVersion: '1.1.44',
      handlers: pairingHandlers,
      syncHandlers,
    });
  return { asked, dispatch };
}

const command = (overrides: Record<string, unknown> = {}) => ({
  version: 1,
  type: 'SWAP_ACCEPT_OFFER',
  requestId: 'acc_req_01',
  payload: { swapId: 'cmuay9no6', offerId: OFFER },
  ...overrides,
});

test('the exact envelope reaches the handler and its answer comes back as data', async () => {
  const { asked, dispatch } = routerHarness({ result: 'needs_phone' });
  assert.deepEqual(await dispatch(command()), {
    version: 1, requestId: 'acc_req_01', ok: true, data: { acceptResult: 'needs_phone', code: null },
  });
  assert.deepEqual(asked, [['cmuay9no6', OFFER]]);
  assert.equal((await dispatch(command(), 'https://csboard.trade')).ok, true);
});

test('a handler answer off the vocabulary is rebuilt, never forwarded', async () => {
  const { dispatch } = routerHarness({ result: 'yes!', code: 'Some <b>html</b>', steamId: '7656' });
  assert.deepEqual(await dispatch(command()), {
    version: 1, requestId: 'acc_req_01', ok: true, data: { acceptResult: 'refused', code: null },
  });
});

test('extra keys, a sender or items from the page, bad ids or a foreign origin are refused before the handler', async () => {
  const { asked, dispatch } = routerHarness();
  const refused = [
    command({ extra: true }),
    command({ payload: { swapId: 'cmuay9no6', offerId: OFFER, partnerSteamId: BOT } }),
    command({ payload: { swapId: 'cmuay9no6', offerId: OFFER, side: 'take' } }),
    command({ payload: { swapId: 'cmuay9no6' } }),
    command({ payload: { offerId: OFFER } }),
    command({ payload: { swapId: 'cmuay9no6', offerId: '12345' } }),
    command({ payload: { swapId: 'cmuay9no6', offerId: 9503442507 } }),
    command({ payload: { swapId: '../x', offerId: OFFER } }),
    command({ payload: { swapId: 'x'.repeat(65), offerId: OFFER } }),
    command({ payload: [OFFER] }),
    command({ payload: null }),
    command({ requestId: 'bad id' }),
  ];
  for (const message of refused) {
    const response = await dispatch(message);
    assert.equal(response.ok, false, JSON.stringify(message));
    assert.equal((response as { error: { code: string } }).error.code, 'INVALID_MESSAGE', JSON.stringify(message));
  }
  for (const origin of ['https://csfolder.com', 'https://steamcommunity.com', null]) {
    const response = await dispatch(command(), origin);
    assert.equal((response as { error: { code: string } }).error.code, 'UNAUTHORIZED_ORIGIN', String(origin));
  }
  assert.deepEqual(asked, []);
});
