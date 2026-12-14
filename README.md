# CSBOARD extension

**Install from the Chrome Web Store:** <https://chromewebstore.google.com/detail/csboard-tool-for-cs2-trad/lbaohfibjjcofpfcljmmffenioebpipl>

This repository holds the source of the extension that is live in the Store. Every Store
release is pushed here with a `v<version>` tag and a GitHub release that carries the zip
built from that tag, so you can rebuild it and compare it with the Store copy.

- Homepage: <https://csboard.com>
- Privacy policy: [PRIVACY.md](PRIVACY.md)
- Terms: <https://csboard.com/en/terms>
- License: [MIT](LICENSE); bundled libraries: [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)
- Release notes: [CHANGELOG.md](CHANGELOG.md)

## What it does

It is the browser half of the CSBOARD marketplace and a CS2 trading helper for Steam
Community, CSFloat and Buff163.

**On the pages you visit**

- Prices from several sources on Steam inventory, market, trade-offer, trade-history and
  profile pages; float, paint seed and sticker details; links to the same item on CSFloat
  and Buff163. On CSFloat and (opt-in) Buff163 it adds listing age, price comparisons and
  currency display.
- Steam Market **Sell**, **Quick Sell**, **Instant Sell** and bulk review. These run only on
  your click on the Steam page and go straight to Steam.
- On Steam's trade offers page: an accept button and a one-click decline that skips Steam's
  confirm dialog.

**Trades for CSBOARD orders.** These run when the csboard.com / csboard.trade page asks the
extension (normally on your button press there) or on the extension's own timer. The extension does not do Steam
Guard confirmations: an offer that gives items away still needs your confirmation in the Steam
mobile app.

- **Sends a P2P trade offer** for your sale when the CSBOARD site asks for it. The site passes only
  the order id; the extension fetches the items, buyer trade link and message from CSBOARD and
  sends the offer from your Steam session. Top-up deals and multi-offer trade tasks work the
  same way. A trade task is refused if the signed-in Steam account is not the task's sender.
- **Accepts a swap offer** when the CSBOARD site asks, after checking it on Steam: it
  must be active, come from the bot CSBOARD names (when CSBOARD names one), and ask only for the items you sold.
- **Gift auto-accept** ("Accept gifts", **off by default**). When on, every few minutes it
  accepts received offers that take nothing from you and that CSBOARD confirms as its own
  delivery. The switch is shared with your CSBOARD account: turning it on or off on the site,
  in the app or in the popup changes it everywhere.
- **Cancels** offers that CSBOARD has queued for cancellation (for example an expired order),
  never one Steam already shows as accepted.
- Tracks the state of offers and trades for your CSBOARD orders and can prove a delivered
  trade to CSBOARD's notary (TLSNotary, below).
- Keeps your Steam login alive: if Steam signed you out it may open one background
  Steam tab (once a day; every 30 minutes while Steam does not answer), and with the optional `*.steampowered.com` permission it
  renews the login the way Steam's store page does.

## What it sends to CSBOARD

Requests go to `https://csboard.com/api` or `https://csboard.trade/api` with your CSBOARD
login cookie.

| What | When |
|---|---|
| Status check-in: extension version, your SteamID64, whether a Steam login and the optional permissions are present, error strings, counts of watched orders, time of the last pass | Every 1 minute by default (CSBOARD may slow it to 5 minutes) |
| Full pass: reads your CSBOARD sales and orders, reports the state of their Steam offers, uploads Steam trade-history rows that name those items (trade id, partner SteamID, status, time, asset ids), fetches the cancel / gift-check / notary lists | Every 3 minutes by default (up to 15) |
| Inventory snapshot (CS2 contexts 2 and 16) | When the CSBOARD site asks for a refresh |
| Steam offers exchanged with people you chat with on CSBOARD (ids, partner, state, items) | Every 10 minutes; on by default, a popup switch |
| Price feeds and exchange rates (downloads) | Every 5 to 60 minutes |
| Encrypted portfolio sync (HPKE, signed by a per-install device key) | Only after you pair with CSFolder and turn it on |

The CSFolder portfolio sync is opt-in: after pairing, it uploads the normalized inventory
(contexts 2 and 16) and up to 100 most recent Steam trades, encrypted, with automatic sync
about once per hour. With Trade History on, accepted offers from the last 30 days add an
optional completed trade id and a marketplace hint. Active trade offers and raw Steam offer
notes or messages are not uploaded on this path.

Your Steam login token and `sessionid` are sent only to Steam. For a notary proof the
extension opens a TLS session to `api.steampowered.com` through CSBOARD's notary relay
(`wss://`), and the token bytes are hidden from what is disclosed. Passwords and Steam Guard
secrets are never read.

The pages `csboard.com`, `csboard.trade` and `csfolder.com` can message the extension
(`externally_connectable`); the accepted message types are listed in
`src/background/external-router.ts`.

## Build

Node 20.11+.

```bash
npm ci
npm test
npm run build          # unpacked build in build/, load it via chrome://extensions
```

The Store package pins CSBOARD's public gateway key (public x/y only; private keys never
leave the backend):

```bash
export CSBOARD_EXTENSION_BUILD_PROFILE=store
export CSBOARD_GATEWAY_HOSTS=https://csboard.com,https://csboard.trade
export CSBOARD_GATEWAY_ROOT_JWK='{"kty":"EC","crv":"P-256","x":"ByY92Po9GP_WLOMCdZHZv7mP_oqRZNKQ7HwrYSSm_Gc","y":"hTBDSAspSAK4mRfxZGkGBUF4s6WPwgyjNCXy9NwRcvI","kid":"discovery-20260809-99b4e617","alg":"ES256","key_ops":["verify"],"ext":true}'
npm run build:store
npm run package:store  # artifacts/releases/csboard-extension-<version>-store.zip + .sha256
```

The zip is deterministic. Compared with the copy the Store serves, it differs only by what the
Store adds itself: `update_url` in `manifest.json` and `_metadata/verified_contents.json`.
See [RELEASING.md](RELEASING.md).
