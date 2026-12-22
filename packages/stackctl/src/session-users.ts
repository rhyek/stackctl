import { type EventBy, describeBy } from './event-log';

// Who uses a session: one entry per process attached to it, each for as long as it holds its
// `POST /attach` connection open (control-server.ts).

/** A process that uses a session, as `GET /query/status` lists it. */
export interface SessionUser {
  /** Its number among the session's users so far. */
  id: number;
  /** Its pid, when it said. */
  pid: number | null;
  /** The command it runs. */
  by: EventBy;
  /** When it attached, in ISO 8601. */
  since: string;
}

/**
 * A user in a few words: the command it runs, and where. A script of an installed package's (a
 * test runner's) is named from the package on, not by its whole path in `node_modules`.
 */
export function describeUser({ by }: Pick<SessionUser, 'by'>): string {
  if (by.kind !== 'cli' && by.kind !== 'sdk') {
    return describeBy(by);
  }
  const [script = '', ...args] = by.argv;
  const argv = by.kind === 'sdk' ? [script.replace(/^.*node_modules\//, ''), ...args] : by.argv;
  return `${describeBy({ ...by, argv })}${by.cwd === '.' ? '' : ` in ${by.cwd}`}`;
}

/** This process's session's users, once it has made its session. */
let ownUsers: SessionUsers | null = null;

/** Keeps `users` as this process's session's, for {@link starterDisconnected}. */
export function trackUsers(users: SessionUsers): SessionUsers {
  ownUsers = users;
  return users;
}

/**
 * The channel to the process that started this one has closed, `detached` or not: whether this
 * process must end itself, with a SIGTERM. Not when its session goes on for its users, nor when it
 * is shutting down already: the starter was a user too, whose leaving may have been seen first, and
 * a second request to end kills every service at once.
 */
export function endsWithStarter(detached: boolean): boolean {
  if (!ownUsers) {
    return true;
  }
  if (ownUsers.closed) {
    return false;
  }
  if (detached) {
    ownUsers.starterGone();
    return false;
  }
  // From here on the starter leaving, seen after this, ends nothing a second time.
  ownUsers.close();
  return true;
}

export class SessionUsers {
  private readonly users = new Set<SessionUser>();
  private lastId = 0;
  private open = true;
  /**
   * Whether the session's starter has been a user, or is gone. Until then the last one to leave
   * isn't the last: the starter is on its way.
   */
  private starterSeen = false;

  constructor(
    private readonly on: {
      /** Whether the session runs for its users, and ends once the last has left. Default `false`. */
      endsSession?: boolean;
      attached?: (user: SessionUser) => void;
      left?: (user: SessionUser) => void;
      /** The last user has left, with `endsSession`. */
      unused?: () => void;
    } = {},
  ) {}

  /** Whether the session is shutting down, and takes no more users. */
  get closed(): boolean {
    return !this.open;
  }

  /** Whether the session ends once the last user has left. */
  get endsSession(): boolean {
    return this.on.endsSession === true;
  }

  list(): SessionUser[] {
    return [...this.users];
  }

  /**
   * Adds a user, and returns what removes it; `null` once the session is shutting down. The
   * check and the add are one step, so a session never ends under a user it has just taken.
   */
  attach(
    asked: Omit<SessionUser, 'id'>,
    opts: { starter?: boolean } = {},
  ): { user: SessionUser; leave: () => void } | null {
    if (!this.open) {
      return null;
    }
    const user = { id: ++this.lastId, ...asked };
    this.users.add(user);
    this.starterSeen ||= opts.starter === true;
    this.on.attached?.(user);
    return {
      user,
      leave: () => {
        if (this.users.delete(user) && this.open) {
          this.on.left?.(user);
          this.endIfUnused();
        }
      },
    };
  }

  /** The session's starter has let go of it, or died: from here on it runs for its users alone. */
  starterGone(): void {
    this.starterSeen = true;
    this.endIfUnused();
  }

  /** Takes no more users: the session is shutting down. */
  close(): void {
    this.open = false;
  }

  private endIfUnused(): void {
    if (this.endsSession && this.open && this.starterSeen && this.users.size === 0) {
      this.on.unused?.();
    }
  }
}
