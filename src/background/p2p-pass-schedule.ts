/*
  When the extension checks in with csboard, and when it looks at Steam.

  Until 1.1.42 these were one thing: the heartbeat was the last line of the
  tracking pass, the pass re-armed its own alarm, and three faults followed.

  1. A pass that could not reach Steam sent nothing. csboard could not tell a
     seller whose extension was blind from one without it, and told both to
     install it (support, 2026-11-17: ten hours of that, browser open).
  2. The pass re-created its alarm with a one-minute first delay every time it
     ran, so the "three minutes in motion, an hour idle" pace in the comments
     was a pass a minute, always: twelve requests to csboard and a Steam page
     load per open browser per minute (measured that day: 38% of every request
     reaching the backend). After a pass that failed early the alarm was left
     where it stood, which could be the hour.
  3. The catch-up meant to run when the worker wakes sat inside the
     `onInstalled` listener and had never run on a wake.

  CSFloat's extension (MIT, github.com/csfloat/extension, v5.19.1) has none of
  the three, and this is its arrangement, not its code: one alarm that is
  created when missing and otherwise left alone (`lib/alarms/setup.ts`); every
  run stamps its start and a wake-up runs one when the stamp is old
  (`background.ts`); the status ping goes out whatever the Steam read did
  (`lib/alarms/csfloat_trade_pings.ts`).

  What differs from CSFloat is that the check-in and the pass are two paces.
  csboard's delivery gate asks "was this seller's client here in the last ten
  minutes", was tuned on a heartbeat a minute, and is not this extension's to
  loosen. So the alarm ticks once a minute (the pace comes back on every
  status answer, `checkInSec`), most ticks are one small POST, and the full
  pass — every read of csboard and of Steam — runs every third minute
  (`fullPassSec`), or at the next tick when something asked for it.

  Free of `chrome` except for the two storage helpers at the bottom, so the
  rules can be tested as they are.
*/

export const P2P_SCHEDULE_KEY = 'csboard:p2p:schedule';

export const DEFAULT_CHECK_IN_SEC = 60;
export const DEFAULT_FULL_PASS_SEC = 180;

/** What the last look at Steam concluded. `null` before the first one. */
export type SteamVerdict = 'ok' | 'missing' | 'unreachable';

export interface P2PSchedule {
  /** Start of the last tick of any kind: what the wake-up catch-up reads. */
  readonly lastTickAt: number | null;
  /** Start of the last full pass. */
  readonly lastFullAt: number | null;
  /** Something (a send, a cancel, a page) asked for a full pass at the next tick. */
  readonly soon: boolean;
  readonly checkInSec: number;
  readonly fullPassSec: number;
  readonly steam: SteamVerdict | null;
  /** When this browser last saw Steam signed in. Sent as `steamOkAt`. */
  readonly steamOkAt: number | null;
  /** csboard answered 401 to the last status report: nobody to check in for. */
  readonly signedOut: boolean;
  /** What the last full pass reported, repeated by the check-ins between passes. */
  readonly lastReport: {
    readonly tokenOk: boolean | null;
    readonly outcome: unknown;
    /** The Steam account the pass read as. */
    readonly steamId: string | null;
  } | null;
}

export const EMPTY_SCHEDULE: P2PSchedule = {
  lastTickAt: null,
  lastFullAt: null,
  soon: false,
  checkInSec: DEFAULT_CHECK_IN_SEC,
  fullPassSec: DEFAULT_FULL_PASS_SEC,
  steam: null,
  steamOkAt: null,
  signedOut: false,
  lastReport: null,
};

const time = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;

export function normalizeSchedule(value: unknown): P2PSchedule {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return EMPTY_SCHEDULE;
  const record = value as Record<string, unknown>;
  const steam = record['steam'];
  const report = record['lastReport'];
  const pace = clampPace(record);
  return {
    lastTickAt: time(record['lastTickAt']),
    lastFullAt: time(record['lastFullAt']),
    soon: record['soon'] === true,
    ...pace,
    steam: steam === 'ok' || steam === 'missing' || steam === 'unreachable' ? steam : null,
    steamOkAt: time(record['steamOkAt']),
    signedOut: record['signedOut'] === true,
    lastReport: typeof report === 'object' && report !== null
      ? {
        tokenOk: typeof (report as Record<string, unknown>)['tokenOk'] === 'boolean'
          ? (report as Record<string, unknown>)['tokenOk'] as boolean
          : null,
        outcome: (report as Record<string, unknown>)['outcome'] ?? null,
        steamId: typeof (report as Record<string, unknown>)['steamId'] === 'string'
          ? (report as Record<string, unknown>)['steamId'] as string
          : null,
      }
      : null,
  };
}

