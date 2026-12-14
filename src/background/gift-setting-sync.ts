/*
  Keeping «Принимать подарки» equal to the csboard account's switch
  (`shared/gift-setting-sync.ts` decides; this reads, writes and stores).

  The account's value arrives on the answer to every heartbeat
  (`reportExtensionStatus`), so a flip on the phone reaches this browser by the
  next tracker pass without a request of its own. A flip in the popup goes up
  through `PUT /users/me/trade-prefs`, the endpoint the app writes too.
*/
import { getApiBase } from '../shared/config';
import { createLogger } from '../shared/logger';
import { getSettings, updateSettings } from '../shared/storage';
import { decideGiftSetting } from '../shared/gift-setting-sync';

const logger = createLogger('gift-setting');

const MOVED_UP_KEY = 'csboard_gift_setting_moved_up';
const LOCAL_FLIP_KEY = 'csboard_gift_setting_local_change_at';

async function pushToAccount(enabled: boolean): Promise<boolean> {
  try {
    const base = await getApiBase();
    const response = await fetch(`${base}/users/me/trade-prefs`, {
      method: 'PUT',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ acceptGifts: enabled }),
    });
    return response.ok;
  } catch {
    return false;
  }
}

async function markMovedUp(): Promise<void> {
  await chrome.storage.local.set({ [MOVED_UP_KEY]: true }).catch(() => undefined);
}

/** The user flipped the switch in the popup: it becomes the account's. */
export async function shareLocalGiftFlip(enabled: boolean): Promise<void> {
  await chrome.storage.local.set({ [LOCAL_FLIP_KEY]: Date.now() }).catch(() => undefined);
  if (await pushToAccount(enabled)) {
    await markMovedUp();
  } else {
    // Signed out or offline: the switch holds in this browser only, and the
    // account's value comes back once it can be read again.
    logger.warn('Could not share the gift switch with the account', { enabled });
  }
}

/** The account answered a heartbeat with its value (null: it could not be read). */
export async function followAccountGiftSetting(remote: boolean | null): Promise<void> {
  const stored = await chrome.storage.local.get([MOVED_UP_KEY, LOCAL_FLIP_KEY]).catch(() => ({}));
  const record = stored as Record<string, unknown>;
  const settings = await getSettings();
  const action = decideGiftSetting({
    local: settings.autoAcceptGifts === true,
    remote,
    movedUp: record[MOVED_UP_KEY] === true,
    localFlipAt: Number(record[LOCAL_FLIP_KEY]) || 0,
    now: Date.now(),
  });
  if (action.kind === 'push-on') {
    if (await pushToAccount(true)) await markMovedUp();
    return;
  }
  if (action.kind === 'adopt') {
    await updateSettings({ autoAcceptGifts: action.value });
    await markMovedUp();
    logger.info('Gift switch follows the account', { enabled: action.value });
    return;
  }
  if (action.settled) await markMovedUp();
}
