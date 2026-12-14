/*
  The token read first, Steam's own page when there is no token to read with.

  Why a fallback exists at all, and what the page can and cannot say:
  shared/steam-sent-offers-page.ts. This file is only the decision of WHEN.

  The page is asked only when the token read failed for want of a token
  (shared/steam-no-token.ts): the store gave none, the store access is not
  granted, or the store is signed out. A read that failed any other way (Steam
  throttling, a 502 from wherever, a refused token that the retry replaces) is
  Steam having a bad minute, and the next pass reads properly, asset ids and all.

  When the page cannot be read either, the TOKEN's error is the one that
  leaves here: it is what csboard shows the seller and counts as «cannot read»,
  and it is the cause. The page's own failure is logged and nothing more.
*/

import { failedForWantOfToken } from '../shared/steam-no-token';
import type { SentOfferPageRow } from '../shared/steam-sent-offers-page';

export { failedForWantOfToken };

export async function offersOrPageEndings<T>(
  readByToken: () => Promise<ReadonlyArray<T>>,
  readEndings: () => Promise<ReadonlyArray<SentOfferPageRow>>,
  fromEnding: (ending: SentOfferPageRow) => T,
  onPageFailure?: (error: unknown) => void,
): Promise<{ offers: ReadonlyArray<T>; via: 'token' | 'page' }> {
  try {
    return { offers: await readByToken(), via: 'token' };
  } catch (tokenError) {
    if (!failedForWantOfToken(tokenError)) throw tokenError;
    let endings: ReadonlyArray<SentOfferPageRow>;
    try {
      endings = await readEndings();
    } catch (pageError) {
      onPageFailure?.(pageError);
      throw tokenError;
    }
    return { offers: endings.map(fromEnding), via: 'page' };
  }
}
