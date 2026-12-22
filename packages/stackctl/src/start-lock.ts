import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { stateDirOf } from './log-files';

// The lock a session start holds: one per workspace and profile, from before it looks for a
// running session until its own answers on its control API. An exclusive transaction on an empty
// SQLite file: Node has no `flock`, and SQLite's lock is the operating system's, so it goes with
// the process that held it, however that ends, and none is ever left behind.

/** A held lock. */
export interface StartLock {
  /** Lets the next start go on. Harmless when called again. */
  release(): void;
}

/** How often a start waiting for the lock tries it again. */
const POLL_MS = 50;

/**
 * How long a start waits for another's: longer than one that has to end a session that won't
 * quit, sweep its orphans and free its ports.
 */
export const START_LOCK_TIMEOUT_MS = 60_000;

/** SQLite's code for a lock someone else holds. */
const SQLITE_BUSY = 5;

/** Outside the profile's own folder, which `reset` deletes. */
const lockPath = (root: string, profile: string) =>
  path.join(stateDirOf(root), 'start-locks', profile);

/** One try at the lock: `false` while another holds it. */
function tryLock(db: DatabaseSync): boolean {
  try {
    db.exec('BEGIN EXCLUSIVE');
    return true;
  } catch (err) {
    if ((err as { errcode?: number }).errcode === SQLITE_BUSY) {
      return false;
    }
    throw err;
  }
}

/**
 * Takes the start lock of `profile` in the workspace at `root`, waiting while another start holds
 * it. Rejects when it is still held after `timeoutMs`, or once `signal` aborts.
 */
export async function lockStart(
  root: string,
  profile: string,
  opts: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<StartLock> {
  const { DatabaseSync } = await import('node:sqlite');
  const file = lockPath(root, profile);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // Never waits inside SQLite, which would block this process's event loop.
  const db = new DatabaseSync(file, { timeout: 0 });
  const timeoutMs = opts.timeoutMs ?? START_LOCK_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  try {
    while (!tryLock(db)) {
      if (opts.signal?.aborted) {
        throw new Error('interrupted while another session was starting');
      }
      if (Date.now() >= deadline) {
        throw new Error(
          `another ${profile} session of this workspace has been starting for ${String(timeoutMs / 1000)}s`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
  } catch (err) {
    db.close();
    throw err;
  }
  let held = true;
  return {
    release: () => {
      if (held) {
        held = false;
        // Closing ends the transaction, and the lock with it.
        db.close();
      }
    },
  };
}
