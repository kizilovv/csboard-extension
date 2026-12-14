/*
  1.1.47: offer endings from Steam's own page when there is no token.

  01.12.2026, 23:18 UTC: Steam's store stopped giving out the Web API token
  (its `/pointssummary/ajaxgetasyncconfig` answers the front page). Every
  1.1.46 install watching a sale failed its offers read with
  `steam-store-config-unreadable`, signed in and with every access granted, and
  a sale whose offer had already been declined sat open with nobody to say so.
  It closed ninety minutes later only because its seller signed in to Steam in
  the csboard app and the server read the offer itself.

  Pinned here: what the page is trusted to say (endings it was seen to state,
  in English, for this account), what it is never asked to say (an open offer,
  an unconfirmed one, asset ids), and when it is asked at all.
*/

import assert from 'node:assert/strict';
import test, { before } from 'node:test';

import { offersOrPageEndings, failedForWantOfToken } from '../src/background/p2p-offers-fallback.ts';
import { createSteamReadSessionProvider } from '../src/background/steam-read-session-provider.ts';
import { GatewayPayloadError, describeError } from '../src/shared/gateway-dto.ts';
import { PAGE_OFFER_STATE, parseSentOffersPage, stateFromBanner } from '../src/shared/steam-sent-offers-page.ts';

const STEAM_ID = '76561198000000001';
const SENT_URL = `https://steamcommunity.com/profiles/${STEAM_ID}/tradeoffers/sent/`;

/** One offer block, in the shape the sent-offers page was seen to print on 02.12.2026. */
function offerBlock(offerId: string, opts: { banner?: string; bannerClass?: string; ctn?: string; partner?: string } = {}): string {
  const banner = opts.banner === undefined
    ? ''
    : `<div class="tradeoffer_items_banner ${opts.bannerClass ?? ''}">\n\t\t\t\t\t${opts.banner}\t\t\t\t</div>`;
  return `
<div class="tradeoffer" id="tradeofferid_${offerId}">
  <div class="tradeoffer_partner">
    <div class="playerAvatar offline" data-miniprofile="${opts.partner ?? '123456789'}"><img src="https://avatars.steamstatic.com/x.jpg"></div>
  </div>
  <div class="tradeoffer_header">You offered a trade:</div>
  <div class="tradeoffer_items_ctn  ${opts.ctn ?? 'inactive'}">
    ${banner}
    <div class="tradeoffer_items primary">
      <div class="tradeoffer_item_list">
        <div class="trade_item " style="" data-economy-item="classinfo/730/310776668/302028390"><img src="https://community.akamai.steamstatic.com/economy/image/a/73fx73f"></div>
      </div>
    </div>
    <div class="tradeoffer_items_rule"></div>
    <div class="tradeoffer_items secondary"><div class="tradeoffer_item_list"></div></div>
  </div>
  <div class="tradeoffer_footer"><div style="clear: right;"></div></div>
</div>`;
}

function sentPage(blocks: string[], steamId: string | null = STEAM_ID): string {
  return `<!DOCTYPE html><html class=" responsive DesktopUI" lang="en"><head><title>Steam Community :: Trade Offers</title>
<script type="text/javascript">${steamId ? `g_steamID = "${steamId}";` : 'g_steamID = false;'} g_sessionID = "abcdef0123456789abcdef01";</script></head>
<body><div class="profile_leftcol">${blocks.join('\n')}</div><div id="footer">Valve Corporation</div></body></html>`;
}

const THE_PAGE = sentPage([
  offerBlock('9519823555', { banner: 'Trade Declined', partner: '111' }),
  offerBlock('9519000001', { banner: 'Trade Accepted 1 Dec, 2026 @ 11:05pm', bannerClass: 'accepted', partner: '222' }),
  offerBlock('9519000002', { banner: 'Trade Offer Canceled 30 Nov' }),
  offerBlock('9519000003', { banner: 'Counter Offer Made' }),
  offerBlock('9519000004', { banner: 'Items Now Unavailable For Trade' }),
  // Still open: no banner. Its markup was not on the page that was looked at, so it is not read.
  offerBlock('9519000005', { ctn: 'active' }),
  // An ending this file was never shown.
  offerBlock('9519000006', { banner: 'Awaiting Mobile Confirmation' }),
  offerBlock('9519000007', { banner: 'Trade Offer Expired 20 Nov' }),
]);

/*
  The real page, as measured 02.12.2026 in a signed-in browser on the raw HTML
  of `/my/tradeoffers/sent/?l=english` (235 KB, 44 offers, all finished). The
  fixture above was written from a description, before anybody had the page;
  this one is its measured shape, with made-up names and items:

    · `<div class="tradeoffer" id="tradeofferid_N">`: class first, then the id;
    · children of the offer: header, optional message, items container, footer;
    · `<div class="tradeoffer_items_ctn  inactive">`, two spaces, on every
      finished offer, the accepted ones included;
    · the banner is the container's direct child AFTER the «primary» side,
      whose items put 6 to 7 `<div` and 1 to 2.7 KB between the container's
      tag and the banner; `class="tradeoffer_items_banner "` with a trailing
      space, `class="tradeoffer_items_banner accepted"` for an accepted one;
    · the final address is the vanity one, `/id/<name>/tradeoffers/sent?l=english`.
*/
const realItems = (n: number) => Array.from({ length: n }, (_, i) =>
  `<div class="trade_item " style="" data-economy-item="classinfo/730/${1000 + i}/0"><img src="https://x.example/item${i}.png" style="border-color: #D2D2D2;"></div>`).join('\n\t\t\t\t');
