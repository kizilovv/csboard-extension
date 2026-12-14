/*
  The messages a notary proof travels in between the service worker, the
  offscreen page and its prover worker. Types and constants only: the service
  worker imports this file, and anything with a side effect here (the offscreen
  page starts a Worker on load) would run inside the service worker too.
*/

export interface NotaryJob {
  /** The notary's WebSocket base, e.g. `wss://csboard.com/notary`. */
  verifier: string;
  /** csboard's ticket for this one order. */
  token: string;
  /** Path and query of the Steam call, access token included. */
  uri: string;
  /** The access token as it appears in `uri`: the bytes to keep from the notary. */
  secret: string;
}

export interface NotaryOutcome {
  /** csboard took the proof. */
  accepted: boolean;
  /** Its reason when it did not (or a note when it did). */
  reason: string | null;
}

export const NOTARY_OFFSCREEN_TARGET = 'csboard-notary-offscreen' as const;

/*
  `ping` is how the service worker learns the page has loaded: it asks until
  somebody answers. The page announcing itself instead would land in the service
  worker's message router, which answers every type it does not know with an
  error and a warning.
*/
export type NotaryOffscreenRequest =
  | { target: typeof NOTARY_OFFSCREEN_TARGET; ping: true }
  | { target: typeof NOTARY_OFFSCREEN_TARGET; job: NotaryJob };
export type NotaryOffscreenResponse = { outcome: NotaryOutcome } | { error: string } | { pong: true };