/*
  The pace csboard asks for, held to bounds this build can vouch for.

  The check-in may not go below a minute (Chrome's own floor for a packed
  extension's repeating alarm is 30 s, and nothing here needs it) nor above
  five: past that a server typo would put every seller outside the ten-minute
  delivery window. The full pass may not be more often than the check-in.
*/
export function clampPace(body: unknown): { checkInSec: number; fullPassSec: number } {
  const record = typeof body === 'object' && body !== null ? body as Record<string, unknown> : {};
  const number = (value: unknown, fallback: number, min: number, max: number): number =>
    typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(min, Math.round(value))) : fallback;
  const checkInSec = number(record['checkInSec'], DEFAULT_CHECK_IN_SEC, 60, 300);
  const fullPassSec = number(record['fullPassSec'], DEFAULT_FULL_PASS_SEC, checkInSec, 900);
  return { checkInSec, fullPassSec };
}

export function alarmPeriodMinutes(checkInSec: number): number {
  return Math.max(1, Math.round(checkInSec / 60));
}

/**
 * Create the alarm only when it is missing or wrong, never because a pass ran.
 * "Wrong" is a different period (the server changed the pace) or a next run
 * further out than two periods plus ten minutes, which a bad system clock or
 * an older build's hourly alarm leaves behind.
 */
export function alarmNeedsReset(
  alarm: { periodInMinutes?: number; scheduledTime?: number } | null | undefined,
  periodMinutes: number,
  now: number,
): boolean {
  if (!alarm) return true;
  if (alarm.periodInMinutes !== periodMinutes) return true;
  const latest = now + (2 * periodMinutes + 10) * 60_000;
  return typeof alarm.scheduledTime === 'number' && alarm.scheduledTime > latest;
}

/** Alarms fire a little early or late; a pass due within this is due. */
const DUE_SLACK_MS = 5_000;

export type TickKind = 'full' | 'check-in';

export function tickKind(schedule: P2PSchedule, now: number): TickKind {
  if (schedule.soon || schedule.lastFullAt === null) return 'full';
  // A clock set back must not postpone the pass forever.
  if (schedule.lastFullAt > now) return 'full';
  return now - schedule.lastFullAt >= schedule.fullPassSec * 1000 - DUE_SLACK_MS ? 'full' : 'check-in';
}

/**
 * On a worker wake-up: has a tick been missed? A laptop lid opened for a
 * minute gets no alarm at all, and the offer just sent would go unreported.
 * Two periods, so a worker woken by anything else while the alarm is healthy
 * adds nothing.
 */
export function shouldCatchUp(schedule: P2PSchedule, now: number): boolean {
  if (schedule.lastTickAt === null || schedule.lastTickAt > now) return true;
  return now - schedule.lastTickAt >= 2 * schedule.checkInSec * 1000;
}

/** What a check-in between passes says about Steam: the last verdict, dated. */
export function checkInSteam(schedule: P2PSchedule): { steamSession: SteamVerdict; steamOkAt: number | null } | null {
  if (schedule.steam === null) return null;
  return { steamSession: schedule.steam, steamOkAt: schedule.steamOkAt };
}

export async function readSchedule(): Promise<P2PSchedule> {
  try {
    const stored = await chrome.storage.local.get(P2P_SCHEDULE_KEY);
    return normalizeSchedule(stored?.[P2P_SCHEDULE_KEY]);
  } catch {
    return EMPTY_SCHEDULE;
  }
}

/** Read-modify-write. Two writers racing lose at most a `soon`, which the next asker sets again. */
export async function patchSchedule(patch: Partial<P2PSchedule>): Promise<P2PSchedule> {
  const next = { ...(await readSchedule()), ...patch };
  try {
    await chrome.storage.local.set({ [P2P_SCHEDULE_KEY]: next });
  } catch {
    // No storage: the tick still runs, and every tick then looks like the first.
  }
  return next;
}