const realSide = (side: string, n: number) =>
  `<div class="tradeoffer_items ${side}">\n\t<a class="tradeoffer_avatar playerAvatar tiny offline" href="https://steamcommunity.com/id/someone" data-miniprofile="123456789"><img src="https://x.example/a.jpg"></a>\n\t<div class="tradeoffer_items_avatar_ctn"></div>\n\t<div class="tradeoffer_items_header">You offered:</div>\n\t<div class="tradeoffer_item_list">\n\t\t\t\t${realItems(n)}\n\t\t<div style="clear: left;"></div>\n\t</div>\n</div>`;
function realOffer(id: string, bannerClass: string, text: string, opts: { message?: boolean; items?: number } = {}): string {
  return `<div class="tradeoffer" id="tradeofferid_${id}">\n\t<div class="tradeoffer_header">You offered <a href="https://steamcommunity.com/id/someone">Someone</a> a trade:</div>\n` +
    (opts.message ? '\t<div class="tradeoffer_message"><div class="quote_arrow"></div><div class="quote">gl hf &lt;div class=&quot;tradeoffer_items_banner&quot;&gt;Trade Accepted&lt;/div&gt;</div></div>\n' : '') +
    `\t<div class="tradeoffer_items_ctn  inactive">\n\t\t${realSide('primary', opts.items ?? 3)}\n\t\t<div class="tradeoffer_items_banner ${bannerClass}">\n\t\t\t${text}\t\t\t\t</div>\n\t\t<div class="tradeoffer_items_rule"></div>\n\t\t${realSide('secondary', 1)}\n\t</div>\n\t<div class="tradeoffer_footer">\n\t\t<div style="clear: right;"></div>\n\t</div>\n</div>`;
}
const realPage = (offers: string[], tail = '') =>
  `<!DOCTYPE html>\n<html class=" responsive DesktopUI" lang="en">\n<head><script type="text/javascript">\n\tg_sessionID = "abcdef0123456789abcdef01";\n\tg_steamID = "${STEAM_ID}";\n</script></head><body><div class="profile_leftcol">\n${offers.join('\n')}\n</div>${tail}<div id="footer"><div class="footer_content"></div></div>\n<script type="text/javascript">var g_rgWalletInfo = {"success":false};</script></body></html>`;
const REAL_PAGE = realPage([
  realOffer('9500000001', '', 'Items Now Unavailable For Trade'),
  realOffer('9500000002', 'accepted', 'Trade Accepted 29 Nov, 2026 @ 1:58pm', { message: true, items: 4 }),
  realOffer('9500000003', '', 'Trade Declined '),
  realOffer('9500000004', '', 'Counter Offer Made ', { message: true }),
  realOffer('9500000005', '', 'Trade Offer Canceled 28 Nov, 2026'),
  realOffer('9500000006', 'accepted', 'Trade Accepted 26 Nov, 2026 @ 6:13pm'),
]);

test('the measured shape of the real page: every finished offer is read, in Steam\'s own state numbers', () => {
  const page = parseSentOffersPage(REAL_PAGE);
  assert.equal(page.steamId, STEAM_ID);
  assert.equal(page.language, 'en');
  assert.equal(page.blocks, 6);
  assert.deepEqual(page.rows.map((row) => [row.offerId, row.state]), [
    ['9500000001', 8], ['9500000002', 3], ['9500000003', 7], ['9500000004', 4], ['9500000005', 6], ['9500000006', 3],
  ]);
  assert.deepEqual(page.unread, []);
  assert.equal(page.rows.every((row) => row.partnerAccountId === '123456789'), true);
  // The distance the measurement gave between the container's tag and its banner: several divs, a kilobyte or more.
  const block = realOffer('1', '', 'Trade Declined ', { items: 7 });
  const between = block.slice(block.indexOf('tradeoffer_items_ctn'), block.indexOf('tradeoffer_items_banner'));
  assert.equal((between.match(/<div/g) ?? []).length >= 6, true, 'the fixture keeps the primary side between container and banner');
  assert.equal(between.length >= 1_000, true, 'and its length');
  assert.deepEqual(parseSentOffersPage(realPage([block])).rows.map((row) => row.state), [7]);
});

test('the real shape, still open or awaiting confirmation: no state, and the shape is what goes up', () => {
  // Neither was on the measured page. Whatever they look like, an `inactive` container with an unknown label is not an ending.
  const waiting = realOffer('9500000007', '', 'Awaiting Mobile Confirmation');
  const open = realOffer('9500000008', '', 'x').replace('tradeoffer_items_ctn  inactive', 'tradeoffer_items_ctn  active').replace(/<div class="tradeoffer_items_banner ">[\s\S]*?<\/div>\n/, '');
  const page = parseSentOffersPage(realPage([waiting, open]));
  assert.deepEqual(page.rows, []);
  assert.deepEqual(page.unread, [
    { offerId: '9500000007', container: 'tradeoffer_items_ctn inactive', banner: 'Awaiting Mobile Confirmation' },
    { offerId: '9500000008', container: 'tradeoffer_items_ctn active', banner: null },
  ]);
});

