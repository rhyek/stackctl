import type { SessionStatus } from './control-client';
import { type FoundSession, findSession, unresponsiveMessage } from './find-session';
import { isProcessAlive } from './process-info';
import { HANDOFF_FORCE_KILL_MS } from './shutdown-timing';
import { type StartLock, lockStart } from './start-lock';

// Whether a session may start, settled under the profile's start lock: what a start decided
// before it (it may have asked a person, or shown the picker) can be out of date by then.

/** Where a session would start. */
export interface SessionPlace {
  root: string;
  profile: string;
  configPath?: string;
  /** The config's `apiPort`, when it pins one. */
  apiPort?: number;
}

/** A session of the profile runs already, and this start may not quit it. */
export class SessionRunningError extends Error {
  constructor(
    message: string,
    /** The one running; `null` when it doesn't answer as itself. */
    readonly running: Extract<FoundSession, { kind: 'running' }> | null,
  ) {
    super(message);
  }
}

const POLL_MS = 100;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The profile's session, once one that is shutting down has gone. */
async function findLasting(place: SessionPlace, signal?: AbortSignal): Promise<FoundSession> {
  const deadline = Date.now() + HANDOFF_FORCE_KILL_MS;
  for (;;) {
    const found = await findSession({
      workspaceDir: place.root,
      profile: place.profile,
      configPath: place.configPath,
      apiPort: place.apiPort,
    });
    if (found.kind !== 'running' || !found.status.closing) {
      return found;
    }
    while (isProcessAlive(found.status.pid)) {
      if (signal?.aborted || Date.now() >= deadline) {
        return found;
      }
      await sleep(POLL_MS);
    }
  }
}

/**
 * The profile's session once nothing about it is changing: a start under way has got as far as
 * answering on its control API, and one shutting down has gone.
 */
export async function settledSession(place: SessionPlace): Promise<FoundSession> {
  const lock = await lockStart(place.root, place.profile);
  lock.release();
  return findLasting(place);
}

/** What a start may do about a running session. */
export interface ClaimRights {
  killOthers: boolean;
  /** The id of the running session this start was allowed to quit, if any. */
  replaces?: string | null;
}

/**
 * Takes the profile's start lock for a session about to start there; throws a
 * {@link SessionRunningError} when one it may not quit is running.
 */
export async function claimStart(
  place: SessionPlace,
  rights: ClaimRights,
  signal?: AbortSignal,
): Promise<StartLock> {
  const lock = await lockStart(place.root, place.profile, { signal });
  try {
    const found = rights.killOthers ? null : await findLasting(place, signal);
    if (found?.kind === 'unresponsive') {
      throw new SessionRunningError(unresponsiveMessage(found, place.profile), null);
    }
    if (found?.kind === 'running' && !mayReplace(found.status, rights)) {
      throw new SessionRunningError(alreadyRunning(found.status), found);
    }
    return lock;
  } catch (err) {
    lock.release();
    throw err;
  }
}

const mayReplace = (running: SessionStatus, { replaces }: ClaimRights) =>
  replaces !== undefined && replaces === running.sessionId;

/** `a test session of this workspace is already running (pid 4242)`. */
export const alreadyRunning = (running: SessionStatus) =>
  `a ${running.profile} session of this workspace is already running (pid ${String(running.pid)})`;
