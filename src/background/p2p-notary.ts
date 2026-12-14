/*
  Asks csboard which of this seller's delivered sales still lack a notary proof,
  and proves them.

  ── WHAT IT ADDS TO THE TRACKER ───────────────────────────────────────────

  p2p-trade-tracker.ts tells csboard what Steam says. That is a claim by the
  party who gets paid, and csboard does not release a payout on it alone: a
  modified client could say "accepted" about a trade that never happened. A
  notary proof is the same Steam answer with the seller taken out of the chain
  of trust — see offscreen/notary-worker.ts for how. An honest seller loses
  nothing by it and is paid without waiting for a person to look.

  ── WHO DECIDES WHAT ──────────────────────────────────────────────────────

  csboard decides which orders to prove and hands out one ticket per order;
  this file only carries them out. With no notary configured, or for an account
  outside the rollout, the list comes back empty and nothing here runs — which
  is also what an older backend's 404 amounts to.

  The notary's address comes from csboard too, but is not taken on trust: the
  proof is a TLS session with Steam that the notary relays, so it must be a
  csboard host, over TLS, or the pass refuses it.
*/

import { getApiBase } from '../shared/config';
import { createLogger } from '../shared/logger';
import {
  NOTARY_OFFSCREEN_TARGET,
  type NotaryJob,
  type NotaryOffscreenRequest,
  type NotaryOffscreenResponse,
  type NotaryOutcome,
} from '../shared/notary-protocol';

const logger = createLogger('p2p-notary');

const OFFSCREEN_PATH = 'offscreen/notary.html';
/** A proof is seconds; this is the ceiling for a slow machine on a slow link. */
const PROVE_TIMEOUT_MS = 150_000;
const OFFSCREEN_READY_TIMEOUT_MS = 20_000;

interface TodoItem {
  orderId: string;
  tradeOfferId: string;
  tradeId: string | null;
  token: string;
}

/** What the pass needs from Steam, kept behind the provider that owns the token. */
export interface NotarySteamAccess {
  /** The `tradeid` an accepted offer became, or `null` when Steam does not say. */
  readTradeOfferTradeId(offerId: string): Promise<string | null>;
  /**
   * Runs `prove` with a GetTradeStatus request for this trade. The request
   * carries the access token; it goes to the prover and nowhere else.
   */
  notarizeTradeStatus(
    tradeId: string,
    prove: (request: { uri: string; secret: string }) => Promise<NotaryOutcome>,
  ): Promise<NotaryOutcome>;
}

const CSBOARD_HOSTS = ['csboard.com', 'csboard.trade'];

/**
 * The notary's WebSocket base from what csboard sent: a path on the site this
 * browser already talks to (`/notary`), or a full `wss://` URL on a csboard
 * host. Anything else is `null`.
 */