test('a comment or a script is not markup: a `<div` or a banner written inside one is neither', () => {
  // The case that shifted the depth count: a finished offer with no banner of its own, a commented-out `<div` in
  // its container, and a banner-shaped element after the container.
  const noBanner = realOffer('1', '', 'x').replace(/<div class="tradeoffer_items_banner ">[\s\S]*?<\/div>\n/, '<!-- <div -->\n');
  const trap = noBanner.replace('<div class="tradeoffer_footer">', '<div class="tradeoffer_items_banner ">Trade Declined</div><div class="tradeoffer_footer">');
  assert.deepEqual(parseSentOffersPage(realPage([trap])).rows, []);
  // A banner inside a comment, or printed by a script, is not the offer's banner.
  const commented = realOffer('2', '', 'x').replace(/<div class="tradeoffer_items_banner ">[\s\S]*?<\/div>\n/, '<!-- <div class="tradeoffer_items_banner ">Trade Accepted</div> -->\n');
  const scripted = realOffer('3', '', 'x').replace(/<div class="tradeoffer_items_banner ">[\s\S]*?<\/div>\n/, '<script>var t = \'<div class="tradeoffer_items_banner accepted">Trade Accepted</div>\';</script>\n');
  assert.deepEqual(parseSentOffersPage(realPage([commented, scripted])).rows, []);
  // Ordinary comments and scripts around a real banner change nothing.
  const noisy = realOffer('4', 'accepted', 'Trade Accepted 1 Dec').replace('<div class="tradeoffer_items_rule">', '<!-- rule --><script>var a = 1;</script><div class="tradeoffer_items_rule">');
  assert.deepEqual(parseSentOffersPage(realPage([noisy], '<!-- tail --><script>var b = "</div>";</script>')).rows.map((row) => row.state), [3]);
  // One that never closes swallows what follows it, as in a browser: inside a container it costs that offer its
  // state (the container no longer closes), and the offers before it keep theirs.
  const unclosed = realOffer('6', '', 'Trade Declined ').replace('<div class="tradeoffer_items primary">', '<!-- never closed <div class="tradeoffer_items primary">');
  assert.deepEqual(parseSentOffersPage(realPage([realOffer('5', '', 'Trade Declined '), unclosed])).rows.map((row) => row.offerId), ['5']);
  // In the page's tail, after the last offer, it costs nothing: that offer's own markup was complete.
  for (const tail of ['<!-- never closed', '<script>var a = "<div class=\\"tradeoffer_items_banner\\">Trade Accepted</div>";', '<script>var s = "<!--";</script><p>x</p>']) {
    assert.deepEqual(parseSentOffersPage(realPage([realOffer('7', '', 'Trade Declined ')], tail)).rows.map((row) => [row.offerId, row.state]), [['7', 7]], tail);
  }
  // `<scripts-x>` is not a script.
  assert.deepEqual(parseSentOffersPage(realPage([realOffer('8', 'accepted', 'Trade Accepted 1 Dec')], '<scripts-x></scripts-x>')).rows.map((row) => row.state), [3]);
});

test('blanking is one pass: a page full of comments, or of scripts, costs milliseconds', () => {
  // 235 KB is the real page; a hundred thousand comments in it used to cost seconds, three megabytes did not finish.
  for (const filler of ['<!-- c -->', '<script>1</script>', '<!---->']) {
    const tail = filler.repeat(Math.ceil(2_500_000 / filler.length));
    const started = Date.now();
    const page = parseSentOffersPage(realPage([realOffer('1', 'accepted', 'Trade Accepted 1 Dec'), realOffer('2', '', 'Trade Declined ')], tail));
    assert.equal(Date.now() - started < 3_000, true, `${filler} x ${tail.length} chars took ${Date.now() - started} ms`);
    assert.deepEqual(page.rows.map((row) => row.state), [3, 7], filler);
  }
});

test('comments and script ends as a browser reads them: `<!-->`, `<!--->` and `</script >` are whole', () => {
  for (const noise of ['<!-->', '<!--->', '<script>var a = 1;</script >', '<script >1</script\n>']) {
    const offer = realOffer('1', '', 'Trade Declined ').replace('<div class="tradeoffer_items primary">', `${noise}<div class="tradeoffer_items primary">`);
    assert.deepEqual(parseSentOffersPage(realPage([offer])).rows.map((row) => row.state), [7], noise);
  }
});

test('the account id is found with plain searches: scripts that never close cost milliseconds', () => {
  const started = Date.now();
  assert.equal(parseSentOffersPage(`<html lang="en">${'<script>'.repeat(300_000)}`).steamId, null);
  assert.equal(Date.now() - started < 2_000, true, 'no rescan of the page per unclosed script');
  // The id is still taken only from inside a script, and from the first script that states it.
  assert.equal(parseSentOffersPage(`<p>g_steamID = "76561198000000009";</p><script>var x = 1;</script><script> g_steamID = "${STEAM_ID}";</script>`).steamId, STEAM_ID);
});

test('the page states five endings, and each is read as Steam\'s own state number', () => {
  const page = parseSentOffersPage(THE_PAGE);
  assert.equal(page.steamId, STEAM_ID);
  assert.equal(page.blocks, 8);
  assert.deepEqual(page.rows, [
    { offerId: '9519823555', state: 7, partnerAccountId: '111' },
    { offerId: '9519000001', state: 3, partnerAccountId: '222' },
    { offerId: '9519000002', state: 6, partnerAccountId: '123456789' },
    { offerId: '9519000003', state: 4, partnerAccountId: '123456789' },
    { offerId: '9519000004', state: 8, partnerAccountId: '123456789' },
  ]);
  assert.deepEqual(PAGE_OFFER_STATE, { accepted: 3, countered: 4, canceled: 6, declined: 7, invalidItems: 8 });
});

