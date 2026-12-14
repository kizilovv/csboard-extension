/*
  Watches the trades this browser sent, and tells csboard what Steam says.

  ── WHY THIS EXISTS AT ALL ────────────────────────────────────────────────

  Steam does not tell US what happened to an offer between two other people,
  and no public API will. The seller's own session can see it. So the phone app
  already reports offer states back (`reportTradeStatus` in the app), which is
  precisely why a sale delivered from the phone completes and a sale delivered
  from a browser used to sit there untouched — the extension sent the trade and
  then stopped looking.

  ── WHAT IT REPORTS, AND WHAT IT DOES NOT DECIDE ──────────────────────────

  Steam's raw `trade_offer_state`, passed through untranslated, plus the escrow
  end date when the offer carries one. Both go to the same endpoint the app
  uses. Nothing here decides that a sale is complete: a client saying "accepted"
  is a claim by an interested party, and the money still moves on our own
  verification of what landed in the buyer's inventory. Sending the escrow date
  matters for a different reason — without it the server falls back to a
  conservative eight-day hold and the seller waits days longer than he must for
  money that is already his.

  ── PACE ──────────────────────────────────────────────────────────────────

  A Chrome alarm, not a timer: MV3 suspends the service worker between events
  and a `setInterval` dies with it. Three minutes is chosen against what it
  costs — one Steam read and one small POST per pending sale — and against what
  it buys: a seller who confirmed on his phone sees the site catch up while he
  is still looking at it.
*/

import { getApiBase } from '../shared/config';
import { describeError } from '../shared/gateway-dto';
import { createLogger } from '../shared/logger';
import { fetchMySales } from './csboard-sales-read';
import {
  alarmNeedsReset,
  alarmPeriodMinutes,
  clampPace,
  patchSchedule,
  readSchedule,
  type SteamVerdict,
} from './p2p-pass-schedule';

const logger = createLogger('p2p-tracker');

export const P2P_TRACK_ALARM = 'csboard-p2p-track' as const;

/*
  How often to look.

  The tick, the check-in and the full pass are scheduled in
  p2p-pass-schedule.ts; read that first. What is left here is the name callers
  have always used to say "something just changed, look soon".

  There used to be a slow pace as well, an hour when every watched sale was
  parked in a hold. It never ran: every pass re-armed the alarm a minute out.
  And it could not have: an idle browser is the one that has to notice a new
  purchase, an incoming gift or an offer sent from Steam itself, and csboard
  will not sell a lot whose seller it has not heard from in ten minutes.
*/
export const TRACK_PERIOD_FAST_MINUTES = 3;

/** A sale this browser is responsible for watching. */
interface PendingSale {
  orderId: string;
  steamTradeOfferId: string;
  /** The asset the seller handed over — how a history row is matched to a sale. */
  assetId: string | null;
  /** When this sale's hold releases, if it is in one. Drives the pace. */
  holdUntil: number | null;
}

/** One sent offer as the service worker reads it for this tracker. */
export interface TrackedOffer {
  offerId: string;
  state: number;
  escrowEndAt?: number;
  /** Steam's `time_updated`, seconds: when the offer reached `state`. */
  updatedAt?: number;
  /** Assets the offer hands over; how an offer sent outside csboard is matched to a sale. */
  givenAssetIds?: readonly string[];
  /** The other party as a SteamID64. */
  partnerSteamId?: string;
}

/**
 * A purchase this browser's owner is waiting for. Watched from the BUYER's
 * side: his trade history lists the skin among the assets he received, which
 * proves the delivery when the seller's browser is closed — the ordinary way
 * a delivered sale goes silent. csfloat pings from both sides; so does this.
 */
interface PendingPurchase {
  orderId: string;
  /** The seller's asset id, which Steam keeps on the received item. */
  assetId: string;
}

/** A sale the seller accepted but has not sent through csboard (yet). */
interface UnsentSale {
  orderId: string;
  assetId: string;
  buyerSteamId: string;
}

/** What one pass did and where it failed, for the heartbeat. */
export interface TrackOutcome {
  watched: { sales: number; purchases: number; unsent: number };
  errors: { offers?: string; history?: string };
  /**
   * Watched offers whose block on Steam's «sent offers» page got no state
   * (shared/steam-sent-offers-page.ts, SentOfferPageShape). Present only on a
   * pass that read that page and found some; csboard gets them with the
   * status report, so the shapes this release does not know can be mapped.
   */
  shapes?: OfferPageShape[];
  /**
   * How this pass read the offers: with the token, or only how they ended,
   * from Steam's page. Absent when it read neither. With `page` an empty
   * `errors.offers` means «the endings were read», not «every state was».
   */
  via?: 'token' | 'page';
}

