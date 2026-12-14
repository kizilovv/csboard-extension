/*
  Proves to csboard's notary that an answer came from api.steampowered.com.

  ── WHY A PROOF, WHEN THE TRACKER ALREADY REPORTS ─────────────────────────

  Everything p2p-trade-tracker.ts reports is this browser's word, and csboard
  cannot tell a browser that read "accepted" from Steam from one that was
  modified to say it. So a sale is not paid out on that word alone. Here the
  same question goes to Steam over a TLS session the notary takes part in
  (TLSNotary, proxy mode): the notary forwards the encrypted bytes, never holds
  the session keys, and at the end is shown — with a proof it can check — the
  plaintext we choose to disclose. What it then tells csboard is Steam's answer,
  not ours.

  ── WHAT IS DISCLOSED ─────────────────────────────────────────────────────

  The whole response, and the request with the Steam access token cut out. The
  token is this account's login to Steam's API; the notary proves the request
  around it without ever seeing it. Nothing else of the user's leaves: the
  response is a trade csboard already knows about.

  ── WHY A WORKER OF ITS OWN ───────────────────────────────────────────────

  The prover is a 12 MB WebAssembly module that spawns threads, which a service
  worker may not do. It lives in a worker of the offscreen document, loaded only
  while there is something to prove and torn down after (see p2p-notary.ts).
  The package is shipped as it is published, under vendor/, and imported at run
  time: its glue finds the .wasm and its thread script relative to itself, and
  bundling would break both paths.
*/

import type * as Tlsn from 'tlsn-wasm';

import type { NotaryJob, NotaryOutcome } from '../shared/notary-protocol';

const STEAM_API_HOST = 'api.steampowered.com';
/** A request is a URL and three headers; a GetTradeStatus answer without descriptions is ~1 KB. */
const MAX_SENT_BYTES = 4096;
const MAX_RECV_BYTES = 16384;
const SESSION_TIMEOUT_MS = 15_000;
const VERDICT_TIMEOUT_MS = 90_000;

let tlsn: Promise<typeof Tlsn> | null = null;

function loadTlsn(): Promise<typeof Tlsn> {
  if (!tlsn) {
    tlsn = (async () => {
      const url = new URL('../vendor/tlsn-wasm/tlsn_wasm.js', import.meta.url).href;
      const module = (await import(url)) as typeof Tlsn;
      await module.default();
      await module.initialize(
        { level: 'Warn', crate_filters: [], span_events: undefined },
        // Proxy mode is light; a few threads are plenty and a laptop keeps the rest.
        Math.max(1, Math.min(navigator.hardwareConcurrency || 2, 4)),
      );
      return module;
    })();
    tlsn.catch(() => { tlsn = null; });
  }
  return tlsn;
}

/** The byte-stream shape the prover reads and writes (tlsn-wasm `IoChannel`). */
interface IoChannel {
  read(): Promise<Uint8Array | null>;
  write(data: Uint8Array): Promise<void>;
  close(): Promise<void>;
}

function openChannel(url: string): Promise<IoChannel> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.binaryType = 'arraybuffer';
    const queue: Uint8Array[] = [];
    let waiting: ((value: Uint8Array | null) => void) | null = null;
    let closed = false;

    ws.onopen = () => resolve({
      read: () => {
        const next = queue.shift();
        if (next) return Promise.resolve(next);
        if (closed) return Promise.resolve(null);
        return new Promise((res) => { waiting = res; });
      },
      write: async (data) => {
        if (closed) throw new Error('notary connection closed');
        // A copy: `data` may be a view of the module's shared memory.
        ws.send(data.slice());
      },
      close: async () => { closed = true; ws.close(); },
    });
    ws.onmessage = (event) => {
      const data = new Uint8Array(event.data as ArrayBuffer);
      if (waiting) { const give = waiting; waiting = null; give(data); } else queue.push(data);
    };
    ws.onclose = () => {
      closed = true;
      if (waiting) { const give = waiting; waiting = null; give(null); }
    };
    ws.onerror = () => { if (!closed) { closed = true; reject(new Error('notary unreachable')); } };
  });
}

type SessionMessage =
  | { type: 'session_registered'; sessionId: string }
  | { type: 'session_completed'; accepted: boolean; reason?: string }
  | { type: 'error'; message: string };