test('an open offer, an unconfirmed one and any banner not seen are not reported as anything', () => {
  const ids = parseSentOffersPage(THE_PAGE).rows.map((row) => row.offerId);
  for (const unread of ['9519000005', '9519000006', '9519000007']) {
    assert.equal(ids.includes(unread), false, `offer ${unread} must not be given a state`);
  }
  // «Active» starts the buyer's clock on csboard: it is never guessed from the absence of a banner.
  assert.equal(parseSentOffersPage(sentPage([offerBlock('1', { ctn: 'active' })])).rows.length, 0);
  for (const text of ['Awaiting Mobile Confirmation', 'Awaiting Email Confirmation', 'Trade On Hold', 'In Escrow', 'Trade Offer Expired', '']) {
    assert.equal(stateFromBanner('', text), null, text);
  }
});

test('the words are the state: another language, or the class without the words, is not read', () => {
  // `?l=english` was not honoured: the same offers in Russian.
  const russian = sentPage([
    offerBlock('1', { banner: 'Обмен принят 1 дек', bannerClass: 'accepted' }),
    offerBlock('2', { banner: 'Обмен отклонён' }),
  ]);
  assert.deepEqual(parseSentOffersPage(russian).rows, []);
  assert.equal(stateFromBanner('tradeoffer_items_banner accepted', 'Обмен принят'), null);
  // The date that follows the words is ignored; words in the middle of other text are not a state.
  assert.equal(stateFromBanner('', 'Trade Accepted 1 Dec, 2026 @ 11:05pm'), 3);
  assert.equal(stateFromBanner('', 'Trade Offer Cancelled'), 6);
  assert.equal(stateFromBanner('', 'This was not a Trade Declined banner'), null);
});

test('a page that prints an offer id twice is not understood, and neither copy is believed', () => {
  const page = parseSentOffersPage(sentPage([
    offerBlock('7', { banner: 'Trade Declined' }),
    offerBlock('8', { banner: 'Trade Accepted', bannerClass: 'accepted' }),
    offerBlock('7', { banner: 'Trade Accepted', bannerClass: 'accepted' }),
  ]));
  assert.deepEqual(page.rows.map((row) => row.offerId), ['8']);
});

test('a page with no offers, and a page that is not the offers page, read as nothing', () => {
  assert.deepEqual(parseSentOffersPage(sentPage([])).rows, []);
  assert.deepEqual(parseSentOffersPage('<html><body>Sign In</body></html>'), { steamId: null, language: null, blocks: 0, rows: [], unread: [] });
  assert.deepEqual(parseSentOffersPage('').rows, []);
});

/*
  The page carries other people's text (persona names, trade messages), and
  whatever follows the last offer. Steam escapes user text; the parser is
  written not to depend on that more than it has to.
*/
test('a banner counts only inside its own finished offer', () => {
  // After the page's last offer, which is still open: a banner-shaped element in the footer is not its ending.
  const strayAfterLast = sentPage([offerBlock('1', { ctn: 'active' })])
    .replace('<div id="footer">', '<div class="tradeoffer_items_banner accepted">Trade Accepted</div><div id="footer">');
  assert.deepEqual(parseSentOffersPage(strayAfterLast).rows, []);
  // A banner printed under an offer whose items are not marked finished is not believed.
  assert.deepEqual(parseSentOffersPage(sentPage([offerBlock('2', { ctn: 'active', banner: 'Trade Accepted', bannerClass: 'accepted' })])).rows, []);
  // A banner before the offer's item container (in the header, say) is not the offer's banner.
  const early = sentPage([offerBlock('3', { banner: 'Trade Declined' })])
    .replace('<div class="tradeoffer_header">', '<div class="tradeoffer_items_banner">Trade Accepted</div><div class="tradeoffer_header">');
  assert.deepEqual(parseSentOffersPage(early).rows, [{ offerId: '3', state: 7, partnerAccountId: '123456789' }]);
  // An open offer followed by a declined one: the second offer's banner is never read for the first.
  assert.deepEqual(
    parseSentOffersPage(sentPage([offerBlock('4', { ctn: 'active' }), offerBlock('5', { banner: 'Trade Declined' })])).rows.map((row) => row.offerId),
    ['5'],
  );
});

test('the last offer on the page ends where its item container closes, not at the end of the document', () => {
  // Finished by its container's mark, with no banner of its own; a banner-shaped element follows in the page's tail.
  const noBanner = offerBlock('1').replace('<div class="tradeoffer_items_ctn  inactive">', '<div class="tradeoffer_items_ctn  inactive">');
  const tail = sentPage([noBanner]).replace('<div id="footer">', '<div class="tradeoffer_items_banner">Trade Declined</div><div id="footer">');
  const page = parseSentOffersPage(tail);
  assert.deepEqual(page.rows, []);
  assert.deepEqual(page.unread, [{ offerId: '1', container: 'tradeoffer_items_ctn inactive', banner: null }]);
  // A container that never closes is not understood: no state.
  const unclosed = '<html lang="en"><script>g_steamID = "76561198000000001";</script><div class="tradeoffer" id="tradeofferid_2"><div class="tradeoffer_items_ctn inactive"><div class="tradeoffer_items_banner">Trade Accepted</div>';
  assert.deepEqual(parseSentOffersPage(unclosed).rows, []);
});

