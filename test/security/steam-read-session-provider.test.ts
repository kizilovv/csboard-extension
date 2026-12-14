import assert from 'node:assert/strict';
import test from 'node:test';

import { generateHex } from '@csfloat/cs2-inspect-serializer';

import { MAX_PORTFOLIO_OFFERS_PER_RUN } from '../../src/shared/gateway-dto';
import {
  STEAM_OFFERS_TRUNCATED_WARNING,
  createSteamReadSessionProvider,
} from '../../src/background/steam-read-session-provider';

const STEAM_ID = '76561198000000000';

/** A Steam-shaped token: a JWT naming the account it belongs to and when it dies. */
function steamJwt(expiresAtMs: number, tag = 'a', steamId: string = STEAM_ID): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${part({ typ: 'JWT', alg: 'EdDSA' })}.` +
    `${part({ sub: steamId, exp: Math.floor(expiresAtMs / 1_000) })}.${tag.repeat(40)}`;
}

/** One that outlives any clock a test sets. */
function liveJwt(tag: string): string {
  return steamJwt(4_000_000_000_000, tag);
}

/** The store's points-shop config, where the token lives since 2026-11-25. */
function storeConfig(url: string, data: unknown): Response {
  const response = new Response(JSON.stringify({ success: 1, data }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
  Object.defineProperty(response, 'url', { value: url });
  return response;
}

function tokenPageWith(url: string, token: string): Response {
  return storeConfig(url, { webapi_token: token });
}

function tokenPage(url: string): Response {
  return tokenPageWith(url, liveJwt('p'));
}

function rawOffer(offerId: number, createdAt: number): Record<string, unknown> {
  return {
    tradeofferid: String(offerId),
    accountid_other: '123456',
    // 3 = Accepted: the only state the portfolio carries, so the cap and
    // ordering behaviour must be exercised with a record that survives the
    // state filter.
    trade_offer_state: 3,
    tradeid: String(10_000 + offerId),
    message: offerId % 2 === 0
      ? 'Order completed via CSFloat.com'
      : 'BUFF163 purchase delivery',
    time_created: createdAt,
    items_to_give: [],
    items_to_receive: [],
  };
}

function rawTradeItem(assetId: string, contextId: string): Record<string, unknown> {
  return {
    appid: '730',
    contextid: contextId,
    assetid: assetId,
    classid: '100',
    instanceid: '0',
    amount: '1',
  };
}

test('Steam trade history uses post-trade ids only for received items', async () => {
  const given = {
    ...rawTradeItem('101', '2'),
    new_assetid: '901',
    new_contextid: '16',
  };
  const received = {
    ...rawTradeItem('202', '2'),
    new_assetid: '902',
    new_contextid: '16',
  };
  const receivedWithInvalidNewPair = {
    ...rawTradeItem('203', '2'),
    new_assetid: 'not-an-asset-id',
    new_contextid: '16',
  };
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.startsWith('https://store.steampowered.com/')) return tokenPage(url);
    assert.match(url, /IEconService\/GetTradeHistory\/v1/);
    return new Response(JSON.stringify({
      response: {
        descriptions: [],
        trades: [{
          tradeid: '3001',
          steamid_other: '76561198000000001',
          time_init: 1_700_000_001,
          assets_given: [given],
          assets_received: [received, receivedWithInvalidNewPair],
        }],
      },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;

  const result = await createSteamReadSessionProvider({ steamId: STEAM_ID, fetchImpl })
    .readRecentTrades();

  assert.deepEqual(result.trades[0]?.itemsGiven[0], {
    appId: '730',
    contextId: '2',
    assetId: '101',
    classId: '100',
    instanceId: '0',
    amount: '1',
  });
  // The post-trade pair is the item's identity; the id it carried in the
  // GIVER's inventory rides alongside, because that is the id a csboard order
  // names its skin by and the buyer's history is how a delivery gets proven
  // when the seller's browser is shut.
  assert.deepEqual(result.trades[0]?.itemsReceived[0], {
    appId: '730',
    contextId: '16',
    assetId: '902',
    originalAssetId: '202',
    classId: '100',
    instanceId: '0',
    amount: '1',
  });
  assert.deepEqual(result.trades[0]?.itemsReceived[1], {
    appId: '730',
    contextId: '2',
    assetId: '203',
    classId: '100',
    instanceId: '0',
    amount: '1',
  });
});

test('Steam trade facts retain the trusted icon needed for exact phase identity', async () => {
  const iconPath = `phaseEvidence_${'a'.repeat(80)}/96fx96f`;
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.startsWith('https://store.steampowered.com/')) return tokenPage(url);
    return new Response(JSON.stringify({
      response: {
        descriptions: [{
          classid: '100',
          instanceid: '0',
          market_hash_name: '★ Karambit | Doppler (Factory New)',
          icon_url: iconPath,
        }],
        trades: [{
          tradeid: '3002',
          steamid_other: '76561198000000001',
          time_init: 1_700_000_002,
          assets_given: [rawTradeItem('102', '2')],
          assets_received: [],
        }],
      },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;

  const result = await createSteamReadSessionProvider({ steamId: STEAM_ID, fetchImpl })
    .readRecentTrades();

  assert.deepEqual(result.trades[0]?.itemsGiven[0], {
    appId: '730',
    contextId: '2',
    assetId: '102',
    classId: '100',
    instanceId: '0',
    amount: '1',
    marketHashName: '★ Karambit | Doppler (Factory New)',
    iconUrl: `https://community.cloudflare.steamstatic.com/economy/image/${iconPath}`,
  });
});