/** One such block: the offer id, its container's class names, the start of its banner. Nothing else from the page. */
export interface OfferPageShape {
  offerId: string;
  container: string | null;
  banner: string | null;
}

/** A few are enough to learn a shape, and the report stays small. */
export const MAX_REPORTED_SHAPES = 5;

/** One asset in a history row: the id before the trade and, when Steam says, after it. */
export interface HistoryAsset {
  assetId: string;
  newAssetId: string | null;
}

/** One completed trade as Steam's history reports it. */
export interface HistoryTrade {
  tradeId: string;
  status: number;
  givenAssetIds: string[];
  receivedAssetIds: string[];
  partnerSteamId: string;
  /** Steam's `time_init`, seconds. The tiebreaker — see the matching below. */
  occurredAt: number;
  /** Steam's `rollback_trade`: the trade that undid this one. */
  rollbackTradeId?: string | null;
  /** The same assets with both ids, for the full-history upload. */
  given?: HistoryAsset[];
  received?: HistoryAsset[];
}

/*
  Sales that still have somewhere to go.

  `/p2p/my/sales?scope=delivery` is the seller's own delivery queue, so this
  asks for exactly the orders that are still in flight rather than pulling a
  history. An order with no offer id has not been sent yet — there is nothing to
  watch, and the send path will report it when it happens.
*/
async function readPendingSales(): Promise<PendingSale[]> {
  const base = await getApiBase();
  let response: Response;
  try {
    /*
      `watch`, not `delivery`.

      The delivery queue ends the moment the trade is sent, which is precisely
      where watching has to start: the skin then sits in Steam's seven-day hold
      and the seller can still reverse it out. Polling the delivery queue would
      have meant watching only the window where there is nothing yet to see.
    */
    response = await fetchMySales(base, 'watch');
  } catch {
    return [];
  }
  // 401 is the ordinary case for a browser whose owner is not signed in to
  // csboard right now. Silent: this runs on a timer, and a logged-out browser
  // is not a fault to report.
  if (!response.ok) return [];

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return [];
  }
  const rows = Array.isArray(body) ? body : (body as { sales?: unknown })?.sales;
  if (!Array.isArray(rows)) return [];

  const pending: PendingSale[] = [];
  for (const row of rows as Array<Record<string, unknown>>) {
    const orderId = row['orderId'];
    const offerId = row['steamTradeOfferId'];
    if (typeof orderId === 'string' && typeof offerId === 'string' && offerId.length > 0) {
      const asset = row['assetIdToGive'] ?? row['assetId'];
      const hold = row['holdUntil'];
      const holdMs = typeof hold === 'string' ? Date.parse(hold) : NaN;
      pending.push({
        orderId,
        steamTradeOfferId: offerId,
        assetId: typeof asset === 'string' ? asset : null,
        holdUntil: Number.isFinite(holdMs) ? holdMs : null,
      });
    }
  }
  return pending;
}

/** Seconds or milliseconds from Steam → ISO. Steam's clocks are seconds. */
function steamTimeIso(value: number | undefined): string | undefined {
  if (!value || !Number.isFinite(value) || value <= 0) return undefined;
  const ms = value < 1e12 ? value * 1000 : value;
  return new Date(ms).toISOString();
}

