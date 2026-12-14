/*
  Offer states read from Steam's own «sent offers» page, with no token at all.

  ── WHY THIS EXISTS ───────────────────────────────────────────────────────

  Every read this extension makes of a seller's trades goes through Steam's
  Web API and needs an access token. Steam has now taken that token away
  twice in one week:

    25.11.2026  off its community pages; 1.1.45 moved to the store's
                `/pointssummary/ajaxgetasyncconfig`.
    01.12.2026  23:18 UTC, off the store too: that endpoint answers the store
                front page. Within the hour every 1.1.46 install watching a
                sale was blind (13 of 13), signed in and with every access
                granted, and the first sale went silent at 23:47.

  A third token source would be the same race again. The page below is what a
  seller himself looks at to learn what became of his offer: server-rendered
  HTML on steamcommunity.com, which every install can already read. It is the
  fallback for the one question a stuck sale waits on.

  ── WHAT IT CAN AND CANNOT SAY ────────────────────────────────────────────

  It says: offer id, and how the offer ENDED.

  It does not say, and nothing here pretends it does:
    · asset ids. The page names items by class, not by the copy. So an offer
      sent outside csboard cannot be matched to a sale from here, and the
      duplicate guards cannot use these rows.
    · the escrow end date. csboard falls back to its conservative hold.
    · when the offer changed state, in a form worth trusting (the banner
      prints a date in the viewer's own format and timezone).
    · the trade id, new asset ids, a rollback: the whole trade-history half.
      A reversal is still seen only through the token.

  ── ONLY ENDINGS, AND ONLY THE ONES SEEN ──────────────────────────────────

  Checked in a signed-in browser on 02.12.2026 (`?l=english`): each offer is a
  `.tradeoffer` block with id `tradeofferid_<id>`, and a finished one carries a
  `.tradeoffer_items_banner` whose TEXT is the state («Trade Accepted <date>»
  with class `accepted`, «Trade Declined», «Trade Offer Canceled», «Counter
  Offer Made», «Items Now Unavailable For Trade»). Those five are mapped.

  An offer still open, and one awaiting the seller's mobile confirmation, were
  NOT on that page, so their markup is not known here and neither is reported.
  That is deliberate: «Active» starts the buyer's clock on csboard, and
  guessing it for an offer the seller has not confirmed would tell a buyer an
  offer is waiting for him when it is not. A banner this file does not know is
  no state at all, the same rule the tracker has always had: an offer we
  cannot read is not reported as anything.

  English only (`?l=english` on the request): the state is words, not a class.
*/

/** Steam's ETradeOfferState, for the endings this page shows. */
export const PAGE_OFFER_STATE = {
  accepted: 3,
  countered: 4,
  canceled: 6,
  declined: 7,
  invalidItems: 8,
} as const;

export interface SentOfferPageRow {
  offerId: string;
  /** ETradeOfferState. Only the values in PAGE_OFFER_STATE. */
  state: number;
  /** The other party's account id (the low 32 bits), when the block names one. */
  partnerAccountId: string | null;
}

/*
  An offer block this file found and could not give a state to: its item
  container's class names and the first characters of its banner, if it has
  one. Nothing else from the block.

  This is how the two shapes nobody has looked at get learned. An open offer
  and one awaiting mobile confirmation were not on the page this file was
  written from (02.12.2026), so they are not read; but the extension of a
  seller who HAS such an offer sees its block on every pass. For the offers
  csboard is watching, and only those, the shape goes up with the status
  report, a few at a time, and a later release maps what the field shows.
  Both strings are Steam's own markup and status label, not anybody's text.
*/
export interface SentOfferPageShape {
  offerId: string;
  /** The item container's `class`, as printed; null when the block has no container this file recognises. */
  container: string | null;
  /** The banner's text, cut short; null when there is no banner after the container. */
  banner: string | null;
}

export const PAGE_SHAPE_CONTAINER_MAX = 80;
export const PAGE_SHAPE_BANNER_MAX = 60;

export interface SentOffersPage {
  /** `g_steamID` as the page's own script prints it: whose offers these are. Null when the page names nobody. */
  steamId: string | null;
  /** The page's `<html lang>`, as printed. Null when it has none. The states below are English words. */
  language: string | null;
  /** Offer blocks found, read or not: zero on a page that is not the offers page at all. */
  blocks: number;
  rows: SentOfferPageRow[];
  /** The blocks that got no state, for the report (see SentOfferPageShape). An id printed twice is in neither list. */
  unread: SentOfferPageShape[];
}

