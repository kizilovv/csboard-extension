/*
  One read of `/p2p/my/sales` per scope per pass, shared by the steps of that
  pass.

  Four modules read the seller's sales, each with its own fetch: the tracker
  (`watch`, then `delivery`), the scam guard (both scopes again), the sales
  badge (`delivery`). Inside one pass that was five requests for two answers,
  measured on 17.11.2026 as 302 thousand of the 780 thousand requests the
  extension made in 7.7 hours.

  The sharing is scoped to the pass and to nothing else. While a full pass is
  running, the first answer for a scope is handed to every later step as a
  fresh clone, so each reads `ok`, the status and the body exactly as it did
  from its own fetch; the steps run seconds apart and the pass is a sweep every
  three minutes, so a list a few seconds old changes nothing. Outside a pass
  there is no sharing at all: the sales badge on its own alarm, or anything
  else that asks, goes to csboard as it always did. That is deliberate. The
  scam guard exists for the moments right after a sale is made, and a list
  held "for a while" is exactly what it must never read.
*/

const held = new Map<string, Promise<Response>>();
/** Passes in flight. A page can ask for a pass while the alarm's is running. */
let passes = 0;

export type MySalesScope = 'watch' | 'delivery';

export function fetchMySales(base: string, scope: MySalesScope): Promise<Response> {
  const url = `${base}/p2p/my/sales?scope=${scope}`;
  const read = (): Promise<Response> => fetch(url, {
    credentials: 'include',
    cache: 'no-store',
    headers: { Accept: 'application/json' },
  });
  if (passes === 0) return read();

  const hit = held.get(url);
  if (hit) return hit.then((response) => response.clone());
  const response = read();
  held.set(url, response);
  // A request that failed is not kept: the next step asks again.
  response.catch(() => {
    if (held.get(url) === response) held.delete(url);
  });
  return response.then((answer) => answer.clone());
}

/** A full pass starts: it reads each scope afresh, once, for all of its steps. */
export function beginMySalesPass(): void {
  passes += 1;
  held.clear();
}

/** The pass is over, however it ended: nothing is shared until the next one. */
export function endMySalesPass(): void {
  passes = Math.max(0, passes - 1);
  held.clear();
}