test('Steam trade history sends the real cursor and exposes pagination metadata', async () => {
  let apiUrl = '';
  const fetchImpl = (async (input: RequestInfo | URL) => {
    apiUrl = String(input);
    return new Response(JSON.stringify({
      response: {
        more: 1,
        total_trades: 114,
        descriptions: [],
        trades: [{
          tradeid: '3003',
          steamid_other: '76561198000000001',
          time_init: 1_699_999_999,
          assets_given: [],
          assets_received: [],
        }],
      },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
  const provider = createSteamReadSessionProvider({ steamId: STEAM_ID, fetchImpl });
  provider.offerAccessToken('a'.repeat(40), STEAM_ID);

  const result = await provider.readRecentTrades(50, {
    cursor: {
      startAfterTime: 1_700_000_000,
      startAfterTradeId: '3004',
    },
    includeTotal: true,
  });

  const query = new URL(apiUrl).searchParams;
  assert.equal(query.get('max_trades'), '50');
  assert.equal(query.get('start_after_time'), '1700000000');
  assert.equal(query.get('start_after_tradeid'), '3004');
  assert.equal(query.get('navigating_back'), 'false');
  assert.equal(query.get('include_failed'), 'false');
  assert.equal(query.get('include_total'), 'true');
  assert.equal(result.hasMore, true);
  assert.equal(result.totalTrades, 114);
  assert.equal(result.trades[0]?.tradeId, '3003');
});

test('a first-party token remains memory-usable across the hourly sync boundary', () => {
  let now = 2_000_000_000_000;
  const provider = createSteamReadSessionProvider({
    steamId: STEAM_ID,
    fetchImpl: (async () => {
      throw new Error('network must not be touched by the memory-only status check');
    }) as typeof fetch,
    now: () => now,
  });
  provider.offerAccessToken('a'.repeat(40), STEAM_ID);

  now += 61 * 60 * 1_000;
  assert.equal(provider.hasUsableAccessToken?.(), true);
});

test('explicit token refresh replaces the private credential without exposing it', async () => {
  const oldToken = 'a'.repeat(40);
  const freshToken = liveJwt('b');
  const requestedApiTokens: string[] = [];
  let tokenPageReads = 0;
  const provider = createSteamReadSessionProvider({
    steamId: STEAM_ID,
    fetchImpl: (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('https://store.steampowered.com/')) {
        tokenPageReads += 1;
        return tokenPageWith(url, freshToken);
      }
      requestedApiTokens.push(new URL(url).searchParams.get('access_token') ?? '');
      return new Response(JSON.stringify({
        response: { trades: [], descriptions: [], more: false, total_trades: 0 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch,
  });
  provider.offerAccessToken(oldToken, STEAM_ID);

  await provider.refreshAccessToken?.();
  await provider.readRecentTrades(1, { includeTotal: true });

  assert.equal(tokenPageReads, 1);
  assert.deepEqual(requestedApiTokens, [freshToken]);
  assert.equal('accessToken' in provider, false);
});

const EMPTY_HISTORY = JSON.stringify({
  response: { trades: [], descriptions: [], more: false, total_trades: 0 },
});

test('a page token past its own expiry is not accepted, however recently it was offered', async () => {
  // 2026-10-02: a Steam tab open since the day before kept offering the token
  // it loaded with. The worker stamped it fresh on every offer and every read
  // answered 403 for three hours, with the browser open and signed in.
  const now = 2_000_000_000_000;
  const dead = steamJwt(now - 60 * 60_000, 'd');
  const fresh = steamJwt(now + 20 * 60 * 60_000, 'f');
  const sentTokens: string[] = [];
  const provider = createSteamReadSessionProvider({
    steamId: STEAM_ID,
    now: () => now,
    fetchImpl: (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('https://store.steampowered.com/')) return tokenPageWith(url, fresh);
      sentTokens.push(new URL(url).searchParams.get('access_token') ?? '');
      return new Response(EMPTY_HISTORY, { status: 200 });
    }) as typeof fetch,
  });

  provider.offerAccessToken(dead, STEAM_ID);
  assert.equal(provider.hasUsableAccessToken?.(), false);

  await provider.readRecentTrades(1);
  assert.deepEqual(sentTokens, [fresh]);
});

test('a token that expires while held stops being usable without asking Steam', () => {
  let now = 2_000_000_000_000;
  const provider = createSteamReadSessionProvider({
    steamId: STEAM_ID,
    now: () => now,
    fetchImpl: (async () => {
      throw new Error('network must not be touched by the memory-only status check');
    }) as typeof fetch,
  });
  provider.offerAccessToken(steamJwt(now + 10 * 60_000), STEAM_ID);
  assert.equal(provider.hasUsableAccessToken?.(), true);

  now += 11 * 60_000;
  assert.equal(provider.hasUsableAccessToken?.(), false);
});

test('a token Steam refused is not taken back from a page', async () => {
  // No expiry to read here: Steam's answer is the only evidence, and it has to
  // be enough. The tab keeps offering the same token; the mint has a new one.
  const refused = 'r'.repeat(40);
  const minted = liveJwt('m');
  const sentTokens: string[] = [];
  let pageAsks = 0;
  const provider = createSteamReadSessionProvider({
    steamId: STEAM_ID,
    requestFirstPartyCredential: async () => {
      pageAsks += 1;
      return { token: refused, steamId: STEAM_ID };
    },
    fetchImpl: (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('https://store.steampowered.com/')) return tokenPageWith(url, minted);
      const token = new URL(url).searchParams.get('access_token') ?? '';
      sentTokens.push(token);
      return token === refused
        ? new Response('', { status: 403 })
        : new Response(EMPTY_HISTORY, { status: 200 });
    }) as typeof fetch,
  });
  provider.offerAccessToken(refused, STEAM_ID);

  await provider.readRecentTrades(1);
  assert.deepEqual(sentTokens, [refused, minted]);
  assert.equal(pageAsks, 1);

  // The tab offers it again four minutes later, as it always did.
  provider.offerAccessToken(refused, STEAM_ID);
  await provider.readRecentTrades(1);
  assert.deepEqual(sentTokens, [refused, minted, minted]);
});

test('a refusal Steam does not repeat is forgotten', async () => {
  const token = liveJwt('t');
  let apiCalls = 0;
  let pageReads = 0;
  const provider = createSteamReadSessionProvider({
    steamId: STEAM_ID,
    fetchImpl: (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('https://store.steampowered.com/')) {
        pageReads += 1;
        return tokenPageWith(url, token);
      }
      if (url.startsWith('https://login.steampowered.com/')) return new Response('', { status: 404 });
      apiCalls += 1;
      // One 403 out of nowhere, then Steam is itself again.
      return apiCalls === 1
        ? new Response('', { status: 403 })
        : new Response(EMPTY_HISTORY, { status: 200 });
    }) as typeof fetch,
  });
  provider.offerAccessToken(token, STEAM_ID);

  await provider.readRecentTrades(1);
  assert.equal(provider.hasUsableAccessToken?.(), true);

  await provider.readRecentTrades(1);
  assert.equal(apiCalls, 3);
  assert.equal(pageReads, 1);
});

test('while Steam refuses the session own token, the page is minted once a minute, not per read', async () => {
  let now = 2_000_000_000_000;
  const token = liveJwt('s');
  let pageReads = 0;
  const provider = createSteamReadSessionProvider({
    steamId: STEAM_ID,
    now: () => now,
    fetchImpl: (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('https://store.steampowered.com/')) {
        pageReads += 1;
        return tokenPageWith(url, token);
      }
      return new Response('', { status: 403 });
    }) as typeof fetch,
  });

  for (let read = 0; read < 3; read += 1) {
    await assert.rejects(provider.readRecentTrades(1), /INVALID_PAYLOAD/);
    now += 5_000;
  }
  assert.equal(pageReads, 1);
});

test('accepted Steam offers use post-trade ids only for received items', async () => {
  const offer = {
    ...rawOffer(30, 1_700_000_030),
    items_to_give: [{
      ...rawTradeItem('303', '2'),
      new_assetid: '903',
      new_contextid: '16',
    }],
    items_to_receive: [{
      ...rawTradeItem('404', '2'),
      new_assetid: '904',
      new_contextid: '16',
    }],
  };
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.startsWith('https://store.steampowered.com/')) return tokenPage(url);
    assert.match(url, /IEconService\/GetTradeOffers\/v1/);
    return new Response(JSON.stringify({
      response: {
        descriptions: [],
        trade_offers_received: [offer],
        trade_offers_sent: [],
      },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;

  const result = await createSteamReadSessionProvider({ steamId: STEAM_ID, fetchImpl })
    .readTradeOffers();

  assert.deepEqual(result.offers[0]?.itemsToGive[0], {
    appId: '730',
    contextId: '2',
    assetId: '303',
    classId: '100',
    instanceId: '0',
    amount: '1',
  });
  assert.deepEqual(result.offers[0]?.itemsToReceive[0], {
    appId: '730',
    contextId: '16',
    assetId: '904',
    originalAssetId: '404',
    classId: '100',
    instanceId: '0',
    amount: '1',
  });
});

test('Steam offer read returns the deterministic newest 1,000 with a safe warning', async () => {
  const allOffers = Array.from(
    { length: MAX_PORTFOLIO_OFFERS_PER_RUN + 2 },
    (_, index) => rawOffer(index + 1, 1_700_000_000),
  );
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.startsWith('https://store.steampowered.com/')) return tokenPage(url);
    assert.match(url, /IEconService\/GetTradeOffers\/v1/);
    return new Response(JSON.stringify({
      response: {
        descriptions: [],
        // Deliberately put the numerically oldest half first and split the
        // response: result ordering must not depend on Steam array ordering.
        trade_offers_received: allOffers.slice(0, 501),
        trade_offers_sent: allOffers.slice(501),
      },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
  const provider = createSteamReadSessionProvider({
    steamId: STEAM_ID,
    fetchImpl,
    now: () => 1_700_000_100_000,
  });

  const first = await provider.readTradeOffers();
  const second = await provider.readTradeOffers();

  assert.equal(first.complete, true);
  assert.equal(first.offers.length, MAX_PORTFOLIO_OFFERS_PER_RUN);
  assert.equal(first.warningCode, STEAM_OFFERS_TRUNCATED_WARNING);
  assert.equal(first.offers[0]?.offerId, '1002');
  assert.equal(first.offers.at(-1)?.offerId, '3');
  assert.deepEqual(
    second.offers.map((offer) => `${offer.createdAt}:${offer.offerId}:${offer.direction}`),
    first.offers.map((offer) => `${offer.createdAt}:${offer.offerId}:${offer.direction}`),
  );
});

test('Steam offer read omits the warning when the complete result is within the cap', async () => {
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.startsWith('https://store.steampowered.com/')) return tokenPage(url);
    return new Response(JSON.stringify({
      response: {
        descriptions: [],
        trade_offers_received: [rawOffer(7, 1_700_000_001)],
        trade_offers_sent: [],
      },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
  const result = await createSteamReadSessionProvider({ steamId: STEAM_ID, fetchImpl })
    .readTradeOffers();

  assert.equal(result.offers.length, 1);
  assert.equal(result.warningCode, undefined);
  assert.equal(result.offers[0]?.completedTradeId, '10007');
  assert.equal(result.offers[0]?.marketplaceHint, 'buff163');
});

test('Steam offer read omits invalid optional timestamps before portfolio validation', async () => {
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.startsWith('https://store.steampowered.com/')) return tokenPage(url);
    return new Response(JSON.stringify({
      response: {
        descriptions: [],
        trade_offers_received: [
          {
            ...rawOffer(7, 1_700_000_007),
            expiration_time: null,
            escrow_end_date: '1800000007',
          },
          {
            ...rawOffer(8, 1_700_000_008),
            expiration_time: '1800000008',
            escrow_end_date: 0,
          },
          {
            ...rawOffer(9, 1_700_000_009),
            expiration_time: '',
            escrow_end_date: null,
          },
          {
            ...rawOffer(10, 1_700_000_010),
            expiration_time: 10_000_000_000,
            escrow_end_date: 1_800_000_010_000,
          },
        ],
        trade_offers_sent: [],
      },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;

  const result = await createSteamReadSessionProvider({ steamId: STEAM_ID, fetchImpl })
    .readTradeOffers();

  assert.deepEqual(
    result.offers.map(({ offerId, expiresAt, escrowEndAt }) => ({
      offerId,
      expiresAt,
      escrowEndAt,
    })),
    [
      { offerId: '10', expiresAt: undefined, escrowEndAt: undefined },
      { offerId: '9', expiresAt: undefined, escrowEndAt: undefined },
      { offerId: '8', expiresAt: 1_800_000_008, escrowEndAt: undefined },
      { offerId: '7', expiresAt: undefined, escrowEndAt: 1_800_000_007 },
    ],
  );
});

test('Steam offer cap and warning count accepted rows only', async () => {
  const ignoredOffers = Array.from(
    { length: MAX_PORTFOLIO_OFFERS_PER_RUN + 2 },
    (_, index) => ({
      ...rawOffer(index + 1, 1_700_000_000 + index),
      trade_offer_state: index % 2 === 0 ? 6 : 7,
    }),
  );
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.startsWith('https://store.steampowered.com/')) return tokenPage(url);
    return new Response(JSON.stringify({
      response: {
        descriptions: [],
        trade_offers_received: ignoredOffers,
        trade_offers_sent: [rawOffer(2_000, 1_800_000_000)],
      },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;

  const result = await createSteamReadSessionProvider({ steamId: STEAM_ID, fetchImpl })
    .readTradeOffers();

  assert.deepEqual(result.offers.map((offer) => offer.offerId), ['2000']);
  assert.equal(result.warningCode, undefined);
});

test('Steam offer read derives only an allowlisted marketplace hint and never uploads the note', async () => {
  const offers = [
    { ...rawOffer(8, 1_700_000_008), message: 'https://csfloat.com/item/123 secret note' },
    { ...rawOffer(9, 1_700_000_009), message: 'ordinary private trade note' },
    { ...rawOffer(7, 1_700_000_007), message: 'buff or csfloat — not sure' },
    { ...rawOffer(10, 1_700_000_010), message: 'this skin needs a buff' },
    { ...rawOffer(11, 1_700_000_011), message: 'BUFF' },
    { ...rawOffer(12, 1_700_000_012), message: 'BUFF163 purchase delivery' },
    { ...rawOffer(13, 1_700_000_013), message: 'buff.163.com order' },
    { ...rawOffer(14, 1_700_000_014), message: 'buff.market order' },
    { ...rawOffer(15, 1_700_000_015), message: 'buffalo delivery' },
    { ...rawOffer(16, 1_700_000_016), message: 'buffering purchase' },
    { ...rawOffer(17, 1_700_000_017), message: 'CSGOFloat.com order' },
    { ...rawOffer(18, 1_700_000_018), message: 'BUFF163 plus CSGOFloat' },
    { ...rawOffer(19, 1_700_000_019), message: 'via buff' },
    { ...rawOffer(20, 1_700_000_020), message: 'buff order' },
  ];
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.startsWith('https://store.steampowered.com/')) return tokenPage(url);
    return new Response(JSON.stringify({
      response: {
        descriptions: [],
        trade_offers_received: offers,
        trade_offers_sent: [],
      },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;

  const result = await createSteamReadSessionProvider({ steamId: STEAM_ID, fetchImpl })
    .readTradeOffers();

  const marketplaceHints = Object.fromEntries(
    result.offers.map((offer) => [offer.offerId, offer.marketplaceHint]),
  );
  assert.deepEqual(marketplaceHints, {
    '7': undefined,
    '8': 'csfloat',
    '9': undefined,
    '10': undefined,
    '11': 'buff163',
    '12': 'buff163',
    '13': 'buff163',
    '14': 'buff163',
    '15': undefined,
    '16': undefined,
    '17': 'csfloat',
    '18': undefined,
    '19': 'buff163',
    '20': 'buff163',
  });
  for (const offer of result.offers) {
    assert.equal('message' in (offer as unknown as Record<string, unknown>), false);
  }
});

test('Steam portfolio offer read ignores non-accepted rows before touching private fields', async () => {
  const privateReads: string[] = [];
  const guardedOffer = (offerId: number, state: number): Record<string, unknown> => {
    const offer: Record<string, unknown> = {
      trade_offer_state: state,
      time_created: 1_700_000_000 + offerId,
    };
    const privateFields: Record<string, unknown> = {
      tradeofferid: String(offerId),
      accountid_other: '123456',
      tradeid: String(20_000 + offerId),
      message: 'private CSFloat order note',
      expiration_time: 1_800_000_000,
      escrow_end_date: 1_800_000_001,
      items_to_give: [],
      items_to_receive: [],
    };
    for (const [field, value] of Object.entries(privateFields)) {
      Object.defineProperty(offer, field, {
        enumerable: true,
        get() {
          privateReads.push(`${state}:${field}`);
          return value;
        },
      });
    }
    return offer;
  };
  const apiResponse = {
    ok: true,
    status: 200,
    async json() {
      return {
        response: {
          descriptions: [],
          trade_offers_received: [
            guardedOffer(20, 2), // active
            guardedOffer(21, 7), // declined
          ],
          trade_offers_sent: [
            guardedOffer(22, 6), // cancelled
            rawOffer(23, 1_700_000_023),
          ],
        },
      };
    },
  } as unknown as Response;
  const provider = createSteamReadSessionProvider({
    steamId: STEAM_ID,
    fetchImpl: (async () => apiResponse) as typeof fetch,
  });
  provider.offerAccessToken('a'.repeat(40), STEAM_ID);

  const result = await provider.readTradeOffers();

  assert.deepEqual(privateReads, []);
  assert.deepEqual(result.offers.map((offer) => offer.offerId), ['23']);
  assert.equal(result.offers[0]?.marketplaceHint, 'buff163');
});

test('Steam portfolio offer read skips malformed non-accepted rows before accepted-only validation', async () => {
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.startsWith('https://store.steampowered.com/')) return tokenPage(url);
    return new Response(JSON.stringify({
      response: {
        descriptions: [],
        trade_offers_received: [
          { trade_offer_state: 2 },
          rawOffer(24, 1_700_000_024),
        ],
        trade_offers_sent: [],
      },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;

  const result = await createSteamReadSessionProvider({ steamId: STEAM_ID, fetchImpl })
    .readTradeOffers();

  assert.deepEqual(result.offers.map((offer) => offer.offerId), ['24']);
});

test('Steam inventory read recovers the trade-hold end from the owner-only description', async () => {
  // Verified against a live account: Steam leaves `tradable_after` empty on
  // this read and ships the unlock instant as a BBCode token inside
  // `owner_descriptions`, which it serves only to the signed-in owner.
  const HOLD_ENDS_AT = 1_786_384_800;
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.startsWith('https://store.steampowered.com/')) return tokenPage(url);
    return new Response(JSON.stringify({
      response: {
        assets: [
          { appid: 730, contextid: '2', assetid: '111', classid: '9', instanceid: '0', amount: '1' },
          { appid: 730, contextid: '2', assetid: '222', classid: '8', instanceid: '0', amount: '1' },
        ],
        descriptions: [
          {
            classid: '9',
            instanceid: '0',
            market_hash_name: '★ Bayonet | Case Hardened (Battle-Scarred)',
            tradable: 1,
            marketable: 1,
            owner_descriptions: [
              { type: 'html', value: 'This item is listed on the Steam Community Market and cannot be consumed or modified while listed.' },
              { type: 'html', value: `This item is trade-protected and cannot be consumed, modified, or transferred until [date]${HOLD_ENDS_AT}[/date]` },
            ],
          },
          {
            classid: '8',
            instanceid: '0',
            market_hash_name: 'AK-47 | Redline (Field-Tested)',
            tradable: 1,
            marketable: 1,
            owner_descriptions: [
              { type: 'html', value: 'This item is listed on the Steam Community Market and cannot be consumed or modified while listed.' },
            ],
          },
        ],
        more_items: false,
      },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;

  const result = await createSteamReadSessionProvider({
    steamId: STEAM_ID,
    fetchImpl,
    now: () => (HOLD_ENDS_AT - 86_400) * 1_000,
  }).readInventoryContext('2');

  const held = result.items.find((item) => item.assetId === '111');
  const free = result.items.find((item) => item.assetId === '222');

  assert.equal(held?.tradableAfter, HOLD_ENDS_AT);
  // A dated hold in context 2 must report as held; before this parse the flag
  // only ever fired for context 16, so market-visible holds looked tradable.
  assert.equal(held?.onHold, true);
  // An owner-description without a date token is not a hold.
  assert.equal(free?.tradableAfter, undefined);
  assert.equal(free?.onHold, false);
});

test('Steam inventory read decodes exact float metadata from the inspect certificate', async () => {
  const certificate = generateHex({
    itemid: 333n,
    defindex: 7,
    paintindex: 474,
    paintseed: 306,
    paintwear: 0.6336590647697449,
    stickers: [],
    keychains: [],
    variations: [],
  });
  const fetchImpl = (async () => new Response(JSON.stringify({
    response: {
      assets: [
        { appid: 730, contextid: '2', assetid: '333', classid: '9', instanceid: '0', amount: '1' },
      ],
      descriptions: [
        {
          classid: '9',
          instanceid: '0',
          market_hash_name: 'AK-47 | Legacy (Battle-Scarred)',
          tradable: 1,
          marketable: 1,
        },
      ],
      asset_properties: [
        {
          assetid: '333',
          asset_properties: [{ propertyid: 6, string_value: certificate }],
        },
      ],
      more_items: false,
    },
  }), { status: 200, headers: { 'Content-Type': 'application/json' } })) as typeof fetch;
  const provider = createSteamReadSessionProvider({ steamId: STEAM_ID, fetchImpl });
  provider.offerAccessToken('a'.repeat(40), STEAM_ID);

  const result = await provider.readInventoryContext('2');
  const item = result.items[0];

  assert.ok(item?.floatValue !== undefined);
  assert.ok(Math.abs(item.floatValue - 0.6336590647697449) < 1e-7);
  assert.equal(item.paintSeed, 306);
  assert.equal(item.defIndex, 7);
  assert.equal(item.paintIndex, 474);
});

test('Steam inventory read accepts asset_properties object maps keyed by asset id', async () => {
  const fetchImpl = (async () => new Response(JSON.stringify({
    response: {
      assets: [
        { appid: 730, contextid: '2', assetid: '444', classid: '10', instanceid: '0', amount: '1' },
      ],
      descriptions: [
        {
          classid: '10',
          instanceid: '0',
          market_hash_name: 'M4A1-S | Printstream (Field-Tested)',
          tradable: 1,
          marketable: 1,
        },
      ],
      asset_properties: {
        '444': {
          seed: { propertyid: '1', int_value: '581' },
          float: { propertyid: '2', float_value: '0.31492' },
        },
      },
      more_items: false,
    },
  }), { status: 200, headers: { 'Content-Type': 'application/json' } })) as typeof fetch;
  const provider = createSteamReadSessionProvider({ steamId: STEAM_ID, fetchImpl });
  provider.offerAccessToken('a'.repeat(40), STEAM_ID);

  const result = await provider.readInventoryContext('2');
  const item = result.items[0];

  assert.equal(item?.floatValue, 0.31492);
  assert.equal(item?.paintSeed, 581);
});

/* ── where the token comes from (2026-11-25: Steam took it out of its pages) ── */

const STORE_CONFIG_URL = 'https://store.steampowered.com/pointssummary/ajaxgetasyncconfig';
const STORE_HOME_URL = 'https://store.steampowered.com/';

function reasonOf(error: unknown): unknown {
  return (error as { safeContext?: Record<string, unknown> }).safeContext?.['reason'];
}

test('the token is minted from the store config, never from a community page', async () => {
  const token = liveJwt('k');
  const asked: string[] = [];
  const sentTokens: string[] = [];
  const provider = createSteamReadSessionProvider({
    steamId: STEAM_ID,
    fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('https://api.steampowered.com/')) {
        sentTokens.push(new URL(url).searchParams.get('access_token') ?? '');
        return new Response(EMPTY_HISTORY, { status: 200 });
      }
      asked.push(url);
      assert.equal(init?.credentials, 'include');
      return tokenPageWith(url, token);
    }) as typeof fetch,
  });

  await provider.readRecentTrades(1);
  assert.deepEqual(asked, [STORE_CONFIG_URL]);
  assert.deepEqual(sentTokens, [token]);
});

test('a store token issued to another Steam account is refused', async () => {
  const other = steamJwt(4_000_000_000_000, 'o', '76561198000000009');
  const provider = createSteamReadSessionProvider({
    steamId: STEAM_ID,
    fetchImpl: (async (input: RequestInfo | URL) => {
      const url = String(input);
      assert.ok(url.startsWith('https://store.steampowered.com/'), 'nothing may be read with that token');
      return tokenPageWith(url, other);
    }) as typeof fetch,
  });

  await assert.rejects(provider.readRecentTrades(1), (error) => {
    assert.equal(reasonOf(error), 'steam-account-mismatch');
    return true;
  });
  assert.equal(provider.hasUsableAccessToken?.(), false);
});

test('a store token that names no account is refused', async () => {
  const provider = createSteamReadSessionProvider({
    steamId: STEAM_ID,
    fetchImpl: (async (input: RequestInfo | URL) => {
      const url = String(input);
      assert.ok(url.startsWith('https://store.steampowered.com/'));
      return tokenPageWith(url, 'n'.repeat(40));
    }) as typeof fetch,
  });

  await assert.rejects(provider.readRecentTrades(1), (error) => {
    assert.equal(reasonOf(error), 'steam-session-unavailable');
    return true;
  });
});

test('when Steam will not renew the store login, the old page load is tried, then the store is asked again', async () => {
  const token = liveJwt('w');
  const asked: string[] = [];
  let renewed = false;
  const provider = createSteamReadSessionProvider({
    steamId: STEAM_ID,
    fetchImpl: (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('https://api.steampowered.com/')) {
        return new Response(EMPTY_HISTORY, { status: 200 });
      }
      asked.push(url);
      if (url === LOGIN_REFRESH_URL) return jsonResponse({ success: false });
      if (url === STORE_HOME_URL) {
        renewed = true;
        return new Response('<html></html>', { status: 200 });
      }
      // Steam's signed-out answer is an empty list where the object should be.
      return renewed ? tokenPageWith(url, token) : storeConfig(url, []);
    }) as typeof fetch,
  });

  await provider.readRecentTrades(1);
  assert.deepEqual(asked, [STORE_CONFIG_URL, LOGIN_REFRESH_URL, STORE_HOME_URL, STORE_CONFIG_URL]);
});

/* ── Steam's own renewal (2026-11-26: the page load renewed nothing) ── */

const LOGIN_REFRESH_URL = 'https://login.steampowered.com/jwt/ajaxrefresh';
const STORE_SETTOKEN_URL = 'https://store.steampowered.com/login/settoken';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function loginGrant(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    success: true,
    login_url: STORE_SETTOKEN_URL,
    steamID: STEAM_ID,
    nonce: 'nonce-value',
    redir: 'https://store.steampowered.com/',
    auth: 'auth-value',
    ...overrides,
  };
}

test('a store signed out is renewed the way Steam renews it, then asked again', async () => {
  const token = liveJwt('r');
  const asked: string[] = [];
  const bodies: Record<string, URLSearchParams> = {};
  let renewed = false;
  const sentTokens: string[] = [];
  const provider = createSteamReadSessionProvider({
    steamId: STEAM_ID,
    fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('https://api.steampowered.com/')) {
        sentTokens.push(new URL(url).searchParams.get('access_token') ?? '');
        return new Response(EMPTY_HISTORY, { status: 200 });
      }
      asked.push(url);
      if (init?.method === 'POST') {
        assert.equal(init.credentials, 'include');
        bodies[url] = new URLSearchParams(String(init.body));
      }
      if (url === LOGIN_REFRESH_URL) return jsonResponse(loginGrant());
      if (url === STORE_SETTOKEN_URL) {
        renewed = true;
        // No `prior` token, no token back: only the cookie is renewed.
        return jsonResponse({ result: 1, rtExpiry: 1_900_000_000 });
      }
      return renewed ? tokenPageWith(url, token) : storeConfig(url, []);
    }) as typeof fetch,
  });

  await provider.readRecentTrades(1);
  assert.deepEqual(asked, [STORE_CONFIG_URL, LOGIN_REFRESH_URL, STORE_SETTOKEN_URL, STORE_CONFIG_URL]);
  assert.equal(bodies[LOGIN_REFRESH_URL]?.get('redir'), 'https://store.steampowered.com/');
  const posted = bodies[STORE_SETTOKEN_URL];
  assert.equal(posted?.get('nonce'), 'nonce-value');
  assert.equal(posted?.get('auth'), 'auth-value');
  assert.equal(posted?.get('steamID'), STEAM_ID);
  assert.equal(posted?.get('prior'), '');
  assert.deepEqual(sentTokens, [token]);
});

test('a token Steam hands back with the renewal is used as it is', async () => {
  const token = liveJwt('h');
  const asked: string[] = [];
  const sentTokens: string[] = [];
  const provider = createSteamReadSessionProvider({
    steamId: STEAM_ID,
    fetchImpl: (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('https://api.steampowered.com/')) {
        sentTokens.push(new URL(url).searchParams.get('access_token') ?? '');
        return new Response(EMPTY_HISTORY, { status: 200 });
      }
      asked.push(url);
      if (url === LOGIN_REFRESH_URL) return jsonResponse(loginGrant());
      if (url === STORE_SETTOKEN_URL) return jsonResponse({ result: 1, token, rtExpiry: 1_900_000_000 });
      return storeConfig(url, []);
    }) as typeof fetch,
  });

  await provider.readRecentTrades(1);
  assert.deepEqual(asked, [STORE_CONFIG_URL, LOGIN_REFRESH_URL, STORE_SETTOKEN_URL]);
  assert.deepEqual(sentTokens, [token]);
});

test('a renewal grant for another account, or aimed anywhere but the store, is never posted', async () => {
  for (const grant of [
    loginGrant({ steamID: '76561198000000009' }),
    loginGrant({ login_url: 'https://steamcommunity.com/login/settoken' }),
    loginGrant({ login_url: 'https://evil.example/login/settoken' }),
  ]) {
    const asked: string[] = [];
    const provider = createSteamReadSessionProvider({
      steamId: STEAM_ID,
      fetchImpl: (async (input: RequestInfo | URL) => {
        const url = String(input);
        asked.push(url);
        if (url === LOGIN_REFRESH_URL) return jsonResponse(grant);
        if (url === STORE_HOME_URL) return new Response('<html></html>', { status: 200 });
        return storeConfig(url, []);
      }) as typeof fetch,
    });
    await assert.rejects(provider.readRecentTrades(1), (error) => {
      assert.equal(reasonOf(error), 'steam-session-unavailable');
      assert.equal(
        (error as { safeContext?: Record<string, unknown> }).safeContext?.['renewal'],
        'refused',
      );
      return true;
    });
    assert.ok(!asked.some((url) => url.includes('/login/settoken')), `posted a grant: ${asked.join(' ')}`);
  }
});

test('the token Steam refused, handed back by the store, is replaced by a renewal', async () => {
  let now = 2_000_000_000_000;
  const stale = liveJwt('s');
  const fresh = liveJwt('f');
  let renewed = false;
  const sentTokens: string[] = [];
  const provider = createSteamReadSessionProvider({
    steamId: STEAM_ID,
    now: () => now,
    fetchImpl: (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('https://api.steampowered.com/')) {
        const token = new URL(url).searchParams.get('access_token') ?? '';
        sentTokens.push(token);
        return token === stale
          ? new Response('', { status: 403 })
          : new Response(EMPTY_HISTORY, { status: 200 });
      }
      if (url === LOGIN_REFRESH_URL) return jsonResponse(loginGrant());
      if (url === STORE_SETTOKEN_URL) {
        renewed = true;
        return jsonResponse({ result: 1, rtExpiry: 1_900_000_000 });
      }
      return tokenPageWith(url, renewed ? fresh : stale);
    }) as typeof fetch,
  });

  // The first pass: the store's token is refused twice inside the minute.
  await assert.rejects(provider.readRecentTrades(1), /INVALID_PAYLOAD/);
  // The next pass: the store offers the same refused token, so it is renewed.
  now += 3 * 60_000;
  await provider.readRecentTrades(1);
  assert.deepEqual(sentTokens, [stale, stale, fresh]);
});

test('a store that stays signed out is reported as no session, and its page is not loaded on every pass', async () => {
  let now = 2_000_000_000_000;
  const asked: string[] = [];
  const provider = createSteamReadSessionProvider({
    steamId: STEAM_ID,
    now: () => now,
    fetchImpl: (async (input: RequestInfo | URL) => {
      const url = String(input);
      asked.push(url);
      if (url === STORE_HOME_URL) return new Response('<html></html>', { status: 200 });
      return storeConfig(url, []);
    }) as typeof fetch,
  });

  for (let pass = 0; pass < 3; pass += 1) {
    await assert.rejects(provider.readRecentTrades(1), (error) => {
      assert.equal(reasonOf(error), 'steam-session-unavailable');
      return true;
    });
    now += 3 * 60_000;
  }
  assert.equal(asked.filter((url) => url === STORE_HOME_URL).length, 1);

  now += 30 * 60_000;
  await assert.rejects(provider.readRecentTrades(1), /INVALID_PAYLOAD/);
  assert.equal(asked.filter((url) => url === STORE_HOME_URL).length, 2);
});

test('a store answer that is not the config says so, not "signed out"', async () => {
  const provider = createSteamReadSessionProvider({
    steamId: STEAM_ID,
    fetchImpl: (async (input: RequestInfo | URL) => {
      const url = String(input);
      // Steam's renewal is tried and goes nowhere; everything on the store is a page.
      if (url === LOGIN_REFRESH_URL) return new Response('', { status: 404 });
      assert.ok(url.startsWith('https://store.steampowered.com/'), url);
      return new Response('<!DOCTYPE html><html></html>', { status: 200 });
    }) as typeof fetch,
  });

  await assert.rejects(provider.readRecentTrades(1), (error) => {
    assert.equal(reasonOf(error), 'steam-store-config-unreadable');
    return true;
  });
});

function communityPage(url: string, body: string): Response {
  const response = new Response(body, { status: 200 });
  Object.defineProperty(response, 'url', { value: url });
  return response;
}

test('without the store access the store is never asked, and a signed-in page with no token names the missing access', async () => {
  const asked: string[] = [];
  const provider = createSteamReadSessionProvider({
    steamId: STEAM_ID,
    hasStoreAccess: async () => false,
    fetchImpl: (async (input: RequestInfo | URL) => {
      const url = String(input);
      asked.push(url);
      // What every community page looks like since 2026-11-25.
      return communityPage(url, `<script>var g_steamID = "${STEAM_ID}"; g_wapitExpiry = 1795000000;</script>`);
    }) as typeof fetch,
  });

  await assert.rejects(provider.readRecentTrades(1), (error) => {
    assert.equal(reasonOf(error), 'steam-store-access-missing');
    return true;
  });
  assert.deepEqual(asked, ['https://steamcommunity.com/']);
});

test('without the store access a community page that still carries the token is used', async () => {
  const token = liveJwt('c');
  const sentTokens: string[] = [];
  const provider = createSteamReadSessionProvider({
    steamId: STEAM_ID,
    hasStoreAccess: async () => false,
    fetchImpl: (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('https://api.steampowered.com/')) {
        sentTokens.push(new URL(url).searchParams.get('access_token') ?? '');
        return new Response(EMPTY_HISTORY, { status: 200 });
      }
      assert.equal(url, 'https://steamcommunity.com/');
      return communityPage(
        url,
        `<script>var g_steamID = "${STEAM_ID}";</script>` +
        `<div data-loyalty_webapi_token="&quot;${token}&quot;"></div>`,
      );
    }) as typeof fetch,
  });

  await provider.readRecentTrades(1);
  assert.deepEqual(sentTokens, [token]);
});

test('the store renewal gate outlives the provider, as it must outlive the worker', async () => {
  let now = 2_000_000_000_000;
  let stored = 0;
  const storeRenewClock = {
    read: async () => stored,
    write: async (at: number) => { stored = at; },
  };
  const renewals: string[] = [];
  const make = () => createSteamReadSessionProvider({
    steamId: STEAM_ID,
    now: () => now,
    storeRenewClock,
    fetchImpl: (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === LOGIN_REFRESH_URL || url === STORE_HOME_URL) renewals.push(url);
      if (url === LOGIN_REFRESH_URL) return jsonResponse({ success: false });
      if (url === STORE_HOME_URL) return new Response('<html></html>', { status: 200 });
      return storeConfig(url, []);
    }) as typeof fetch,
  });

  await assert.rejects(make().readRecentTrades(1), /INVALID_PAYLOAD/);
  assert.deepEqual(renewals, [LOGIN_REFRESH_URL, STORE_HOME_URL]);
  // The worker was stopped; the next pass builds a new provider three minutes later.
  now += 3 * 60_000;
  await assert.rejects(make().readRecentTrades(1), /INVALID_PAYLOAD/);
  assert.equal(renewals.length, 2);
  now += 10 * 60_000;
  await assert.rejects(make().readRecentTrades(1), /INVALID_PAYLOAD/);
  assert.equal(renewals.length, 4);
});