/*
  Sales the seller ACCEPTED and has not sent through csboard.
  `/p2p/my/sales?scope=delivery` is his send queue. A row here with no offer
  id is a sale csboard believes is still waiting on him — but sellers send
  from Steam itself, from another browser, from the phone, and then the offer
  exists while csboard keeps a two-hour clock running against a delivery that
  already happened. csfloat's extension annotates such offers "post-hoc" for
  exactly this reason, and so does this one: see `annotateOffersSentOutside`.
*/
async function readUnsentSales(): Promise<UnsentSale[]> {
  const base = await getApiBase();
  let response: Response;
  try {
    response = await fetchMySales(base, 'delivery');
  } catch {
    return [];
  }
  if (!response.ok) return [];
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return [];
  }
  const rows = Array.isArray(body) ? body : (body as { sales?: unknown })?.sales;
  if (!Array.isArray(rows)) return [];
  const unsent: UnsentSale[] = [];
  for (const row of rows as Array<Record<string, unknown>>) {
    const orderId = row['orderId'];
    const offerId = row['steamTradeOfferId'];
    const asset = row['assetIdToGive'] ?? row['assetId'];
    const buyer = row['buyerSteamId64'];
    // Only a sale he accepted: the backend refuses an annotation on one he has
    // not, and an offer for a sale he never took is not his delivery.
    if (!row['sellerAcceptedAt']) continue;
    if (typeof orderId !== 'string' || (typeof offerId === 'string' && offerId.length > 0)) continue;
    if (typeof asset !== 'string' || typeof buyer !== 'string' || !/^\d{17}$/.test(buyer)) continue;
    unsent.push({ orderId, assetId: asset, buyerSteamId: buyer });
  }
  return unsent;
}

/** Purchases with a delivery in flight, from `/p2p/my/orders` (`side: buyer`). */
async function readPendingPurchases(): Promise<PendingPurchase[]> {
  const base = await getApiBase();
  let response: Response;
  try {
    response = await fetch(`${base}/p2p/my/orders`, {
      credentials: 'include',
      cache: 'no-store',
      headers: { Accept: 'application/json' },
    });
  } catch {
    return [];
  }
  if (!response.ok) return [];
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return [];
  }
  if (!Array.isArray(body)) return [];
  const purchases: PendingPurchase[] = [];
  for (const row of body as Array<Record<string, unknown>>) {
    if (row['side'] !== 'buyer') continue;
    const status = row['status'];
    if (status !== 'trade_pending' && status !== 'trade_sent') continue;
    const orderId = row['id'];
    const assetId = row['assetId'];
    if (typeof orderId !== 'string' || typeof assetId !== 'string' || !assetId) continue;
    purchases.push({ orderId, assetId });
  }
  return purchases;
}

/** Offer states in which the offer exists and may still deliver or already did. */
const OFFER_STATES_WORTH_ANNOTATING = new Set([2, 3, 9]); // Active, Accepted, CreatedNeedsConfirmation

/**
 * Tell csboard about offers the seller sent WITHOUT it.
 *
 * Matched on the asset the sale hands over AND the buyer: an offer that gives
 * that exact copy to that exact account is that sale's delivery, whichever
 * device made it. The backend runs the same two checks again before it
 * believes us. A match in state 9 is reported as awaiting Steam Guard, the
 * same shape the Send button reports.
 */
async function annotateOffersSentOutside(
  unsent: readonly UnsentSale[],
  offers: ReadonlyArray<TrackedOffer>,
): Promise<void> {
  if (unsent.length === 0) return;
  const base = await getApiBase();
  for (const sale of unsent) {
    const offer = offers.find((candidate) => (
      OFFER_STATES_WORTH_ANNOTATING.has(candidate.state) &&
      candidate.partnerSteamId === sale.buyerSteamId &&
      (candidate.givenAssetIds ?? []).includes(sale.assetId)
    ));
    if (!offer) continue;
    try {
      const response = await fetch(`${base}/p2p/orders/${encodeURIComponent(sale.orderId)}/sent`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          steamTradeOfferId: offer.offerId,
          givenAssetIds: offer.givenAssetIds ?? [sale.assetId],
          partnerSteamId: sale.buyerSteamId,
          needsMobileConfirmation: offer.state === 9,
        }),
      });
      logger.info('Annotated an offer sent outside csboard', {
        orderId: sale.orderId, offerId: offer.offerId, state: offer.state, ok: response.ok,
      });
    } catch (error) {
      logger.warn('Could not annotate an outside offer', { orderId: sale.orderId, error: String(error) });
    }
  }
}