test('of a block nobody understands, only class names and plain label text may leave', () => {
  const persona = parseSentOffersPage(sentPage([
    offerBlock('1', { banner: 'Awaiting <span class="x">Some Persona</span> to confirm' }),
    offerBlock('2', { banner: 'Ожидает подтверждения <b>!</b>' }),
    offerBlock('3', { banner: 'On hold until 9 Dec, 2026 @ 10:00am &amp; <a href="https://example.com">more</a>' }),
  ])).unread;
  // Text inside a nested element is not taken; neither is anything but letters, digits and plain punctuation.
  assert.deepEqual(persona.map((shape) => shape.banner), ['Awaiting', '', 'On hold until 9 Dec, 2026 @ 10:00am amp']);
  // A class attribute with anything but names in it is not sent at all.
  const odd = '<div class="tradeoffer" id="tradeofferid_4"><div class="tradeoffer_items_ctn x&#x27;y=z"><div class="tradeoffer_items_banner">Whatever</div></div></div>';
  assert.deepEqual(parseSentOffersPage(sentPage([odd])).unread, [{ offerId: '4', container: null, banner: 'Whatever' }]);
});

test('a page with a tag that never closes is refused in milliseconds, not scanned to its end per tag', () => {
  const hostile = `<html lang="en">${'<div '.repeat(40_000)}`;
  const started = Date.now();
  assert.deepEqual(parseSentOffersPage(hostile).rows, []);
  assert.equal(Date.now() - started < 2_000, true, 'the parse must not go quadratic');
});

test('an offer starts at a real id attribute, a banner at a whole class name', () => {
  const lookalikes = sentPage([
    '<div class="tradeoffer" data-id="tradeofferid_900"><div class="tradeoffer_items_ctn inactive"><div class="tradeoffer_items_banner">Trade Accepted</div></div></div>',
    offerBlock('6', { banner: 'Trade Declined' }).replace('tradeoffer_items_banner ', 'tradeoffer_items_banner-old '),
  ]);
  const page = parseSentOffersPage(lookalikes);
  assert.deepEqual(page.rows, []);
  assert.equal(page.blocks, 1, 'only the real id attribute opens an offer');
});

test('escaped text that looks like markup is text; the account id is read only from a script', () => {
  const message = '&lt;div id=&quot;tradeofferid_999&quot;&gt;&lt;div class=&quot;tradeoffer_items_banner&quot;&gt;Trade Accepted&lt;/div&gt; g_steamID = &quot;76561198000000009&quot;;';
  const withMessage = sentPage([offerBlock('7', { ctn: 'active' }).replace('You offered a trade:', `You offered a trade: ${message}`)]);
  const page = parseSentOffersPage(withMessage);
  assert.deepEqual(page.rows, []);
  assert.equal(page.blocks, 1);
  assert.equal(page.steamId, STEAM_ID);
  // The three words outside any script (a persona name, a quote) name nobody.
  const outside = '<html lang="en"><body><div class="persona">g_steamID = "76561198000000009";</div></body></html>';
  assert.equal(parseSentOffersPage(outside).steamId, null);
});

test('the page says which language it is in', () => {
  assert.equal(parseSentOffersPage(THE_PAGE).language, 'en');
  assert.equal(parseSentOffersPage(THE_PAGE.replace('lang="en"', 'lang="ru"')).language, 'ru');
  assert.equal(parseSentOffersPage('<html><body></body></html>').language, null);
});

/*
  The shapes nobody has looked at are learned from the field: a block that got
  no state is described by its container's class names and the start of its
  banner, and nothing else from the page.
*/
test('a block that got no state is described by its classes and the start of its banner, nothing else', () => {
  const page = parseSentOffersPage(THE_PAGE);
  assert.deepEqual(page.unread, [
    { offerId: '9519000005', container: 'tradeoffer_items_ctn active', banner: null },
    { offerId: '9519000006', container: 'tradeoffer_items_ctn inactive', banner: 'Awaiting Mobile Confirmation' },
    { offerId: '9519000007', container: 'tradeoffer_items_ctn inactive', banner: 'Trade Offer Expired 20 Nov' },
  ]);
  // Every block is in exactly one of the two lists.
  assert.equal(page.rows.length + page.unread.length, page.blocks);
  // Long text is cut; an offer with no container this file knows is described as such.
  const long = parseSentOffersPage(sentPage([
    offerBlock('1', { banner: `Something Steam Says ${'x'.repeat(200)}`, ctn: `inactive ${'c'.repeat(200)}` }),
    '<div class="tradeoffer" id="tradeofferid_2"><div class="something_else">no items here</div></div>',
  ])).unread;
  assert.equal(long[0]?.banner?.length, 60);
  assert.equal(long[0]?.container?.length, 80);
  assert.deepEqual(long[1], { offerId: '2', container: null, banner: null });
  // Nothing of the block's other content: no partner, no item, no message.
  assert.deepEqual(Object.keys(page.unread[0] ?? {}).sort(), ['banner', 'container', 'offerId']);
});

// ── the provider's read: whose page, and which page ─────────────────────────

function pageResponse(body: string, url: string, status = 200): Response {
  const response = new Response(body, { status });
  Object.defineProperty(response, 'url', { value: url });
  return response;
}

function providerOnPage(answer: () => Response) {
  const asked: Array<{ url: string; credentials: unknown }> = [];
  const provider = createSteamReadSessionProvider({
    steamId: STEAM_ID,
    fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
      asked.push({ url: String(input), credentials: init?.credentials });
      return answer();
    }) as typeof fetch,
  });
  return { provider, asked };
}

const reasonOf = (error: unknown) => (error instanceof GatewayPayloadError ? error.safeContext['reason'] : undefined);