/** The control socket: registers the ticket, later carries csboard's verdict. */
function openSession(verifier: string, token: string) {
  const ws = new WebSocket(`${verifier}/session`);
  const inbox: SessionMessage[] = [];
  let wake: (() => void) | null = null;
  let failure: string | null = null;
  const signal = () => { const w = wake; wake = null; w?.(); };

  ws.onopen = () => ws.send(JSON.stringify({ type: 'register', token }));
  ws.onmessage = (event) => {
    try { inbox.push(JSON.parse(String(event.data)) as SessionMessage); } catch { /* not ours */ }
    signal();
  };
  ws.onerror = () => { failure = failure ?? 'notary unreachable'; signal(); };
  ws.onclose = () => { failure = failure ?? 'notary closed the session'; signal(); };

  async function next<T extends SessionMessage['type']>(
    type: T, timeoutMs: number,
  ): Promise<Extract<SessionMessage, { type: T }>> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const at = inbox.findIndex((m) => m.type === type || m.type === 'error');
      if (at >= 0) {
        const message = inbox.splice(at, 1)[0]!;
        if (message.type === 'error') throw new Error(`notary: ${message.message}`);
        return message as Extract<SessionMessage, { type: T }>;
      }
      if (failure) throw new Error(failure);
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`notary: no ${type} in time`);
      await new Promise<void>((res) => {
        wake = res;
        setTimeout(res, Math.min(left, 1000));
      });
    }
  }
  return { next, close: () => ws.close() };
}

/** Every place `secret` occurs in `bytes`, as [start, end). */
function occurrences(bytes: Uint8Array, secret: Uint8Array): Array<[number, number]> {
  const found: Array<[number, number]> = [];
  if (secret.length === 0) return found;
  outer: for (let i = 0; i + secret.length <= bytes.length; i += 1) {
    for (let j = 0; j < secret.length; j += 1) if (bytes[i + j] !== secret[j]) continue outer;
    found.push([i, i + secret.length]);
    i += secret.length - 1;
  }
  return found;
}

async function prove(job: NotaryJob): Promise<NotaryOutcome> {
  const { Prover } = await loadTlsn();
  const session = openSession(job.verifier, job.token);
  let prover: Tlsn.Prover | null = null;
  try {
    const { sessionId } = await session.next('session_registered', SESSION_TIMEOUT_MS);
    prover = new Prover({
      server_name: STEAM_API_HOST,
      mode: 'Proxy',
      max_sent_data: MAX_SENT_BYTES,
      max_sent_records: undefined,
      max_recv_data_online: undefined,
      max_recv_data: MAX_RECV_BYTES,
      max_recv_records_online: undefined,
      defer_decryption_from_start: undefined,
      network: 'Latency',
      client_auth: undefined,
      root_certs: undefined,
    });
    await prover.setup(await openChannel(`${job.verifier}/verifier?sessionId=${encodeURIComponent(sessionId)}`));

    const bytes = (text: string) => Array.from(new TextEncoder().encode(text));
    await prover.send_request(undefined, {
      uri: job.uri,
      method: 'GET',
      headers: new Map([
        ['Host', bytes(STEAM_API_HOST)],
        // The server ends the stream after one answer, which is what ends the proof.
        ['Connection', bytes('close')],
        // Plain bytes: csboard reads the JSON straight out of the proved transcript.
        ['Accept-Encoding', bytes('identity')],
      ]),
      body: undefined,
    });

    const transcript = prover.transcript();
    const sent = new Uint8Array(transcript.sent);
    const hidden = occurrences(sent, new TextEncoder().encode(job.secret));
    // Never disclose a request the token could not be found in.
    if (hidden.length === 0) throw new Error('access token not found in the request');
    const disclosed: Array<{ start: number; end: number }> = [];
    let at = 0;
    for (const [start, end] of hidden) {
      if (start > at) disclosed.push({ start: at, end: start });
      at = end;
    }
    if (at < sent.length) disclosed.push({ start: at, end: sent.length });

    await prover.reveal({
      sent: disclosed,
      recv: [{ start: 0, end: transcript.recv.length }],
      server_identity: true,
    }, null);

    const verdict = await session.next('session_completed', VERDICT_TIMEOUT_MS);
    return { accepted: verdict.accepted === true, reason: verdict.reason ?? null };
  } finally {
    try { prover?.free(); } catch { /* already gone */ }
    session.close();
  }
}

self.onmessage = (event: MessageEvent<{ id: number; job: NotaryJob }>) => {
  const { id, job } = event.data;
  prove(job).then(
    (outcome) => self.postMessage({ id, outcome }),
    (error: unknown) => self.postMessage({ id, error: error instanceof Error ? error.message : String(error) }),
  );
};