async function reportState(
  sale: PendingSale,
  state: number,
  escrowEndAt: number | undefined,
  updatedAt: number | undefined,
): Promise<void> {
  const base = await getApiBase();
  /*
    `tradableAt` as an ISO string, because that is the shape the endpoint takes
    from the app and one wire format is one fewer thing to get wrong. Steam
    gives seconds; JavaScript wants milliseconds, and confusing the two puts the
    hold in 1970 or in the year 57000.
  */
  const tradableAt = escrowEndAt ? new Date(escrowEndAt * 1000).toISOString() : undefined;
  // For an accepted offer, Steam's `time_updated` is the acceptance itself.
  // Sent so a report made after the browser was reopened still dates the
  // hold — and the deadline — from when the buyer actually took the skin.
  const acceptedAt = state === 3 ? steamTimeIso(updatedAt) : undefined;
  try {
    await fetch(`${base}/p2p/ext/trade-status`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        orderId: sale.orderId,
        steamTradeOfferId: sale.steamTradeOfferId,
        state,
        ...(tradableAt ? { tradableAt } : {}),
        ...(acceptedAt ? { acceptedAt } : {}),
      }),
    });
  } catch (error) {
    // Re-posting a state that already applied is a no-op on the server — every
    // transition is guarded by the order's current status — so a lost report is
    // simply picked up on the next tick rather than needing a retry here.
    logger.warn('Could not report trade status', { orderId: sale.orderId, error: String(error) });
  }
}

/*
  Every history row that names a watched asset, either way, in one request.

  The old report below sends ONE row per asset — the newest give-away — and on
  2026-10-22 that row was a knife given away three weeks earlier and reversed
  back under the same asset id: the sale was cancelled thirty seconds before
  its buyer accepted. The row that showed the knife coming back was a RECEIVED
  one, which was never sent for a seller. CSFloat's extension sends every
  relevant row with Steam's time and rollback link, and the server judges; so
  does this, and the server decides which order each row belongs to.

  Returns false when the server does not take it (an older backend), so the
  caller falls back to the per-order reports.
*/
export async function uploadHistoryRows(rows: readonly HistoryTrade[]): Promise<boolean> {
  if (rows.length === 0) return true;
  const base = await getApiBase();
  try {
    const response = await fetch(`${base}/p2p/ext/trade-history/rows`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        rows: rows.slice(0, 500).map((row) => ({
          steamTradeId: row.tradeId,
          partnerSteamId: row.partnerSteamId,
          status: row.status,
          timeInit: row.occurredAt,
          rollbackTradeId: row.rollbackTradeId ?? null,
          given: row.given ?? row.givenAssetIds.map((assetId) => ({ assetId, newAssetId: null })),
          received: row.received ?? row.receivedAssetIds.map((assetId) => ({ assetId, newAssetId: null })),
        })),
      }),
    });
    return response.ok;
  } catch (error) {
    logger.warn('Could not upload trade history rows', { error: String(error) });
    return false;
  }
}

/** The rows that name any of these assets, under either id, either direction. */
export function rowsNamingAssets(history: readonly HistoryTrade[], assetIds: ReadonlySet<string>): HistoryTrade[] {
  return history.filter((row) => {
    const ids = [
      ...row.givenAssetIds,
      ...row.receivedAssetIds,
      ...(row.given ?? []).flatMap((a) => [a.assetId, a.newAssetId ?? '']),
      ...(row.received ?? []).flatMap((a) => [a.assetId, a.newAssetId ?? '']),
    ];
    return ids.some((id) => id !== '' && assetIds.has(id));
  });
}

/*
  Report a COMPLETED trade, with the status Steam gives it.

  This is the half that matters after delivery. Once the buyer accepts, the skin
  sits in Steam's seven-day trade hold, and during those days the seller can ask
  Steam to reverse the trade. Nothing outside the seller's own session can see
  that happen — not our bots, not any public API — so a browser that stops
  watching at "sent" is a browser that will report a reversed sale as a
  successful one and pay for a skin that came back.

  `status` is Steam's own ETradeStatus, passed through untranslated for the same
  reason the offer state is: the server owns what each value means, and a client
  that interpreted them would be a second opinion about somebody's money.
*/
async function reportHistory(sale: { orderId: string }, trade: HistoryTrade): Promise<void> {
  const base = await getApiBase();
  try {
    await fetch(`${base}/p2p/ext/trade-history`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        orderId: sale.orderId,
        steamTradeId: trade.tradeId,
        givenAssetIds: trade.givenAssetIds,
        receivedAssetIds: trade.receivedAssetIds,
        status: trade.status,
        otherSteamId: trade.partnerSteamId,
        // Steam's `time_init`: when the skin actually moved. The one fact that
        // can say "before you closed the order" on a late report.
        ...(steamTimeIso(trade.occurredAt) ? { occurredAt: steamTimeIso(trade.occurredAt) } : {}),
      }),
    });
  } catch (error) {
    logger.warn('Could not report trade history', { orderId: sale.orderId, error: String(error) });
  }
}