test('the seller\'s own sent-offers page is asked in English, with his cookies, and needs no token', async () => {
  const { provider, asked } = providerOnPage(() => pageResponse(THE_PAGE, SENT_URL));
  assert.deepEqual(provider.lastUnreadOfferShapes(), [], 'nothing before a page was read');
  const rows = await provider.readSentOfferEndingsFromPage();
  assert.deepEqual(asked, [{ url: 'https://steamcommunity.com/my/tradeoffers/sent/?l=english', credentials: 'include' }]);
  assert.equal(rows.length, 5);
  assert.deepEqual(provider.lastUnreadOfferShapes().map((shape) => shape.offerId), ['9519000005', '9519000006', '9519000007']);
  assert.deepEqual(rows[0], { offerId: '9519823555', state: 7, partnerAccountId: '111' });
  // A vanity profile url is the same page.
  const vanity = providerOnPage(() => pageResponse(THE_PAGE, 'https://steamcommunity.com/id/some_name/tradeoffers/sent/'));
  assert.equal((await vanity.provider.readSentOfferEndingsFromPage()).length, 5);
  // The final address exactly as measured on the real page: vanity name, no id64, no trailing slash, the language
  // query kept. Whose page it is rests on `g_steamID`, not on the address.
  const measured = providerOnPage(() => pageResponse(REAL_PAGE, 'https://steamcommunity.com/id/some-name_1/tradeoffers/sent?l=english'));
  assert.deepEqual((await measured.provider.readSentOfferEndingsFromPage()).map((row) => row.state), [8, 3, 7, 4, 6, 3]);
});

test('signed out, the request lands on the login page: nothing is read from it', async () => {
  const login = providerOnPage(() => pageResponse(
    '<html><body>Sign In</body></html>',
    'https://steamcommunity.com/login/home/?goto=%2Fmy%2Ftradeoffers%2Fsent%2F',
  ));
  await assert.rejects(login.provider.readSentOfferEndingsFromPage(), (error) => {
    assert.equal(reasonOf(error), 'steam-session-unavailable');
    return true;
  });
  // A page with the right words at another address is not the offers page either.
  const elsewhere = providerOnPage(() => pageResponse(THE_PAGE, 'https://steamcommunity.com/market/'));
  await assert.rejects(elsewhere.provider.readSentOfferEndingsFromPage(), (error) => {
    assert.equal(reasonOf(error), 'steam-session-unavailable');
    return true;
  });
  const offSite = providerOnPage(() => pageResponse(THE_PAGE, `https://example.com/profiles/${STEAM_ID}/tradeoffers/sent/`));
  await assert.rejects(offSite.provider.readSentOfferEndingsFromPage(), /INVALID_PAYLOAD/);
});

test('another account\'s page, or a page that names nobody, is not read as this seller\'s', async () => {
  const other = providerOnPage(() => pageResponse(
    sentPage([offerBlock('1', { banner: 'Trade Declined' })], '76561198000000009'),
    'https://steamcommunity.com/profiles/76561198000000009/tradeoffers/sent/',
  ));
  await assert.rejects(other.provider.readSentOfferEndingsFromPage(), (error) => {
    assert.equal(reasonOf(error), 'steam-account-mismatch');
    return true;
  });
  // Another account's page gives no shapes either: nothing of it is kept.
  assert.deepEqual(other.provider.lastUnreadOfferShapes(), []);
  const nobody = providerOnPage(() => pageResponse(sentPage([offerBlock('1', { banner: 'Trade Declined' })], null), SENT_URL));
  await assert.rejects(nobody.provider.readSentOfferEndingsFromPage(), (error) => {
    assert.equal(reasonOf(error), 'steam-offers-page-unreadable');
    return true;
  });
  // Steam served the page in another language: no ending on it is in words this build knows.
  const russian = providerOnPage(() => pageResponse(THE_PAGE.replace('lang="en"', 'lang="ru"'), SENT_URL));
  await assert.rejects(russian.provider.readSentOfferEndingsFromPage(), (error) => {
    assert.equal(reasonOf(error), 'steam-offers-page-unreadable');
    return true;
  });
  // Far larger than the page ever is: not parsed.
  const huge = providerOnPage(() => pageResponse(`${THE_PAGE}<!--${'x'.repeat(3_000_000)}-->`, SENT_URL));
  await assert.rejects(huge.provider.readSentOfferEndingsFromPage(), (error) => {
    assert.equal(reasonOf(error), 'steam-offers-page-unreadable');
    return true;
  });
  const down = providerOnPage(() => pageResponse('', SENT_URL, 503));
  await assert.rejects(down.provider.readSentOfferEndingsFromPage(), (error) => {
    assert.equal(reasonOf(error), 'steam-offers-page-unreadable');
    assert.match(describeError(error), /status=503/);
    return true;
  });
});

// ── when the page is asked ─────────────────────────────────────────────────

const noToken = (reason: string) => new GatewayPayloadError('INVALID_PAYLOAD', { reason });
const ending = (offerId: string, state: number) => ({ offerId, state, partnerAccountId: null });
const asRow = (row: { offerId: string; state: number }) => ({ offerId: row.offerId, state: row.state });

test('a token read that works is the read: the page is not asked', async () => {
  let pageAsked = 0;
  const result = await offersOrPageEndings(
    async () => [{ offerId: '1', state: 2 }],
    async () => { pageAsked += 1; return [ending('1', 7)]; },
    asRow,
  );
  assert.deepEqual(result, { offers: [{ offerId: '1', state: 2 }], via: 'token' });
  assert.equal(pageAsked, 0);
});