/*
  Every pattern here is matched against a page that carries other people's
  text (persona names, trade messages). Steam escapes that text, and the
  patterns are written so that they do not depend on it more than they must:

    · an offer starts at a real `id="tradeofferid_…"` attribute, not at
      `data-id=` or any other name ending in `id`;
    · the account id is taken from inside a <script>, where Steam prints it,
      not from anywhere the three words happen to appear;
    · a banner counts only inside its own offer, INSIDE that offer's item
      container, and only when that container is marked `inactive`, which is
      how a finished offer is marked (all 44 on the real page measured
      02.12.2026, the 22 accepted included; the banner is the container's
      direct child, after the «primary» side's items). So a banner-shaped
      element after the page's last, still open, offer (a footer, a widget)
      is not that offer's ending, and a banner under an open offer is not
      believed;
    · comments and scripts are not markup: what they contain is neither an
      element nor a banner.

  A page where those marks are missing yields no state. That is the safe way
  to be wrong: an ending not reported costs a wait, a false «accepted» does not.
*/
/*
  A tag is never longer than this on a real page. The bound is what keeps a
  page with a `<div ` that never closes from being scanned to its end once per
  tag: without it such a page costs seconds, quadratically.
*/
const OFFER_BLOCK = /<div\b(?:[^>]{0,2000}\s)?id="tradeofferid_(\d{1,20})"[^>]{0,2000}>/g;
const ITEMS_CONTAINER = /<div\b(?:[^>]{0,2000}\s)?class="([^"]{0,2000})"[^>]{0,2000}>/g;
const BANNER = /<div\b(?:[^>]{0,2000}\s)?class="([^"]{0,2000})"[^>]{0,2000}>([\s\S]*?)<\/div>/g;
const DIV_TAG = /<(\/?)div\b/g;
const MINIPROFILE = /\sdata-miniprofile="(\d{1,12})"/;
const PAGE_STEAM_ID = /(?:^|[;\s{])g_steamID\s*=\s*"(\d{17})"/;
const PAGE_LANGUAGE = /<html\b(?:[^>]*\s)?lang="([A-Za-z-]{2,12})"/;

const hasClass = (classes: string, name: string): boolean => classes.split(/\s+/).includes(name);

function bannerText(html: string): string {
  return html.replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * The account id out of the page's own script. Plain searches, not a pattern:
 * a pattern that looks for each script's end rescans the rest of the page for
 * every `<script` that never closes (2.4 MB of them took 14.7 s).
 */
function pageSteamId(html: string): string | null {
  let from = 0;
  for (;;) {
    const open = html.indexOf('<script', from);
    if (open < 0) return null;
    const tagEnd = html.indexOf('>', open);
    const close = tagEnd < 0 ? -1 : html.indexOf('</script>', tagEnd);
    // A script that never closes: nothing after it is a script this file can bound.
    if (close < 0) return null;
    const id = PAGE_STEAM_ID.exec(html.slice(tagEnd + 1, close))?.[1];
    if (id) return id;
    from = close + '</script>'.length;
  }
}

/**
 * One offer's block as markup only: every comment and every script turned into
 * spaces of the same length, so that positions still mean what they meant.
 * They are not markup: a `<div` written inside one is not an element, and
 * counting it shifted where a container was taken to end.
 *
 * One pass, whichever opens first, as a browser reads it; and one that never
 * closes runs to the end, as it does there. The page's last offer block runs
 * to the end of the document, so the page's tail is in it: a stray opener down
 * there blanks the tail, not the offer above it. Blanking only ever takes
 * markup away, so it can cost a block its state and cannot give it one.
 */
function markupOf(block: string): string {
  // `<script` only as a tag: followed by its end, a space or a slash.
  const scriptFrom = (at: number): number => {
    let found = block.indexOf('<script', at);
    while (found >= 0 && !/^[\s>/]?$/.test(block.charAt(found + 7))) found = block.indexOf('<script', found + 7);
    return found;
  };
  let out = '';
  let from = 0;
  // Each kind is searched for again only once the scan has passed the one found: a block with a hundred thousand
  // comments and no script must not look for a script a hundred thousand times.
  let comment = block.indexOf('<!--');
  let script = scriptFrom(0);
  for (;;) {
    if (comment >= 0 && comment < from) comment = block.indexOf('<!--', from);
    if (script >= 0 && script < from) script = scriptFrom(from);
    const open = comment < 0 ? script : script < 0 ? comment : Math.min(comment, script);
    if (open < 0) return out + block.slice(from);
    let end: number;
    if (open === comment) {
      // `<!-->` and `<!--->` are whole, empty comments: the closer may share the opener's dashes.
      const close = block.indexOf('-->', open + 2);
      end = close < 0 ? block.length : close + 3;
    } else {
      // `</script` and then its `>`, with whatever space a page puts between.
      const close = block.indexOf('</script', open + 7);
      const tagEnd = close < 0 ? -1 : block.indexOf('>', close);
      end = tagEnd < 0 ? block.length : tagEnd + 1;
    }
    out += block.slice(from, open) + ' '.repeat(end - open);
    if (end >= block.length) return out;
    from = end;
  }
}

/**
 * The first element in `block` at or after `from` that carries the class
 * `name`: its classes, its inner html (for a pattern that captures one), and
 * where its opening tag ends (for ITEMS_CONTAINER, whose match IS the tag).
 */
function firstWithClass(pattern: RegExp, block: string, name: string, from = 0): { tagEnd: number; classes: string; inner: string } | null {
  pattern.lastIndex = from;
  for (let match = pattern.exec(block); match; match = pattern.exec(block)) {
    if (hasClass(match[1] ?? '', name)) return { tagEnd: match.index + match[0].length, classes: match[1] ?? '', inner: match[2] ?? '' };
  }
  return null;
}

/**
 * Where the element whose opening tag ends at `from` closes, by counting div
 * depth; -1 when it does not close inside `block`. The banner has to be inside
 * the item container, not merely after it: the page's last offer block runs to
 * the end of the document, and a banner-shaped element in the footer is not
 * that offer's ending.
 */
function closingOf(block: string, from: number): number {
  DIV_TAG.lastIndex = from;
  let depth = 1;
  for (let tag = DIV_TAG.exec(block); tag; tag = DIV_TAG.exec(block)) {
    depth += tag[1] ? -1 : 1;
    if (depth === 0) return tag.index;
  }
  return -1;
}

/*
  What of an unread block may leave the browser. The class names and the label
  are Steam's own, and Steam escapes other people's text; but the shapes this
  describes are, by definition, ones nobody has looked at, so nothing is taken
  on trust. A class attribute with anything but names in it is not sent. Of
  the banner, only the text before its first nested element is taken, and of
  that only letters, digits and plain punctuation: enough for a status label
  and its date, and not a way for a persona name in another script, a link or
  markup to travel.
*/
function shapeContainer(classes: string): string | null {
  const text = classes.replace(/\s+/g, ' ').trim();
  return /^[A-Za-z0-9_ -]+$/.test(text) ? text.slice(0, PAGE_SHAPE_CONTAINER_MAX) : null;
}

function shapeBanner(inner: string): string {
  const own = inner.split('<', 1)[0] ?? '';
  return own.replace(/&nbsp;/g, ' ').replace(/[^A-Za-z0-9 ,.:@'-]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, PAGE_SHAPE_BANNER_MAX);
}

/**
 * The state a banner states, or null for one this file does not know.
 * Anchored at the start of the text: the rest is a date.
 */
export function stateFromBanner(classes: string, text: string): number | null {
  if (/^Trade Accepted\b/i.test(text)) return PAGE_OFFER_STATE.accepted;
  if (/^Trade Declined\b/i.test(text)) return PAGE_OFFER_STATE.declined;
  if (/^Trade Offer Cancell?ed\b/i.test(text)) return PAGE_OFFER_STATE.canceled;
  if (/^Counter Offer Made\b/i.test(text)) return PAGE_OFFER_STATE.countered;
  if (/^Items Now Unavailable For Trade\b/i.test(text)) return PAGE_OFFER_STATE.invalidItems;
  // The class alone is not taken for «accepted»: with the words in another
  // language the request was not honoured, and nothing on that page is read.
  void classes;
  return null;
}

/** Every offer on the page whose ending is stated in words this file knows. */
export function parseSentOffersPage(html: string): SentOffersPage {
  const steamId = pageSteamId(html);
  const language = PAGE_LANGUAGE.exec(html)?.[1] ?? null;
  const starts: Array<{ offerId: string; index: number }> = [];
  for (const match of html.matchAll(OFFER_BLOCK)) {
    starts.push({ offerId: match[1]!, index: match.index ?? 0 });
  }
  const rows: SentOfferPageRow[] = [];
  const unread: SentOfferPageShape[] = [];
  const seen = new Set<string>();
  starts.forEach((start, i) => {
    // An id printed twice is a page this file does not understand: neither copy is believed.
    if (seen.has(start.offerId)) {
      for (const list of [rows, unread]) {
        const at = list.findIndex((entry) => entry.offerId === start.offerId);
        if (at >= 0) list.splice(at, 1);
      }
      return;
    }
    seen.add(start.offerId);
    const raw = html.slice(start.index, starts[i + 1]?.index ?? html.length);
    const block = markupOf(raw);
    const container = firstWithClass(ITEMS_CONTAINER, block, 'tradeoffer_items_ctn');
    // The container's own content, from just inside its opening tag (which must
    // not swallow the banner's) to where it closes. One that does not close in
    // this block is not understood, and has no banner as far as this file goes.
    const closesAt = container ? closingOf(block, container.tagEnd) : -1;
    const inside = container && closesAt >= 0 ? block.slice(container.tagEnd, closesAt) : null;
    const banner = inside === null ? null : firstWithClass(BANNER, inside, 'tradeoffer_items_banner');
    const text = banner ? bannerText(banner.inner) : null;
    const state = container && hasClass(container.classes, 'inactive') && banner && text !== null
      ? stateFromBanner(banner.classes, text)
      : null;
    if (state === null) {
      unread.push({
        offerId: start.offerId,
        container: container ? shapeContainer(container.classes) : null,
        banner: banner ? shapeBanner(banner.inner) : null,
      });
      return;
    }
    rows.push({ offerId: start.offerId, state, partnerAccountId: MINIPROFILE.exec(block)?.[1] ?? null });
  });
  return { steamId, language, blocks: starts.length, rows, unread };
}