/**
 * One pass: what do we owe an answer on, and what does Steam say about it.
 *
 * `readOffers` is injected rather than imported so this file does not decide
 * how a Steam session is obtained — that is the service worker's job, and it
 * already owns the provider's lifetime and its account binding.
 */
export async function trackP2PTrades(
  readOffers: () => Promise<ReadonlyArray<TrackedOffer>>,
  /*
    The history half is told WHAT IT IS LOOKING FOR, so the read can stop as
    soon as it has found it.

    `assetIds` are the copies these pending sales handed over, and `notBefore`
    is the earliest instant any of them could have moved. A reader that knows
    both can page until the answer is in hand instead of guessing a page size —
    see the caller in `service-worker.ts`. A reader that ignores both is still
    correct, just wasteful, which is what keeps this an optional argument.
  */
  readHistory?: (
    want: { assetIds: readonly string[]; notBefore: number },
  ) => Promise<ReadonlyArray<HistoryTrade>>,
  /**
   * The offer blocks the page read could not give a state to, when `readOffers`
   * went through Steam's page; empty when it did not. Asked after the offers
   * read, and filtered here to the offers csboard is watching: the tracker is
   * the one that knows which those are.
   */
  unreadShapes?: () => ReadonlyArray<OfferPageShape>,
): Promise<TrackOutcome> {
  const pending = await readPendingSales();
  const unsent = await readUnsentSales();
  const purchases = await readPendingPurchases();
  const outcome: TrackOutcome = {
    watched: { sales: pending.length, purchases: purchases.length, unsent: unsent.length },
    errors: {},
  };
  if (pending.length === 0 && unsent.length === 0 && purchases.length === 0) return outcome;

  /*
    A failed offers read costs the offers half and nothing else.

    It used to end the pass, and the history read below never ran. That is the
    read a payout waits on once Steam's protection is over, so one Steam fault
    on the half that only says "sent" or "accepted" held up money that had
    nothing to do with it.
  */
  let offers: ReadonlyArray<TrackedOffer> | null = null;
  try {
    offers = await readOffers();
  } catch (error) {
    logger.warn('Could not read Steam offers', { error: describeError(error) });
    outcome.errors.offers = describeError(error).slice(0, 300);
  }

  // First the sales csboard does not yet know were sent: the send clock is
  // running against them, and every minute matters more there than anywhere.
  if (offers) await annotateOffersSentOutside(unsent, offers);
  if (pending.length === 0 && purchases.length === 0) return outcome;

  if (offers && unreadShapes) {
    const watchedOffers = new Set(pending.map((sale) => sale.steamTradeOfferId));
    // One example of each distinct shape, then the cap: five ordinary open
    // offers at the top of the page must not be all that is ever reported
    // while the one unusual block sits behind them.
    const distinct = new Map<string, OfferPageShape>();
    for (const shape of unreadShapes()) {
      if (!watchedOffers.has(shape.offerId)) continue;
      const key = JSON.stringify([shape.container, shape.banner]);
      if (!distinct.has(key)) distinct.set(key, shape);
    }
    const shapes = [...distinct.values()].slice(0, MAX_REPORTED_SHAPES);
    if (shapes.length > 0) outcome.shapes = shapes;
  }

  const byOfferId = new Map((offers ?? []).map((offer) => [offer.offerId, offer]));
  for (const sale of pending) {
    const offer = byOfferId.get(sale.steamTradeOfferId);
    // An offer we cannot see is NOT reported as anything. It may be older than
    // the window Steam returns, and inventing a state for it would be a claim
    // about someone's money that this browser cannot support.
    if (!offer) continue;
    await reportState(sale, offer.state, offer.escrowEndAt, offer.updatedAt);
  }

  /*
    Then the history, which is where a reversal shows up.

    Matched on the ASSET the seller gave, not on the offer id: Steam's history
    identifies a completed trade by its own `tradeid`, which has nothing to do
    with the offer id it came from. The asset is the one value both sides carry.

    A sale whose asset we do not know is skipped rather than guessed at — a
    wrong match here would report someone else's trade against this order.
  */
  if (!readHistory) return outcome;
  /*
    What the read has to cover, derived rather than assumed.

    A sale's trade happened at most a protection window plus a margin before its
    hold ends — `holdUntil` IS `tradableAt` plus an hour — so the oldest row
    worth fetching is the earliest of those minus nine days. A sale with no hold
    recorded has not been accepted yet, so its trade, if it exists at all, is
    recent; the same nine days from now covers it with room to spare.

    Nine, not seven: Steam's protection is seven days from the trade and our
    hold is computed from a date Steam gives us, and neither is worth being
    exact about when the cost of overshooting is one extra page.
  */
  const WINDOW_MS = 9 * 24 * 60 * 60_000;
  const now = Date.now();
  const wantedAssets = [
    ...pending.map((sale) => sale.assetId).filter((assetId): assetId is string => !!assetId),
    ...purchases.map((purchase) => purchase.assetId),
  ];
  const notBefore = pending.reduce(
    (oldest, sale) => Math.min(oldest, (sale.holdUntil ?? now) - WINDOW_MS),
    // A purchase in flight was accepted recently or not at all: the same window
    // from now covers it.
    purchases.length > 0 ? now - WINDOW_MS : now,
  );

  let history: ReadonlyArray<HistoryTrade>;
  try {
    history = await readHistory({ assetIds: wantedAssets, notBefore });
  } catch (error) {
    logger.warn('Could not read Steam trade history', { error: describeError(error) });
    outcome.errors.history = describeError(error).slice(0, 300);
    return outcome;
  }
  if (history.length === 0) return outcome;

  // The whole picture first; the per-order reports only for a server that
  // does not take it yet.
  if (await uploadHistoryRows(rowsNamingAssets(history, new Set(wantedAssets)))) return outcome;

  /*
    Newest row per asset, decided by TIME rather than by position.

    A reversal is a later row for the same asset than the delivery it undoes, so
    the newest row is the one that tells the truth about where the skin is now.
    Keying on iteration order would be a bet on how Steam sorts its history —
    it returns newest-first, so "last write wins" would have kept the OLDEST
    row and reported a reversed trade as a completed one. Exactly backwards, on
    the one event this whole mechanism exists to catch.
  */
  const byGivenAsset = new Map<string, HistoryTrade>();
  const byReceivedAsset = new Map<string, HistoryTrade>();
  for (const trade of history) {
    for (const assetId of trade.givenAssetIds) {
      const held = byGivenAsset.get(assetId);
      if (!held || trade.occurredAt > held.occurredAt) byGivenAsset.set(assetId, trade);
    }
    for (const assetId of trade.receivedAssetIds) {
      const held = byReceivedAsset.get(assetId);
      if (!held || trade.occurredAt > held.occurredAt) byReceivedAsset.set(assetId, trade);
    }
  }
  for (const sale of pending) {
    if (!sale.assetId) continue;
    const trade = byGivenAsset.get(sale.assetId);
    if (!trade) continue;
    await reportHistory(sale, trade);
  }
  // The buyer's side of the same fact: the skin arrived.
  for (const purchase of purchases) {
    const trade = byReceivedAsset.get(purchase.assetId);
    if (!trade) continue;
    await reportHistory(purchase, trade);
  }
  return outcome;
}

