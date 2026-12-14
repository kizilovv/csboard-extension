/*
  «Принимать подарки» is the csboard account's switch, shared with the app and
  the server's auto-receive (owner, 2026-10-12: «чтобы настройка была общая в
  расшире и тлф»). This browser keeps a copy, because the tracker pass reads it
  without asking anyone; this decides what to do when the account answers.

  - The account wins: a switch flipped on the phone comes here.
  - Except for a flip made here a moment ago — its write may not have landed
    before the answer that disagrees with it left the server.
  - And once, an «on» set here before the switch was shared goes up instead of
    being overwritten: it was the user's consent, given in this browser.
*/

/** How long a local flip outranks the account's answer. */
export const LOCAL_FLIP_GRACE_MS = 2 * 60 * 1000;

export type GiftSettingAction =
  | { readonly kind: 'none'; readonly settled: boolean }
  | { readonly kind: 'adopt'; readonly value: boolean }
  | { readonly kind: 'push-on' };

export function decideGiftSetting(input: {
  readonly local: boolean;
  /** The account's value; null when it could not be read (signed out, offline, old server). */
  readonly remote: boolean | null;
  /** Whether this browser's pre-sharing value has already been reconciled. */
  readonly movedUp: boolean;
  readonly localFlipAt: number;
  readonly now: number;
}): GiftSettingAction {
  if (input.remote === null) return { kind: 'none', settled: false };
  if (input.now - input.localFlipAt < LOCAL_FLIP_GRACE_MS) return { kind: 'none', settled: false };
  if (!input.movedUp && input.local && !input.remote) return { kind: 'push-on' };
  if (input.local !== input.remote) return { kind: 'adopt', value: input.remote };
  return { kind: 'none', settled: true };
}