export function resolveVerifierUrl(value: unknown, siteOrigin: string): string | null {
  if (typeof value !== 'string' || !value) return null;
  let url: URL;
  try {
    url = value.startsWith('/')
      ? new URL(value, siteOrigin.replace(/^http/, 'ws'))
      : new URL(value);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase();
  const ours = CSBOARD_HOSTS.some((name) => host === name || host.endsWith(`.${name}`));
  if (url.protocol !== 'wss:' || !ours || url.username || url.password || url.search || url.hash) return null;
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

/*
  csboard has no notary yet: the route answers 404, and asking on every pass
  was a request a minute per open browser for nothing (58 thousand in 7.7
  hours on 17.11.2026). A 404 is remembered for six hours, so the day the
  route goes live every browser finds it within that time and no release is
  needed. Anything else (a 401, a 5xx, no network) is not remembered.
*/
export const NOTARY_ABSENT_KEY = 'csboard:notary:absentUntil';
export const NOTARY_ABSENT_MS = 6 * 60 * 60_000;

async function notaryKnownAbsent(now: number): Promise<boolean> {
  try {
    const stored = await chrome.storage.local.get(NOTARY_ABSENT_KEY);
    const until = stored?.[NOTARY_ABSENT_KEY];
    // A value further out than the hold itself is a clock that moved: ask.
    return typeof until === 'number' && until > now && until <= now + NOTARY_ABSENT_MS;
  } catch {
    return false;
  }
}

async function readTodo(): Promise<{ verifier: string; items: TodoItem[] } | null> {
  const now = Date.now();
  if (await notaryKnownAbsent(now)) return null;
  const base = await getApiBase();
  let body: unknown;
  try {
    const response = await fetch(`${base}/p2p/ext/notary/todo`, {
      credentials: 'include',
      cache: 'no-store',
      headers: { Accept: 'application/json' },
    });
    if (response.status === 404) {
      await chrome.storage.local.set({ [NOTARY_ABSENT_KEY]: now + NOTARY_ABSENT_MS }).catch(() => {});
      return null;
    }
    if (!response.ok) return null;
    body = await response.json();
  } catch {
    return null;
  }
  const record = (body ?? {}) as { verifier?: unknown; items?: unknown };
  const verifier = resolveVerifierUrl(record.verifier, new URL(base).origin);
  if (!verifier || !Array.isArray(record.items)) return null;
  const items: TodoItem[] = [];
  for (const row of record.items as Array<Record<string, unknown>>) {
    const { orderId, tradeOfferId, tradeId, token } = row;
    if (typeof orderId !== 'string' || typeof token !== 'string' || !token) continue;
    if (typeof tradeOfferId !== 'string' || !/^[0-9]{1,32}$/.test(tradeOfferId)) continue;
    items.push({
      orderId,
      tradeOfferId,
      tradeId: typeof tradeId === 'string' && /^[0-9]{1,32}$/.test(tradeId) ? tradeId : null,
      token,
    });
  }
  return items.length > 0 ? { verifier, items } : null;
}

async function openOffscreen(): Promise<void> {
  if (!(await chrome.offscreen.hasDocument())) {
    await chrome.offscreen.createDocument({
      url: OFFSCREEN_PATH,
      reasons: [chrome.offscreen.Reason.WORKERS],
      justification: 'Runs the WebAssembly prover that needs worker threads.',
    });
  }
  // The document exists before its script has run; ask until it answers.
  const ping: NotaryOffscreenRequest = { target: NOTARY_OFFSCREEN_TARGET, ping: true };
  const deadline = Date.now() + OFFSCREEN_READY_TIMEOUT_MS;
  for (;;) {
    const answer = await (chrome.runtime.sendMessage(ping) as Promise<NotaryOffscreenResponse | undefined>)
      .catch((): undefined => undefined);
    if (answer && 'pong' in answer) return;
    if (Date.now() > deadline) throw new Error('prover page did not start');
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function closeOffscreen(): Promise<void> {
  try {
    if (await chrome.offscreen.hasDocument()) await chrome.offscreen.closeDocument();
  } catch { /* already closed */ }
}

async function proveInOffscreen(job: NotaryJob): Promise<NotaryOutcome> {
  const request: NotaryOffscreenRequest = { target: NOTARY_OFFSCREEN_TARGET, job };
  const response = await Promise.race([
    chrome.runtime.sendMessage(request) as Promise<NotaryOffscreenResponse | undefined>,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('proof timed out')), PROVE_TIMEOUT_MS)),
  ]);
  if (!response || 'pong' in response) throw new Error('prover page did not answer');
  if ('error' in response) throw new Error(response.error);
  return response.outcome;
}

/**
 * One pass. Never throws: a proof that fails is asked for again by csboard,
 * and the rest of the tracking pass must not pay for it.
 *
 * `prove` and the offscreen lifecycle are injectable for the tests.
 */
export async function runNotaryProofs(
  steam: NotarySteamAccess,
  deps: {
    prove?: (job: NotaryJob) => Promise<NotaryOutcome>;
    open?: () => Promise<void>;
    close?: () => Promise<void>;
  } = {},
): Promise<void> {
  const todo = await readTodo();
  if (!todo) return;
  const prove = deps.prove ?? proveInOffscreen;
  try {
    await (deps.open ?? openOffscreen)();
    for (const item of todo.items) {
      try {
        /*
          Steam first, csboard's copy second. The plain read costs one request
          and does what the proof cannot: it replaces a token that has died, so
          the proof — seconds of work on both ends — is not spent on a 403.
        */
        const tradeId = (await steam.readTradeOfferTradeId(item.tradeOfferId)) ?? item.tradeId;
        if (!tradeId) {
          // Not accepted yet, or Steam no longer lists the offer: nothing to prove.
          logger.info('No trade to prove yet', { orderId: item.orderId });
          continue;
        }
        const outcome = await steam.notarizeTradeStatus(tradeId, ({ uri, secret }) =>
          prove({ verifier: todo.verifier, token: item.token, uri, secret }));
        logger.info('Notary proof filed', { orderId: item.orderId, accepted: outcome.accepted, reason: outcome.reason });
      } catch (error) {
        logger.warn('Notary proof failed', { orderId: item.orderId, error: String(error) });
      }
    }
  } catch (error) {
    logger.warn('Notary pass could not start', { error: String(error) });
  } finally {
    // The prover is 12 MB of WebAssembly and its threads; it does not idle.
    await (deps.close ?? closeOffscreen)();
  }
}
