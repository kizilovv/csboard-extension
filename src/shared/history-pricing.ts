/*
  What a finished trade is worth at today's prices, for the Trade History page.

  The history used to ask for a price under the bare market hash name. On a
  Doppler or Gamma Doppler that name answers with one figure for the whole
  family, while the icon Steam sends with the trade shows the exact phase. A
  Ruby, an Emerald and a Phase 2 were all priced alike, and the side totals and
  the P/L were summed from that (owner, 2026-11-15).

  The phase is read here from the icon, the same evidence the offers list and
  the inventory use, and the price is asked for under that phase. The row's
  phase badge is returned from the same lookup, so the badge and the price
  cannot name two different phases.

  Trap this module exists for: the history's icons are full CDN URLs with a
  render size appended (`…/economy/image/<hash>/96fx96f`). `getDopplerInfo`
  takes the last path segment, which is then the size, and finds nothing.
  `economyIconHash` cuts the hash out of any form the icon arrives in.

  An item without a price counts as zero in the sums, as before, and the trade
  says how many such items it holds. The page marks that P/L with a trailing
  `*`, the same sign the offers list uses for "not the whole picture".
*/

import { getDopplerInfo } from './dopplerPhases';

const ECONOMY_IMAGE_PATH = '/economy/image/';

/** The icon hash from a bare hash, a `hash/size` path or a full CDN URL. */
export function economyIconHash(icon: string): string {
  const at = icon.indexOf(ECONOMY_IMAGE_PATH);
  const path = at >= 0 ? icon.slice(at + ECONOMY_IMAGE_PATH.length) : icon;
  return path.split(/[/?#]/)[0] ?? '';
}

export interface HistoryPhase {
  /** The price feed's suffix and the full label: "Phase 2", "Ruby", "Emerald". */
  readonly name: string;
  /** "P2", "RB", "EM". */
  readonly short: string;
}

/** The Doppler / Gamma Doppler phase an icon shows, or null for anything else. */
export function historyPhaseOf(icon: string | undefined): HistoryPhase | null {
  if (!icon) return null;
  const hash = economyIconHash(icon);
  if (!hash) return null;
  const phase = getDopplerInfo(hash);
  return phase ? { name: phase.name, short: phase.short } : null;
}

export interface HistoryPrice {
  readonly raw: number;
  readonly display: string;
}

export type HistoryPriceOf = (marketHashName: string, dopplerPhase?: string) => HistoryPrice | null;

interface HistoryItemIn {
  readonly marketHashName?: string;
  readonly classId?: string;
  readonly instanceId?: string;
  readonly amount?: string;
  readonly iconUrl?: string;
}

interface HistoryTradeIn<Item extends HistoryItemIn> {
  readonly itemsGiven: readonly Item[];
  readonly itemsReceived: readonly Item[];
}

/** Per-description facts Steam sent beside the trades, keyed `classId:instanceId`. */
export interface HistoryDescriptions {
  readonly icons: Readonly<Record<string, string>>;
  readonly nameColors: Readonly<Record<string, string>>;
}

export type PricedHistoryItem<Item> = Item & {
  readonly priceUsd?: number;
  readonly priceDisplay?: string;
  readonly iconUrl?: string;
  readonly nameColor?: string;
  readonly phase?: HistoryPhase;
};

export type PricedHistoryTrade<Trade, Item> = Omit<Trade, 'itemsGiven' | 'itemsReceived'> & {
  readonly itemsGiven: readonly PricedHistoryItem<Item>[];
  readonly itemsReceived: readonly PricedHistoryItem<Item>[];
  readonly totalGivenUsd: number;
  readonly totalReceivedUsd: number;
  readonly profitLossUsd: number;
  /** Items on either side that have no price and went into the sums as zero. */
  readonly unpricedCount: number;
};

const cents = (value: number): number => Math.round(value * 100) / 100;

function quantityOf(item: HistoryItemIn): number {
  const amount = Number(item.amount ?? '1');
  return Number.isInteger(amount) && amount > 0 ? amount : 1;
}

function priceItem<Item extends HistoryItemIn>(
  item: Item,
  descriptions: HistoryDescriptions,
  priceOf: HistoryPriceOf,
): PricedHistoryItem<Item> {
  const key = `${item.classId}:${item.instanceId}`;
  // The sized icon is what the page draws; the item's own one is the fallback
  // when Steam sent the trade without a description for it.
  const iconUrl = descriptions.icons[key] ?? item.iconUrl;
  const nameColor = descriptions.nameColors[key];
  const phase = historyPhaseOf(iconUrl);
  const price = item.marketHashName ? priceOf(item.marketHashName, phase?.name) : null;
  return {
    ...item,
    ...(price ? { priceUsd: price.raw, priceDisplay: price.display } : {}),
    ...(iconUrl ? { iconUrl } : {}),
    ...(nameColor ? { nameColor } : {}),
    ...(phase ? { phase } : {}),
  };
}

/** One trade with every item priced by its phase and both sides summed. */
export function priceHistoryTrade<Item extends HistoryItemIn, Trade extends HistoryTradeIn<Item>>(
  trade: Trade,
  descriptions: HistoryDescriptions,
  priceOf: HistoryPriceOf,
): PricedHistoryTrade<Trade, Item> {
  const itemsGiven = trade.itemsGiven.map((item) => priceItem(item, descriptions, priceOf));
  const itemsReceived = trade.itemsReceived.map((item) => priceItem(item, descriptions, priceOf));
  const sum = (items: readonly PricedHistoryItem<Item>[]): number =>
    cents(items.reduce((total, item) => total + (item.priceUsd ?? 0) * quantityOf(item), 0));
  const totalGivenUsd = sum(itemsGiven);
  const totalReceivedUsd = sum(itemsReceived);
  const unpricedCount = [...itemsGiven, ...itemsReceived]
    .filter((item) => item.priceUsd === undefined).length;
  return {
    ...trade,
    itemsGiven,
    itemsReceived,
    totalGivenUsd,
    totalReceivedUsd,
    profitLossUsd: cents(totalReceivedUsd - totalGivenUsd),
    unpricedCount,
  };
}