test('no token to read with (the store gave none, no access, store signed out): the page answers', async () => {
  for (const reason of ['steam-store-config-unreadable', 'steam-store-access-missing', 'steam-session-unavailable']) {
    const result = await offersOrPageEndings(
      async () => { throw noToken(reason); },
      async () => [ending('9519823555', 7)],
      asRow,
    );
    assert.deepEqual(result, { offers: [{ offerId: '9519823555', state: 7 }], via: 'page' }, reason);
    assert.equal(failedForWantOfToken(noToken(reason)), true, reason);
  }
  // The store signed out, as the provider reports it (with what the renewal came to): still «no token».
  assert.equal(failedForWantOfToken(new GatewayPayloadError('INVALID_PAYLOAD', { reason: 'steam-session-unavailable', renewal: 'refused' })), true);
});

test('Steam failing one request is not «no token»: the page is not asked and the failure stands', async () => {
  let pageAsked = 0;
  const page = async () => { pageAsked += 1; return [ending('1', 7)]; };
  for (const error of [
    new GatewayPayloadError('INVALID_PAYLOAD', { reason: 'steam-read-failed', status: 429 }),
    new GatewayPayloadError('INVALID_PAYLOAD', { reason: 'steam-read-failed', status: 502 }),
    // The store or the community page answering 429 or 502 is thrown under the
    // «no session» name, with its status: Steam having a bad minute, not «no token».
    new GatewayPayloadError('INVALID_PAYLOAD', { reason: 'steam-session-unavailable', status: 429 }),
    new GatewayPayloadError('INVALID_PAYLOAD', { reason: 'steam-session-unavailable', status: 502 }),
    new GatewayPayloadError('INVALID_PAYLOAD', { reason: 'steam-session-unavailable', status: 503 }),
    new GatewayPayloadError('INVALID_PAYLOAD', { reason: 'steam-account-mismatch' }),
    new TypeError('Failed to fetch'),
  ]) {
    await assert.rejects(offersOrPageEndings(async () => { throw error; }, page, asRow), (thrown) => thrown === error);
    assert.equal(failedForWantOfToken(error), false);
  }
  assert.equal(pageAsked, 0);
});

test('when the page cannot be read either, the token\'s reason is the one reported', async () => {
  const tokenError = noToken('steam-store-config-unreadable');
  const seen: unknown[] = [];
  await assert.rejects(
    offersOrPageEndings(
      async () => { throw tokenError; },
      async () => { throw noToken('steam-offers-page-unreadable'); },
      asRow,
      (error) => { seen.push(reasonOf(error)); },
    ),
    (thrown) => thrown === tokenError,
  );
  assert.deepEqual(seen, ['steam-offers-page-unreadable']);
});

// ── the tracker, end to end: the sale of 01.12 ──────────────────────────────

const posts: Array<{ path: string; body: Record<string, unknown> }> = [];
let trackP2PTrades: typeof import('../src/background/p2p-trade-tracker.ts').trackP2PTrades;

before(async () => {
  (globalThis as Record<string, unknown>)['chrome'] = {
    storage: { local: { get: async () => ({}), set: async () => {}, remove: async () => {} } },
    runtime: { id: 'page-fallback-test', getManifest: () => ({ version: '0.0.0-test' }) },
    alarms: { create() {}, get: async () => undefined },
  };
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { 'Content-Type': 'application/json' } });
    if (init?.method === 'POST') {
      posts.push({ path: url.pathname, body: JSON.parse(String(init.body)) as Record<string, unknown> });
      return json({});
    }
    if (url.pathname.endsWith('/p2p/my/sales') && url.searchParams.get('scope') === 'watch') {
      return json([
        // The sale that sat open: offer created 23:47:42, declined by the buyer.
        { orderId: 'cmx5cjqu00lleda01jmroa3vc', steamTradeOfferId: '9519823555', assetIdToGive: '54536957107' },
        // One whose offer is still open on Steam.
        { orderId: 'order-open', steamTradeOfferId: '9519000005', assetIdToGive: '555' },
      ]);
    }
    if (url.pathname.endsWith('/p2p/my/sales')) {
      // Accepted and, as far as csboard knows, not sent: the «sent outside csboard» check looks at these.
      return json([{ orderId: 'order-unsent', assetIdToGive: '777', buyerSteamId64: '76561197960265950', sellerAcceptedAt: '2026-12-01T23:00:00.000Z' }]);
    }
    return json([]);
  }) as typeof fetch;
  ({ trackP2PTrades } = await import('../src/background/p2p-trade-tracker.ts'));
});

function trackerReader(tokenError: unknown, page: () => Promise<Array<{ offerId: string; state: number; partnerAccountId: string | null }>>) {
  return async () => (await offersOrPageEndings(
    async () => { throw tokenError; },
    page,
    (row) => ({ offerId: row.offerId, state: row.state, givenAssetIds: [] as string[] }),
  )).offers;
}

test('with no token, the declined offer is reported from the page and the open one is left alone', async () => {
  posts.length = 0;
  const outcome = await trackP2PTrades(
    trackerReader(noToken('steam-store-config-unreadable'), async () => parseSentOffersPage(THE_PAGE).rows),
  );
  const statuses = posts.filter((post) => post.path.endsWith('/p2p/ext/trade-status'));
  assert.deepEqual(statuses.map((post) => post.body), [
    { orderId: 'cmx5cjqu00lleda01jmroa3vc', steamTradeOfferId: '9519823555', state: 7 },
  ]);
  // The read worked, by the page: csboard is not told the extension cannot read offers.
  assert.equal(outcome.errors.offers, undefined);
  // No asset ids on the page, so no offer is ever taken for a sale «sent outside csboard».
  assert.equal(posts.some((post) => post.path.endsWith('/sent')), false);
  assert.equal(outcome.shapes, undefined, 'no shapes unless the page reader hands them over');
});