/**
 * The heartbeat: what this browser is, what it may read, what it watches and
 * where the last pass failed. csfloat's `/v1/me/extension/status`, and for the
 * same reason — `extensionLastSeenAt` says a client called, not whether the
 * call could see Steam. A seller whose token has died shows up here as
 * `tokenOk: false` with the read error, hours before a sale goes silent.
 *
 * `steamSession` because this is now sent from a pass that found no Steam
 * login as well. It used to be sent only after a pass that had one, so a
 * seller without a Steam login in this browser never reached csboard at all:
 * no device, and the site told him he had no client while the extension sat
 * installed and enabled (support, 2026-09-25). The call is what pairs the
 * device; `missing` is what keeps csboard from counting it as able to send.
 */
export async function reportExtensionStatus(report: {
  version: string;
  steamId: string | null;
  tokenOk: boolean | null;
  permissions: Record<string, boolean>;
  outcome: TrackOutcome | null;
  lastPassAt: number | null;
  nextPassAt: number | null;
  /**
   * `unreachable`: Steam did not answer. Sent since 1.1.42; before it such a
   * pass said nothing, and csboard took the silence for no extension at all.
   */
  steamSession: SteamVerdict;
  /** When this browser last saw Steam signed in; null when it never has. */
  steamOkAt: number | null;
}): Promise<StatusAnswer> {
  const base = await getApiBase();
  try {
    const response = await fetch(`${base}/p2p/ext/status`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        version: report.version,
        steamId: report.steamId,
        tokenOk: report.tokenOk,
        permissions: report.permissions,
        errors: {
          offers: report.outcome?.errors.offers ?? null,
          history: report.outcome?.errors.history ?? null,
        },
        watched: report.outcome?.watched ?? { sales: 0, purchases: 0, unsent: 0 },
        // Shapes of watched offers the page reader could not map; absent on almost every report.
        ...(report.outcome?.shapes?.length ? { offerShapes: report.outcome.shapes } : {}),
        ...(report.outcome?.via ? { offersVia: report.outcome.via } : {}),
        lastPassAt: report.lastPassAt ? new Date(report.lastPassAt).toISOString() : null,
        nextPassAt: report.nextPassAt ? new Date(report.nextPassAt).toISOString() : null,
        steamSession: report.steamSession,
        // csboard counts a seller as able to send by when Steam was last SEEN,
        // not by when this arrived: most check-ins are not a look at Steam.
        steamOkAt: report.steamOkAt ? new Date(report.steamOkAt).toISOString() : null,
      }),
    });
    // The answer carries the account's «Принимать подарки» (csboard, 12.10):
    // the browser follows it — background/gift-setting-sync.ts. And the pace.
    if (!response.ok) return { status: response.status, acceptGifts: null, pace: null };
    const body: unknown = await response.json().catch(() => null);
    const value = body && typeof body === 'object' ? (body as Record<string, unknown>)['acceptGifts'] : undefined;
    const paced = body && typeof body === 'object' && 'checkInSec' in body;
    return {
      status: response.status,
      acceptGifts: typeof value === 'boolean' ? value : null,
      pace: paced ? clampPace(body) : null,
    };
  } catch (error) {
    logger.warn('Could not report extension status', { error: String(error) });
    return { status: 0, acceptGifts: null, pace: null };
  }
}

