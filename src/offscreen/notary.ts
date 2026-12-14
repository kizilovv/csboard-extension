/*
  The offscreen document behind background/p2p-notary.ts.

  It exists for one reason: a service worker cannot start a Worker, and the
  prover needs one (see notary-worker.ts). This page only relays — one job in
  from the service worker, one outcome back — and holds nothing between jobs.
*/

import {
  NOTARY_OFFSCREEN_TARGET,
  type NotaryOffscreenRequest,
  type NotaryOffscreenResponse,
  type NotaryOutcome,
} from '../shared/notary-protocol';

const worker = new Worker(chrome.runtime.getURL('offscreen/notary-worker.js'), { type: 'module' });
const pending = new Map<number, (response: NotaryOffscreenResponse) => void>();
let nextId = 1;

worker.onmessage = (event: MessageEvent<{ id: number } & Partial<{ outcome: NotaryOutcome; error: string }>>) => {
  const { id, outcome, error } = event.data;
  const respond = pending.get(id);
  if (!respond) return;
  pending.delete(id);
  respond(outcome ? { outcome } : { error: error ?? 'prover failed' });
};
worker.onerror = (event) => {
  // The worker itself failed to load or crashed: nothing queued will answer.
  for (const respond of pending.values()) respond({ error: `prover crashed: ${event.message || 'unknown'}` });
  pending.clear();
};

chrome.runtime.onMessage.addListener((message: unknown, sender, sendResponse: (response: NotaryOffscreenResponse) => void) => {
  const request = message as Partial<Extract<NotaryOffscreenRequest, { job: unknown }>> & { ping?: unknown } | null;
  if (request?.target !== NOTARY_OFFSCREEN_TARGET) return undefined;
  // Jobs carry a Steam credential. Only the service worker sends one: a content
  // script is this extension too, but it lives in a page we do not control.
  if (sender.id !== chrome.runtime.id || sender.tab) return undefined;
  if (request.ping) {
    sendResponse({ pong: true });
    return undefined;
  }
  if (!request.job) return undefined;
  const id = nextId++;
  pending.set(id, sendResponse);
  worker.postMessage({ id, job: request.job });
  return true; // answered when the worker does
});
