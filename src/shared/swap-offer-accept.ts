/*
  «Принять» on a swap's offer, accepted in this browser on the user's press.

  Owner, 23.11.2026: the extension accepts exactly the swap's offer the user
  pressed «Принять» on, when he presses it; nothing on its own. The same
  principle as the P2P send (P2P_SEND_TRADE): the page names the swap and the
  offer, csboard's record says what that offer must look like
  (`GET /p2p/ext/accept-task/:swapId/:offerId`), and this file is the rule the
  background applies to Steam's own read of the offer before it accepts. It is
  the server's rule (backend lib/offerAcceptState.acceptVerdict), word for word:

    - Steam says Active (2). Still waiting for its sender's Guard (9), or not
      shown: wait. Accepted (3) or held (11): the trade went through.
    - the sender is the bot csboard names, when it names one;
    - a delivery (`take`) asks nothing of the user and brings something;
    - a sale (`give`) asks only for the sold assets: the same asset id, the
      same game, context 2, one of each, none twice.

  A sale's accept then waits for the user's own confirmation (Steam app or
  email): this extension holds nothing that could confirm it.

  Not checked: a trade hold. Steam's `escrow_end_date` is 0 on every Active
  offer, so it cannot tell one in advance.
*/

/** Page → extension: the one command, with the swap and the offer and nothing else. */
export const SWAP_ACCEPT_OFFER_MESSAGE_TYPE = 'SWAP_ACCEPT_OFFER' as const;

export const SWAP_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
export const OFFER_ID_PATTERN = /^[0-9]{9,20}$/;

/** What csboard says the offer must be. Mirrors `ClientAcceptTask` on the server. */
export interface AcceptTask {
  readonly tradeOfferId: string;
  readonly side: 'take' | 'give';
  /** SteamID64 of the bot the order names; null when it names none. */
  readonly partnerSteamId: string | null;
  /** give only: the sold items. */
  readonly saleItems: readonly { readonly assetId: string; readonly appId: number }[] | null;
}

/** csboard's answer, read defensively: anything off-shape is no task. */
export function readAcceptTask(value: unknown, offerId: string): AcceptTask | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (raw['tradeOfferId'] !== offerId || !OFFER_ID_PATTERN.test(offerId)) return null;
  const side = raw['side'];
  if (side !== 'take' && side !== 'give') return null;
  const partner = raw['partnerSteamId'];
  if (partner !== null && partner !== undefined && (typeof partner !== 'string' || !/^[0-9]{17}$/.test(partner))) return null;
  let saleItems: AcceptTask['saleItems'] = null;
  if (side === 'give') {
    const list = raw['saleItems'];
    if (!Array.isArray(list) || list.length === 0 || list.length > 200) return null;
    const items: { assetId: string; appId: number }[] = [];
    for (const entry of list) {
      const row = entry && typeof entry === 'object' ? entry as Record<string, unknown> : null;
      const assetId = row?.['assetId'];
      const appId = row?.['appId'];
      if (typeof assetId !== 'string' || !/^[0-9]{1,32}$/.test(assetId)) return null;
      if (typeof appId !== 'number' || !Number.isSafeInteger(appId) || appId <= 0) return null;
      items.push({ assetId, appId });
    }
    saleItems = items;
  }
  return { tradeOfferId: offerId, side, partnerSteamId: typeof partner === 'string' ? partner : null, saleItems };
}

/** Steam's read of the offer, from this account's side (provider.readTradeOfferForAccept). */
export interface AcceptOfferRead {
  readonly state: number;
  /** SteamID64 of the other party. */
  readonly partnerSteamId: string;
  readonly given: readonly { readonly assetid: string; readonly appid: string; readonly contextid: string; readonly amount: string }[];
  readonly received: readonly unknown[];
}

export type AcceptVerdict =
  | { readonly do: 'accept' }
  | { readonly do: 'wait' }
  | { readonly do: 'closed'; readonly taken: boolean }
  | { readonly do: 'refuse'; readonly code: 'sender_mismatch' | 'asks_items' | 'other_items' | 'unexpected_shape' | 'unverifiable' };

const ACTIVE = 2;
const NEEDS_CONFIRMATION = 9;
const TERMINAL = new Set([3, 4, 5, 6, 7, 8, 10, 11]);
const TAKEN = new Set([3, 11]);

export function acceptVerdict(read: AcceptOfferRead | null, task: AcceptTask): AcceptVerdict {
  if (!read) return { do: 'wait' };
  if (read.state === NEEDS_CONFIRMATION) return { do: 'wait' };
  if (read.state !== ACTIVE) return TERMINAL.has(read.state) ? { do: 'closed', taken: TAKEN.has(read.state) } : { do: 'wait' };
  if (task.partnerSteamId && read.partnerSteamId !== task.partnerSteamId) return { do: 'refuse', code: 'sender_mismatch' };

  if (task.side === 'take') {
    if (read.given.length > 0) return { do: 'refuse', code: 'asks_items' };
    if (read.received.length === 0) return { do: 'refuse', code: 'unexpected_shape' };
    return { do: 'accept' };
  }

  if (read.given.length === 0) return { do: 'refuse', code: 'unexpected_shape' };
  const sale = new Map((task.saleItems ?? []).map((item) => [item.assetId, item]));
  if (sale.size === 0) return { do: 'refuse', code: 'unverifiable' };
  const seen = new Set<string>();
  for (const row of read.given) {
    const sold = sale.get(row.assetid);
    if (!sold || seen.has(row.assetid)) return { do: 'refuse', code: 'other_items' };
    seen.add(row.assetid);
    if (row.appid !== String(sold.appId) || row.contextid !== '2' || row.amount !== '1') {
      return { do: 'refuse', code: 'other_items' };
    }
  }
  return { do: 'accept' };
}

/*
  What the page is told. The server's vocabulary, so the site reads the device
  and the server the same way: `accepted`, `needs_phone` / `needs_email` (Steam
  took the accept, the user confirms), `not_active` (`confirming` or
  `offer_closed`), `no_session` (no Steam login in this browser), `refused`
  (anything else; `code` says what, and the site then asks the server).
*/
export type SwapAcceptResult =
  | 'accepted' | 'needs_phone' | 'needs_email' | 'not_active' | 'no_session' | 'refused';

export interface SwapAcceptOutcome {
  readonly result: SwapAcceptResult;
  readonly code?: string;
}