/** What csboard said to a status report. `status` 0: the request never got there. */
export interface StatusAnswer {
  readonly status: number;
  readonly acceptGifts: boolean | null;
  /** Absent from a backend older than the pace, which leaves this build on its defaults. */
  readonly pace: { checkInSec: number; fullPassSec: number } | null;
}

/*
  True while a full pass is running in this worker.

  The steps of a pass call `registerP2PTrackAlarm` to say "keep looking, I
  still have work". Coming from inside a pass that needs no answer: the next
  one is three minutes off whatever they say. Taken literally it would mark
  every pass as wanting another at the next tick, which is the pass a minute
  this file was written to end.
*/
let passInFlight = false;

export function setP2PPassInFlight(value: boolean): void {
  passInFlight = value;
}

/**
 * "Something just changed: look soon." A send, a cancel, a trade task: the
 * next tick, a minute away at most, is then a full pass instead of a check-in.
 *
 * The argument is kept for the callers that name a pace; there is one pace.
 */
export function registerP2PTrackAlarm(_periodInMinutes: number = TRACK_PERIOD_FAST_MINUTES): void {
  if (!passInFlight) {
    void patchSchedule({ soon: true }).catch(() => {});
  }
  void ensureP2PTrackAlarm();
}

/**
 * Make sure the one alarm exists and ticks at the pace csboard set. Leaves a
 * healthy alarm alone: re-creating it is what moved its next run, every time.
 */
export async function ensureP2PTrackAlarm(): Promise<void> {
  try {
    const schedule = await readSchedule();
    const periodInMinutes = alarmPeriodMinutes(schedule.checkInSec);
    const alarm = await chrome.alarms.get(P2P_TRACK_ALARM);
    if (!alarmNeedsReset(alarm, periodInMinutes, Date.now())) return;
    await chrome.alarms.create(P2P_TRACK_ALARM, {
      periodInMinutes,
      // A first tick shortly after startup, so a browser reopened on a pending
      // sale does not wait a full period to catch up.
      delayInMinutes: 1,
    });
  } catch (error) {
    logger.warn('Could not register the trade tracking alarm', { error: String(error) });
  }
}