test('the shapes of WATCHED offers the page could not read go on the outcome, and only those', async () => {
  posts.length = 0;
  const page = parseSentOffersPage(THE_PAGE);
  const outcome = await trackP2PTrades(
    trackerReader(noToken('steam-store-config-unreadable'), async () => page.rows),
    undefined,
    () => page.unread,
  );
  // csboard watches 9519823555 (declined: read, so no shape) and 9519000005 (open: not read).
  // 9519000006 and 9519000007 are the seller's own business and stay in his browser.
  assert.deepEqual(outcome.shapes, [{ offerId: '9519000005', container: 'tradeoffer_items_ctn active', banner: null }]);
});

test('one example of each distinct shape: five ordinary open offers do not hide the unusual one', async () => {
  posts.length = 0;
  const open = { container: 'tradeoffer_items_ctn active', banner: null };
  const shapes = [
    ...Array.from({ length: 6 }, () => ({ offerId: '9519000005', ...open })),
    { offerId: '9519823555', container: 'tradeoffer_items_ctn inactive', banner: 'Awaiting Mobile Confirmation' },
  ];
  const outcome = await trackP2PTrades(
    trackerReader(noToken('steam-store-config-unreadable'), async () => []),
    undefined,
    () => shapes,
  );
  assert.deepEqual(outcome.shapes, [
    { offerId: '9519000005', ...open },
    { offerId: '9519823555', container: 'tradeoffer_items_ctn inactive', banner: 'Awaiting Mobile Confirmation' },
  ]);
});

test('«no banner» and «a banner with no plain text» are two shapes, and both go up', async () => {
  posts.length = 0;
  const ctn = 'tradeoffer_items_ctn inactive';
  const outcome = await trackP2PTrades(
    trackerReader(noToken('steam-store-config-unreadable'), async () => []),
    undefined,
    () => [{ offerId: '9519000005', container: ctn, banner: null }, { offerId: '9519823555', container: ctn, banner: '' }],
  );
  assert.equal(outcome.shapes?.length, 2);
});

test('a few shapes a report, and none when the token read worked or the read failed', async () => {
  const many = Array.from({ length: 9 }, (_, i) => ({ offerId: '9519000005', container: `c${i}`, banner: null }));
  const capped = await trackP2PTrades(
    trackerReader(noToken('steam-store-config-unreadable'), async () => []),
    undefined,
    () => many,
  );
  assert.equal(capped.shapes?.length, 5);
  const failed = await trackP2PTrades(
    trackerReader(noToken('steam-store-config-unreadable'), async () => { throw noToken('steam-session-unavailable'); }),
    undefined,
    () => many,
  );
  assert.equal(failed.shapes, undefined);
});

test('the status report carries the shapes when there are some, and no such field when there are none', async () => {
  const { reportExtensionStatus } = await import('../src/background/p2p-trade-tracker.ts');
  const base = {
    version: '1.1.47', steamId: STEAM_ID, tokenOk: false, permissions: { steamCommunity: true },
    lastPassAt: null, nextPassAt: null, steamSession: 'ok' as const, steamOkAt: null,
  };
  posts.length = 0;
  await reportExtensionStatus({
    ...base,
    outcome: {
      watched: { sales: 2, purchases: 0, unsent: 0 }, errors: {},
      shapes: [{ offerId: '9519000005', container: 'tradeoffer_items_ctn active', banner: null }],
    },
  });
  await reportExtensionStatus({ ...base, outcome: { watched: { sales: 2, purchases: 0, unsent: 0 }, errors: {} } });
  const [withShapes, without] = posts.filter((post) => post.path.endsWith('/p2p/ext/status')).map((post) => post.body);
  assert.deepEqual(withShapes?.['offerShapes'], [{ offerId: '9519000005', container: 'tradeoffer_items_ctn active', banner: null }]);
  assert.equal('offerShapes' in (without ?? {}), false);
});

test('the status report says how the offers were read, when they were', async () => {
  const { reportExtensionStatus } = await import('../src/background/p2p-trade-tracker.ts');
  const base = {
    version: '1.1.48', steamId: STEAM_ID, tokenOk: false, permissions: { steamCommunity: true, cookies: false },
    lastPassAt: null, nextPassAt: null, steamSession: 'ok' as const, steamOkAt: null,
  };
  const watched = { sales: 1, purchases: 0, unsent: 0 };
  posts.length = 0;
  await reportExtensionStatus({ ...base, outcome: { watched, errors: {}, via: 'page' } });
  await reportExtensionStatus({ ...base, outcome: { watched, errors: {}, via: 'token' } });
  await reportExtensionStatus({ ...base, outcome: { watched, errors: { offers: 'x' } } });
  const sent = posts.filter((post) => post.path.endsWith('/p2p/ext/status')).map((post) => post.body);
  assert.deepEqual(sent.map((body) => body?.['offersVia']), ['page', 'token', undefined]);
  assert.deepEqual(sent[0]?.['permissions'], { steamCommunity: true, cookies: false });
});

test('with no token and no page, nothing is reported and csboard hears the token\'s reason', async () => {
  posts.length = 0;
  const outcome = await trackP2PTrades(
    trackerReader(noToken('steam-store-config-unreadable'), async () => { throw noToken('steam-session-unavailable'); }),
  );
  assert.equal(posts.filter((post) => post.path.endsWith('/p2p/ext/trade-status')).length, 0);
  assert.match(outcome.errors.offers ?? '', /reason=steam-store-config-unreadable/);
});
