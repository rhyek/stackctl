import { type ChildProcess, fork } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { startedByAgent } from './agent-detection';
import type { WaitedSession } from './commands/wait';
import type {
  ControlClient,
  SessionEvent,
  SessionServiceStatus,
  SessionStartHooks,
  SessionStatus,
} from './control-client';
import {
  DETACHED_FOR_USERS,
  DETACHED_SESSION_VAR,
  type ProfileSource,
  assertSdkCall,
  assertStringArrays,
} from './env-base';
import { type EventBy, eventsFileBeside, sdkCaller, sessionEndIn } from './event-log';
import type { InfraStatus } from './infra/control';
import { isProcessAlive } from './process-info';
import type { ServiceName } from './register';
import { retryAdvice } from './retry-advice';
import { flagArgs, selectionArgs } from './sdk/cli-child';
import {
  type ServiceCommandResult,
  type StackServiceOptions,
  type StackServiceStartOptions,
  type StatusReport,
  service,
  status,
  stop as stopSession,
} from './sdk/session';
import type { SessionHold } from './session-hold';
import { HANDOFF_FORCE_KILL_MS } from './shutdown-timing';

// `startStack()`: a headless session forked by this process, for a test suite's setup, or one
// already running that this process attaches to. It runs the CLI rather than stackctl in-process, so
// the config loads in a process of its own and the caller's module state and environment are left
// alone. Either way this process is one of the session's users (`session-users.ts`) until it exits.

/** The options of {@link StartStackOptions}, checked at runtime since a JavaScript caller bypasses the types. */
const START_STACK_OPTIONS = [
  'services',
  'tags',
  'profile',
  'workspaceDir',
  'waitTimeout',
  'killOthers',
  'detached',
  'attachExisting',
  'env',
];

export interface StartStackOptions<P extends string = ServiceName> {
  /**
   * The services to bring up, as `-s` names them. Their deps and the profile's infra come too.
   * Required unless `tags` names something.
   */
  services?: P[];
  /** Brings up every service with one of these tags too, as `-t` does. */
  tags?: string[];
  /** The profile, as `--profile` takes it. Unset, the CLI resolves it as it does from a shell. */
  profile?: string;
  /**
   * The workspace: the directory holding `stackctl.config.ts`, as `--workspace-dir` takes it. Not
   * searched upward from. Default: the nearest directory at or above `process.cwd()` that has one.
   */
  workspaceDir?: string;
  /** How long to wait for everything to be healthy, in seconds. Default 300. */
  waitTimeout?: number;
  /**
   * Quit a session of the profile already running in the workspace, and start this one in its
   * place, as `--kill-others` does. Without it, or `attachExisting`, a running one fails the call.
   */
  killOthers?: boolean;
  /**
   * Don't tie the session to this process: it runs for as long as any process uses it, and stops
   * once the last one has exited (see {@link Stack.release}). Without it, the session also ends
   * with this process, whoever else uses it. It says nothing of a session attached to with
   * `attachExisting`: whoever started that one decided. Default `false`.
   */
  detached?: boolean;
  /**
   * Use a session of the profile already running in the workspace, adding the services it lacks,
   * and start one only when there is none. Fails when that session was started with another config
   * for these services. Default `false`: a running one fails the call.
   */
  attachExisting?: boolean;
  /**
   * The environment the session starts with. Default: this process's, without what a package
   * manager script and a test runner add to it (see {@link stackEnvironment}). Given, it is used
   * as it is.
   */
  env?: NodeJS.ProcessEnv;
}

export interface Stack<P extends string = ServiceName> {
  /**
   * `started`: the session this `startStack()` started. `attached`: one already running, from
   * `startStack({ attachExisting: true })`, `attach()` or `wait()`.
   */
  session: 'started' | 'attached';
  /** The session's pid. */
  pid: number;
  /** The session's control-API port. */
  port: number;
  profile: string;
  /** Where the session's profile came from: `flag` when `profile` was given. */
  profileSource: ProfileSource | null;
  /** The session's logfile. */
  logFile: string | null;
  /**
   * The services the session brought up: the ones asked for, and their deps. One with
   * `autostart: false` is left out: it stays `stopped`, asked for or not.
   */
  services: P[];
  /**
   * Every configured service's origin, selected or not: its public origin (`publicOrigin`), at the
   * host of its route under the dev reverse proxy, `http://localhost:<port>` for one no route
   * names. A service with no `port` has none, and neither does one the proxy reaches only through
   * `'*'` or `paths`.
   */
  origins: Partial<Record<P, string>>;
  /**
   * The dev reverse proxy's canonical domain (`reverseProxy.publicAddress.domain`), or null when
   * the config declares no proxy.
   */
  domain: string | null;
  /** A client for the session's control API. */
  control: ControlClient<P>;
  /**
   * Closes the session, resolving once it has exited. It closes even if other processes are
   * attached to it using the SDK, whoever started it. To leave it running for them, just exit, or
   * call {@link release}.
   */
  stop(): Promise<void>;
  /**
   * Stops using the session, leaving it to the other processes attached to it. When there are none
   * and `startStack()` started it, it stops, and this resolves once it has exited. A session
   * started any other way keeps running.
   *
   * It is usually not necessary to call this: a process that exits, however it does, releases the
   * session automatically. Call it in a process that keeps running after it is done with the stack.
   */
  release(): Promise<void>;
  /** The session now, and the last commands that acted on it, as the SDK's `status()`. */
  status(): Promise<StatusReport>;
  /** `stackctl service …` on this session, as the SDK's `service`. */
  service: {
    /** Starts the services, adding any the session lacks, and waits until they are ready. */
    start(options: StackServiceStartOptions): Promise<ServiceCommandResult>;
    /** Stops the services. */
    stop(options: StackServiceOptions): Promise<ServiceCommandResult>;
    /** Restarts the services and waits until they are ready. */
    restart(options: StackServiceStartOptions): Promise<ServiceCommandResult>;
  };
}

/**
 * The methods a stack has whichever way it came, acting on its profile in its workspace through
 * the same functions the SDK exports.
 */
function sessionMethods(where: {
  profile: string;
  workspaceDir: string;
}): Pick<Stack, 'status' | 'service'> {
  return {
    status: () => status(where),
    service: {
      start: (options) => service.start({ ...options, ...where }),
      stop: (options) => service.stop({ ...options, ...where }),
      restart: (options) => service.restart({ ...options, ...where }),
    },
  };
}

/**
 * The stack for a ready session another process started: its origins and domain read once from
 * its status. `stop()` quits it, as the SDK's `stop()` does.
 */
export async function stackFrom<P extends string = ServiceName>(
  ready: WaitedSession,
): Promise<Stack<P>> {
  const { createControlClient } = await import('./control-client');
  const control = createControlClient<P>(ready.port);
  const now = await control.query.status();
  if (!now?.config) {
    throw new Error(
      `stackctl: the session on port ${String(ready.port)} did not report its config`,
    );
  }
  const { holdSession } = await import('./session-hold');
  const hold = await holdSession(ready.port, { ...thisProcess(), sessionId: now.sessionId ?? undefined }); // oxfmt-ignore
  if (!hold) {
    throw new Error(`stackctl: the ${ready.profile} session ended as this process attached to it`);
  }
  return attachedStack(ready, now, control, hold);
}

/** This process, as the sessions it uses list it. */
const thisProcess = () => ({
  pid: process.pid,
  by: sdkCaller({ agent: startedByAgent(), cwd: process.cwd() }),
});

/** The stack of a session this process uses and didn't start. */
function attachedStack<P extends string>(
  ready: WaitedSession,
  now: SessionStatus<P>,
  control: ControlClient<P>,
  hold: SessionHold,
): Stack<P> {
  const where = { profile: ready.profile, workspaceDir: ready.workspaceDir };
  return {
    session: 'attached',
    pid: ready.pid,
    port: ready.port,
    profile: ready.profile,
    profileSource: ready.profileSource,
    logFile: ready.logFile,
    services: ready.services as P[],
    origins: originsOf<P>(now.config),
    domain: now.reverseProxy?.domain ?? null,
    control,
    stop: async () => {
      await stopSession(where);
    },
    release: () => leaveSession(ready.pid, control, hold),
    ...sessionMethods(where),
  } as Stack<P>;
}

/** What a forked session sends its parent over the IPC channel: one of these. */
export type StackMessage = StartedMessage | ExistingMessage;

/** The parts of a resolved config two processes must agree on to share a session. */
interface SharedConfig {
  services: Record<string, unknown>;
  infra?: unknown;
  reverseProxy?: unknown;
}

/** With `attachExisting`: a session of the profile runs already, and none was started. */
export interface ExistingMessage {
  type: 'existing';
  pid: number;
  port: number;
  sessionId: string | null;
  /** The services asked for, less those with `autostart: false`. */
  picked: string[];
  /** {@link picked} and their deps: what the caller waits on. */
  services: string[];
  workspaceDir: string;
  /** The config as it resolves now, for what these services need. */
  expected: SharedConfig;
}

/** The session was started: its control API answers. */
export interface StartedMessage {
  type: 'started';
  pid: number;
  /** Its control-API port, listening by now. */
  port: number;
  sessionId: string;
  logFile: string;
  /**
   * What it launches, and so what its parent waits on: the selected services and their deps, less
   * those with `autostart: false`, which stay `stopped`.
   */
  services: string[];
}

/**
 * Lets go of `hold`, and waits for the session (`pid`) to exit when that leaves nobody using one
 * that runs for its users.
 */
async function leaveSession(
  pid: number,
  control: Pick<ControlClient, 'query'>,
  hold: SessionHold,
): Promise<void> {
  hold.release();
  const deadline = Date.now() + HANDOFF_FORCE_KILL_MS;
  while (isProcessAlive(pid) && Date.now() < deadline) {
    const now = await control.query.status();
    const left = now !== null && !now.users.some((user) => user.id === hold.id);
    if (left && !now.closing && (now.users.length > 0 || !now.endsUnused)) {
      return;
    }
    await pause(LEAVE_POLL_MS);
  }
}

/** How often a wait for a session to notice that a user left, and to exit, checks. */
const LEAVE_POLL_MS = 50;

/** How long to wait before trying again, when the session to attach to was on its way out. */
const RETRY_MS = 100;

/** How long to wait for health when `waitTimeout` doesn't say, in seconds. */
const DEFAULT_WAIT_TIMEOUT_S = 300;

/** How long `stop()` gives a session to exit after its quit, and again after a SIGTERM. */
const STOP_GRACE_MS = 30_000;

/**
 * How long everything must stay ready before the stack counts as up: a service with no healthcheck
 * is ready the moment it runs, before it can have failed.
 */
const SETTLE_MS = 1000;

/** How much of the session's own output an error quotes. */
const OUTPUT_TAIL_LINES = 20;

/**
 * A wait that doesn't keep the process running: the session's child process and channel do that
 * while there is one to wait on.
 */
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms).unref());

/**
 * A wait that keeps the process running: with no child of this process's to do that, it may be all
 * the caller awaits.
 */
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Progress, on stderr. */
const note = (message: string) => console.error(`stackctl: ${message}`);

/**
 * Brings up a headless session with `services` and waits until every one of them, and the
 * profile's infra, is healthy; one with `autostart: false` stays `stopped` and isn't waited on. The
 * session ends with this process, however it ends, unless `detached`. A session of the profile
 * already running fails the call, unless `attachExisting` uses it or `killOthers` quits it. Throws
 * stackctl's error, with the log's path, after letting go of the session. Can't be called inside
 * stackctl's own process (a config or its callbacks).
 */
export async function startStack<P extends string = ServiceName>(
  options: StartStackOptions<P>,
): Promise<Stack<P>> {
  // A config that started a stack as it loaded would fork a session that loads it again, and so on.
  assertSdkCall('startStack', options, START_STACK_OPTIONS);
  assertStringArrays('startStack', options, ['services', 'tags']);
  if ((options.services ?? []).length === 0 && (options.tags ?? []).length === 0) {
    throw new Error('startStack: `services` or `tags` must name something');
  }
  if (options.attachExisting && options.killOthers) {
    throw new Error('startStack: `attachExisting` and `killOthers` exclude each other');
  }
  return openStack(options, { ...thisProcess(), cwd: process.cwd() });
}

/** {@link startStack} for `user`, its options checked: what `exec --needs` runs too. */
export async function openStack<P extends string = ServiceName>(
  options: StartStackOptions<P>,
  user: { pid: number; by: EventBy; cwd: string },
): Promise<Stack<P>> {
  const { cwd, ...holder } = user;
  const { createControlClient } = await import('./control-client');
  const waitTimeout = options.waitTimeout ?? DEFAULT_WAIT_TIMEOUT_S;
  const deadline = Date.now() + waitTimeout * 1000;
  const named = [...(options.services ?? []), ...(options.tags ?? []).map((tag) => `tag ${tag}`)];
  note(`${options.attachExisting ? 'finding or ' : ''}starting a session: ${named.join(', ')}`);
  for (;;) {
    const launched = await launchOrFind<P>({
      args: startStackArgs(options),
      cwd,
      env: options.env ?? stackEnvironment(),
      waitTimeout: Math.max(1, (deadline - Date.now()) / 1000),
      detached: options.detached ? 'users' : false,
      holder,
      end: (session) =>
        options.detached && session.hold
          ? leaveSession(
              session.started.pid,
              createControlClient(session.started.port),
              session.hold,
            )
          : endChild(session),
    }).catch((error: unknown) => {
      throw error instanceof SessionStartError ? new Error(error.message) : error;
    });
    if ('existing' in launched) {
      const stack = await attachTo<P>(launched.existing, holder, { deadline, timeoutMs: waitTimeout * 1000 }); // oxfmt-ignore
      if (stack) {
        return stack;
      }
      // It ended meanwhile: the next try finds another, or starts one.
      if (Date.now() >= deadline) {
        throw new Error(`stackctl: no session came up within ${String(waitTimeout)}s`);
      }
      await pause(RETRY_MS);
      continue;
    }
    const { child, control, hold, started } = launched;
    // From here the session needn't keep this process running: it ends when its users do.
    child.unref();
    child.channel?.unref();
    return {
      session: 'started',
      ...launched.ready,
      control,
      stop: () => endChild(launched),
      release: () => leaveSession(started.pid, control, hold!),
      ...sessionMethods({ profile: launched.ready.profile, workspaceDir: launched.workspaceDir }),
    } as Stack<P>;
  }
}

/**
 * Attaches this process to the running session `existing` names, starts what it lacks, and waits
 * for the services asked for and their deps, and for the session's own start hooks, which may
 * prepare what they need: its `afterReady` waits for every service the session runs. `null` when
 * the session ended first; throws, having let go of it, when it can't serve.
 */
async function attachTo<P extends string>(
  existing: ExistingMessage,
  holder: { pid: number; by: EventBy },
  opts: { deadline: number; timeoutMs: number },
): Promise<Stack<P> | null> {
  const { pid, port, sessionId } = existing;
  const [{ holdSession }, { createControlClient }] = await Promise.all([
    import('./session-hold'),
    import('./control-client'),
  ]);
  const hold = await holdSession(port, { ...holder, sessionId: sessionId ?? undefined });
  if (!hold) {
    return null;
  }
  note(`attached to the running session (pid ${String(pid)}, control port ${String(port)})`);
  const control = createControlClient<P>(port);
  const wanted = existing.services as P[];
  try {
    // Its infra may still be coming up: it has no services until then.
    let now = await control.query.status();
    while (!now?.services && Date.now() < opts.deadline) {
      if (!now && !isProcessAlive(pid)) {
        hold.release();
        return null;
      }
      await pause(RETRY_MS);
      now = await control.query.status();
    }
    if (!now?.services) {
      throw new Error(`stackctl: the running session has no services yet, after ${String(opts.timeoutMs / 1000)}s`); // oxfmt-ignore
    }
    const differs = configDifferences(existing.expected, now.config);
    if (differs.length > 0) {
      throw new Error(
        `stackctl: the running ${now.profile} session (pid ${String(pid)}) was started with another config: ${differs.join(', ')} changed since. ` +
          `A session keeps the config it loaded: once nothing uses it, stackctl --profile ${now.profile} stop, then run this again`,
      );
    }
    // The ones asked for first: each brings the deps it lacks.
    for (const names of [existing.picked as P[], wanted]) {
      const states = (await control.query.status())?.services ?? {};
      const missing = names.filter(
        (name) => ((states as Partial<Record<string, string>>)[name] ?? 'stopped') === 'stopped',
      );
      const signal = AbortSignal.timeout(Math.max(1, opts.deadline - Date.now()));
      await Promise.all(missing.map((name) => control.command.service.start(name, { signal })));
    }
    const why = await waitUntilHealthy(control, wanted, { ...opts, logFile: now.logFile ?? 'its log' }); // oxfmt-ignore
    if (why !== undefined) {
      throw new Error(`stackctl: ${why}`);
    }
    const { profile, profileSource, logFile } = now;
    const { workspaceDir, services } = existing;
    const ready = { pid, port, profile, profileSource, logFile, services, workspaceDir };
    return attachedStack(ready, now, control, hold);
  } catch (error) {
    hold.release();
    throw error;
  }
}

/** What of `expected` the running session's `config` resolves otherwise: `service api`, `infra`. */
export function configDifferences(expected: SharedConfig, config: unknown): string[] {
  const running = config as SharedConfig;
  const same = (a: unknown, b: unknown) => isDeepStrictEqual(a ?? null, b ?? null);
  return [
    ...Object.keys(expected.services)
      .filter((name) => !same(expected.services[name], running.services[name]))
      .map((name) => `service ${name}`),
    ...(same(expected.infra, running.infra) ? [] : ['infra']),
    ...(same(expected.reverseProxy, running.reverseProxy) ? [] : ['reverseProxy']),
  ];
}

/** The arguments of the CLI that {@link startStack} forks for `options`. */
export function startStackArgs<P extends string>(options: StartStackOptions<P>): string[] {
  return [
    ...flagArgs('--profile', options.profile),
    ...flagArgs('--workspace-dir', options.workspaceDir),
    'start',
    '--headless',
    ...selectionArgs(options),
    ...(options.killOthers ? ['--kill-others'] : []),
    ...(options.attachExisting ? ['--attach-existing'] : []),
  ];
}

/** What {@link launchSession}'s session reports once it is healthy: the fields a stack and `start --detach`'s line are built from. */
export interface ReadySession<P extends string = ServiceName> {
  pid: number;
  port: number;
  profile: string;
  profileSource: ProfileSource | null;
  logFile: string | null;
  services: P[];
  origins: Partial<Record<P, string>>;
  domain: string | null;
}

/** A session {@link launchSession} forked, as its failure cleanup is handed it. */
export interface ForkedSession {
  child: ChildProcess;
  /** Resolves once the session has exited. */
  exited: Promise<void>;
  /** Whether it has exited. */
  gone: () => boolean;
  /** Its control-API port and pid, once it has said it is up; null before. */
  started: StartedMessage | null;
  /** This process's use of the session, for a `holder`. */
  hold?: SessionHold;
}

/** A session {@link launchSession} brought up: still the caller's child, its channel open. */
export type LaunchedSession<P extends string = ServiceName> = ForkedSession & {
  started: StartedMessage;
  control: ControlClient<P>;
  /** The workspace root: the directory holding the session's config. */
  workspaceDir: string;
  ready: ReadySession<P>;
};

/**
 * Why {@link launchSession}'s session didn't come up, thrown once the session has been ended:
 * `message` is the whole of it, as `startStack()` throws it; `reason`, `logFile` and `outputTail`
 * are its parts.
 */
export class SessionStartError extends Error {
  constructor(
    message: string,
    readonly reason: string,
    /** The session's log, once it has said where it is. */
    readonly logFile: string | null,
    /** The last lines of the session's own output (stdout and stderr). */
    readonly outputTail: string,
    /** The session's pid. */
    readonly pid: number | undefined,
  ) {
    super(message);
  }
}

/** How {@link launchSession} starts a session. */
interface LaunchOptions {
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** In seconds. */
  waitTimeout: number;
  detached: false | 'released' | 'users';
  holder?: { pid: number; by: EventBy };
  /** How many lines of the session's own output a failure quotes; default 20. */
  outputTailLines?: number;
  signal?: AbortSignal;
  /** Ends a session that has said it is up; it may have exited by then. */
  end: (session: ForkedSession & { started: StartedMessage }) => Promise<void>;
}

/**
 * Forks the CLI (`args`) as a headless session and waits until every service it runs, and the
 * profile's infra, is healthy: what `startStack()` and `start --detach` share. The session's output
 * goes to an unlinked file, never this process's stdio. Either way the session ends when its IPC
 * channel closes, as this process does however it ends. `detached` starts it in a process group
 * of its own: with `released`, it stops ending with its channel once it is sent a `release` message
 * (`RELEASE_MESSAGE`), which the caller sends before it lets go; with `users`, the channel is
 * closed as soon as `holder` uses the session, which then runs for its users. `holder` is who uses
 * it from this process, if anyone.
 *
 * On a failure — it exits while starting, a selected service stops, `waitTimeout` passes, or
 * `signal` aborts — the session is ended (with `end` once it has said it is up, by signals before)
 * and a {@link SessionStartError} is thrown. On success the child is still referenced, and its
 * channel open: what's left is the caller's to let go of.
 */
export async function launchSession<P extends string = ServiceName>(
  opts: LaunchOptions,
): Promise<LaunchedSession<P>> {
  // Only a `start --attach-existing` finds one.
  return (await launchOrFind<P>(opts)) as LaunchedSession<P>;
}

/** {@link launchSession}, or the running session it found, for a start with `--attach-existing`. */
async function launchOrFind<P extends string>(
  opts: LaunchOptions,
): Promise<LaunchedSession<P> | { existing: ExistingMessage }> {
  const { createControlClient } = await import('./control-client');
  const cli = fileURLToPath(new URL('./cli.js', import.meta.url));
  const timeoutMs = opts.waitTimeout * 1000;
  const deadline = Date.now() + timeoutMs;

  // The session's own output, before its log starts and a crash's: a file, never a pipe, which
  // would fill (and hold the session) once this process stopped reading it.
  const output = openOutput(opts.outputTailLines ?? OUTPUT_TAIL_LINES);
  let child: ChildProcess;
  try {
    child = fork(cli, opts.args, {
      cwd: opts.cwd,
      env: opts.detached
        ? {
            ...opts.env,
            [DETACHED_SESSION_VAR]: opts.detached === 'users' ? DETACHED_FOR_USERS : '1',
          }
        : opts.env,
      // Not this process's flags, a test runner's loaders among them. The cap a session starts
      // itself over with otherwise: a forked one can't, its channel wouldn't survive it.
      execArgv: ['--max-semi-space-size=2'],
      stdio: ['ignore', output.fd, output.fd, 'ipc'],
      detached: opts.detached !== false,
    });
  } finally {
    // The session holds the file from here: nothing is left on the disk whoever outlives whom.
    output.unlink();
  }
  let exit: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  const exited = new Promise<void>((resolve) => {
    child.once('exit', (code, signal) => {
      exit = { code, signal };
      resolve();
    });
  });
  const gone = () => exit !== null;
  const describeExit = () => {
    const e = exit as { code: number | null; signal: NodeJS.Signals | null } | null;
    return e?.signal ? `was killed by ${e.signal}` : `exited with code ${String(e?.code)}`;
  };
  const aborted = new Promise<'aborted'>((resolve) => {
    if (opts.signal?.aborted) {
      resolve('aborted');
    }
    opts.signal?.addEventListener('abort', () => resolve('aborted'), { once: true });
  });

  const started = await Promise.race<StackMessage | 'exited' | 'timeout' | 'aborted'>([
    new Promise((resolve) => child.once('message', (m) => resolve(m as StackMessage))),
    exited.then(() => 'exited' as const),
    sleep(timeoutMs).then(() => 'timeout' as const),
    aborted,
  ]);
  if (started === 'exited') {
    const tail = output.tail();
    output.remove();
    const reason = `stackctl ${describeExit()} before the session was up`;
    throw new SessionStartError(
      `${reason}${tail ? `:\n${tail}` : ''}`,
      reason,
      null,
      tail,
      child.pid,
    );
  }
  if (started === 'timeout' || started === 'aborted') {
    // Not up, so nothing to quit through the control API: a SIGTERM is the session's cue to end
    // at any step before that, and then the signals that follow should it not.
    child.kill('SIGTERM');
    await stopChild(child, exited, gone);
    const tail = output.tail();
    output.remove();
    const reason =
      started === 'aborted'
        ? 'interrupted before the session was up'
        : `the session didn't come up within ${String(timeoutMs / 1000)}s`;
    throw new SessionStartError(`stackctl: ${reason}${tail ? `:\n${tail}` : ''}`, reason, null, tail, child.pid); // oxfmt-ignore
  }

  if (started.type === 'existing') {
    output.remove();
    await exited;
    return { existing: started };
  }

  const control = createControlClient<P>(started.port);
  // Before anything else: from here on the session has this process for a user.
  const { holdSession } = await import('./session-hold');
  const hold = opts.holder
    ? await holdSession(started.port, {
        ...opts.holder,
        sessionId: started.sessionId,
        starter: true,
      })
    : null;
  if (hold && opts.detached === 'users' && child.connected) {
    child.disconnect();
  }
  const session = { child, exited, gone, started, ...(hold ? { hold } : {}) };
  const fail = async (error: string, sessionSaid = false): Promise<never> => {
    // Read before the session is ended, which it would then have exited for. What the session
    // said of its own failed start is the reason, wherever it was read: its events as they came,
    // or its event log once it was gone.
    const ended = sessionSaid ? null : sessionEndIn(eventsFileBeside(started.logFile));
    const reason = sessionSaid
      ? error
      : ended?.cause === 'error' && ended.error !== undefined
        ? // Worded as the wait words the same failure when the session's events say it first.
          `${ended.error}. See ${started.logFile}`
        : gone()
          ? `the session ${describeExit()} while starting`
          : error;
    const tail = output.tail();
    output.remove();
    // The failure that matters is the one being thrown; a failed quit is only reported beside it.
    await opts.end(session).catch((quitError: unknown) => console.error(quitError));
    throw new SessionStartError(
      `stackctl: ${reason} (log: ${started.logFile})${tail && gone() ? `:\n${tail}` : ''}`,
      reason,
      started.logFile,
      tail,
      started.pid,
    );
  };
  if (opts.holder && !hold) {
    return fail('the session took no users');
  }
  note(`session up (pid ${String(started.pid)}, control port ${String(started.port)})`);

  const wanted = started.services as P[];
  const verdict = await waitUntilReady(control, wanted, {
    deadline,
    exited,
    signal: opts.signal,
    timeoutMs,
    logFile: started.logFile,
  });
  if (verdict !== undefined) {
    return fail(verdict.reason, verdict.sessionSaid);
  }
  // Up: the session's output is in its log from here on.
  output.remove();

  const status = await control.query.status();
  if (opts.signal?.aborted) {
    return fail('interrupted while starting');
  }
  if (!status?.config) {
    return fail(`the session on port ${String(started.port)} did not report its config`);
  }
  const origins = originsOf<P>(status.config);
  return {
    ...session,
    control,
    workspaceDir: path.dirname(status.configPath),
    ready: {
      pid: started.pid,
      port: started.port,
      profile: status.profile,
      profileSource: status.profileSource,
      logFile: status.logFile,
      services: wanted,
      origins,
      domain: status.reverseProxy?.domain ?? null,
    },
  };
}

/**
 * How `startStack()` ends its session, after a failure or on `stop()`: the quit, then signals until
 * the session has exited.
 */
async function endChild({
  child,
  exited,
  gone,
  started,
}: ForkedSession & { started: StartedMessage }) {
  if (gone()) {
    return;
  }
  // Kept running until the session has exited, which `startStack` may have stopped holding it for.
  child.ref();
  child.channel?.ref();
  const { createControlClient } = await import('./control-client');
  // A session that exits before it acks has quit all the same.
  await createControlClient(started.port).command.quit();
  await stopChild(child, exited, gone);
}

/** What {@link waitUntilHealthy} takes besides the client and the services. */
interface WaitOptions {
  deadline: number;
  /** Settles when the session's process is gone, for a session this process started. */
  exited?: Promise<void>;
  signal?: AbortSignal;
  timeoutMs: number;
  logFile: string;
  /** Whether the infra must be running too; default true. */
  infra?: boolean;
  /**
   * Whether this waits for the whole session: for the session's own `afterStart` and `afterReady`
   * too, those its config has (`sessionStartHooks`), giving up at once on a failure of its start
   * (`sessionError`); default true. Either way it waits on `wanted` only, never on the session's
   * other services. False for a wait on the services named, such as `service start`.
   */
  session?: boolean;
}

/**
 * Follows the session's `/events` until every one of `wanted` is ready, the infra too unless
 * `infra` is false, and the session's own configured start hooks unless `session` is false.
 * Returns why it gave up — a service stopped, or never started because its `beforeStart` failed
 * or its port was in use;
 * failed by its `afterStart` or `afterReady`, or waiting for one a start hook failed (with the
 * hook's error); the session's start failed; the session gone or silent; the deadline, with the
 * hook each service still runs — or `undefined` once all of it is ready.
 */
export async function waitUntilHealthy<P extends string>(
  control: ControlClient<P>,
  wanted: P[],
  opts: WaitOptions,
): Promise<string | undefined> {
  return (await waitUntilReady(control, wanted, opts))?.reason;
}

/** Why a wait gave up; `sessionSaid` when it is the session's own report of its failed start. */
interface WaitVerdict {
  reason: string;
  sessionSaid: boolean;
}

/** {@link waitUntilHealthy}, saying also whether the reason is the session's own. */
async function waitUntilReady<P extends string>(
  control: ControlClient<P>,
  wanted: P[],
  opts: WaitOptions,
): Promise<WaitVerdict | undefined> {
  const waitsOnInfra = opts.infra ?? true;
  const waitsOnSession = opts.session ?? true;
  const gaveUp = (reason: string, sessionSaid = false): WaitVerdict => ({ reason, sessionSaid });
  note(`waiting for ${wanted.length > 0 ? wanted.join(', ') : 'the infra'} to be healthy`);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(0, opts.deadline - Date.now()));
  void opts.exited?.then(() => controller.abort());
  opts.signal?.addEventListener('abort', () => controller.abort(), { once: true });
  const services: Partial<Record<string, SessionServiceStatus>> = {};
  const ready: Partial<Record<string, boolean>> = {};
  const errors: Partial<Record<string, string>> = {};
  const infra: Record<string, InfraStatus> = {};
  const session: SessionWaitState = { hooks: 'none' };
  let attached = false;
  /** What is still to get ready: infra services, services of `wanted`, the session's own hook. */
  let pending: { infra: string[]; services: string[]; session: string | null } = {
    infra: [],
    services: [...wanted],
    session: null,
  };
  // Set while everything is ready, to when it has been so for long enough.
  let settled: ReturnType<typeof setTimeout> | undefined;
  let healthy = false;
  try {
    for await (const event of control.events({ signal: controller.signal })) {
      if (!apply(event, { services, ready, errors, infra, session })) {
        continue;
      }
      // The session's start failed and it is on its way out: its own word for why.
      if (session.ended?.cause === 'error') {
        return gaveUp(`${session.ended.error ?? "the session's start failed"}. See ${opts.logFile}`, true); // oxfmt-ignore
      }
      attached ||= event.type !== 'snapshot' || event.services !== null;
      if (!attached) {
        continue;
      }
      // The session's own start failed: its services may be stopping because of it.
      if (waitsOnSession && (session.error !== undefined || session.hooks === 'failed')) {
        return gaveUp(`${session.error ?? "the session's start hooks failed"}. See ${opts.logFile}`, true); // oxfmt-ignore
      }
      // A start hook failed it (its process runs, or was never started), or it waits for a
      // service one failed: none is ready until the failed one is restarted, so there is no
      // waiting it out.
      const said = new Set<string>();
      const why = wanted.flatMap((name) => {
        const error = errors[name];
        if (services[name] === 'failed') {
          said.add(name);
          return [`${name} failed: ${error ?? 'its afterStart or afterReady failed'}. ${retryAdvice(name)}.`]; // oxfmt-ignore
        }
        if (services[name] === 'stopped' && error !== undefined) {
          said.add(name);
          return [`${name} failed to start: ${error}. ${retryAdvice(name)}.`];
        }
        if (services[name] !== 'waiting' || error === undefined) {
          return [];
        }
        // Held by a service this verdict has already said failed, and why: its name is enough.
        const held = [...said].find((failed) => error.startsWith(`waiting for ${failed}, which failed`)); // oxfmt-ignore
        return [held === undefined ? `${name} is ${error}.` : `${name} is waiting for ${held}.`];
      });
      if (why.length > 0) {
        return gaveUp(`${why.join(' ')} See ${opts.logFile}`);
      }
      const stopped = wanted.filter((name) => services[name] === 'stopped');
      if (stopped.length > 0) {
        return gaveUp(`${stopped.join(', ')} stopped while starting; see ${opts.logFile}`);
      }
      pending = {
        infra: Object.entries(waitsOnInfra ? infra : {})
          .filter(([, state]) => state !== 'running')
          .map(([name]) => name),
        services: wanted.filter((name) => ready[name] !== true),
        // The session's own start hook still to finish, if its config has one.
        session:
          waitsOnSession && (session.hooks === 'afterStart' || session.hooks === 'afterReady')
            ? session.hooks
            : null,
      };
      if (pending.infra.length + pending.services.length > 0 || pending.session !== null) {
        clearTimeout(settled);
        settled = undefined;
      } else {
        settled ??= setTimeout(() => {
          healthy = true;
          controller.abort();
        }, SETTLE_MS);
      }
    }
  } catch (error) {
    return gaveUp(`lost the session's events: ${error instanceof Error ? error.message : String(error)}`); // oxfmt-ignore
  } finally {
    clearTimeout(timer);
    clearTimeout(settled);
    controller.abort();
  }
  if (healthy) {
    note('everything is healthy');
    return undefined;
  }
  if (opts.signal?.aborted) {
    return gaveUp(`interrupted while waiting for ${pendingNames(pending).join(', ')}`);
  }
  if (Date.now() < opts.deadline) {
    return gaveUp(`the session ended before everything was ready; see ${opts.logFile}`);
  }
  // What each service still runs, asked once: the events don't say.
  const now = await control.query.status().catch(() => null);
  const waiting = pendingNames(pending, services, now?.serviceHooks ?? {});
  return gaveUp(`not ready after ${String(Math.round(opts.timeoutMs / 1000))}s: ${waiting.join(', ')}`); // oxfmt-ignore
}

/**
 * What a wait still waits for, each in a few words; given the services' statuses and the hook
 * each runs now, with what holds it: `api (its afterReady is still running)`, `web (waiting for
 * its dependencies)`, `the session's afterReady (it runs once they are ready)`.
 */
export function pendingNames(
  pending: { infra: string[]; services: string[]; session: string | null },
  services: Partial<Record<string, SessionServiceStatus>> = {},
  hooks: Partial<Record<string, string>> = {},
): string[] {
  const names = [
    ...pending.infra.map((name) => `infra service ${name}`),
    ...pending.services.map((name) => {
      const hook = hooks[name];
      return hook !== undefined
        ? `${name} (its ${hook} is still running)`
        : services[name] === 'waiting'
          ? `${name} (waiting for its dependencies)`
          : name;
    }),
  ];
  if (pending.session !== null) {
    const others = names.length > 0 && pending.session === 'afterReady';
    names.push(`the session's ${pending.session}${others ? ' (it runs once they are ready)' : ''}`);
  }
  return names;
}

/** What a wait follows of the session itself: its own start hooks, and why its start failed. */
interface SessionWaitState {
  hooks: SessionStartHooks;
  error?: string;
  /** How the session ended, once it has written that. */
  ended?: { cause: string; error?: string };
}

/** Folds an `/events` line into the state it tracks; false for one that changes nothing (a heartbeat). */
function apply(
  event: SessionEvent,
  state: {
    services: Partial<Record<string, SessionServiceStatus>>;
    ready: Partial<Record<string, boolean>>;
    errors: Partial<Record<string, string>>;
    infra: Record<string, InfraStatus>;
    session: SessionWaitState;
  },
): boolean {
  switch (event.type) {
    case 'snapshot':
      Object.assign(state.services, event.services ?? {});
      Object.assign(state.ready, event.ready ?? {});
      Object.assign(state.errors, event.errors ?? {});
      Object.assign(state.infra, event.infra ?? {});
      // An older session reports no hooks: nothing to wait for.
      state.session.hooks = event.sessionStartHooks ?? 'none';
      state.session.error = event.sessionError ?? undefined;
      return true;
    case 'session-state':
      state.session.hooks = event.hooks ?? 'none';
      state.session.error = event.error;
      return true;
    case 'service-state':
      state.services[event.service] = event.status;
      state.ready[event.service] = event.ready;
      state.errors[event.service] = event.error;
      return true;
    case 'infra-state':
      state.infra[event.service] = event.status;
      return true;
    case 'session-end':
      state.session.ended = { cause: event.cause, error: event.error };
      return true;
    default:
      // `heartbeat`, and the event log's commands and lifecycle: no state to fold.
      return false;
  }
}

/** Waits for a child the quit already reached to exit; SIGTERM, then SIGKILL, if it doesn't. */
export async function stopChild(child: ChildProcess, exited: Promise<void>, gone: () => boolean) {
  for (const signal of [null, 'SIGTERM', 'SIGKILL'] as const) {
    if (gone()) {
      return;
    }
    if (signal) {
      child.kill(signal);
    }
    await Promise.race([exited, sleep(STOP_GRACE_MS)]);
  }
  if (!gone()) {
    throw new Error(`the stackctl session (pid ${String(child.pid)}) did not exit`);
  }
}

/** A file for the session's own output, unlinked as soon as the session holds it, read through its descriptor. */
function openOutput(tailLines: number): {
  fd: number;
  unlink: () => void;
  tail: () => string;
  remove: () => void;
} {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stackctl-stack-'));
  const file = path.join(dir, 'output');
  // Appended to by the session, read here by position: one descriptor for both.
  const fd = fs.openSync(file, 'a+');
  let open = true;
  return {
    fd,
    // Once the session holds it: from then on it is gone from the disk with the last process that
    // has it open, whichever of this process and the session that is, however it ends.
    unlink: () => fs.rmSync(dir, { recursive: true, force: true }),
    tail: () => {
      if (!open) {
        return '';
      }
      try {
        const text = Buffer.alloc(fs.fstatSync(fd).size);
        fs.readSync(fd, text, 0, text.length, 0);
        return text.toString('utf8').trim().split('\n').slice(-tailLines).join('\n');
      } catch {
        return '';
      }
    },
    // The session may keep writing to it; this process lets go of it.
    remove: () => {
      if (open) {
        open = false;
        fs.closeSync(fd);
      }
    },
  };
}

/** The field of a resolved service its origin is. */
interface ServiceOrigin {
  publicOrigin?: string | null;
}

/**
 * Each service's origin in a resolved config, as `startStack()` reports it: its `publicOrigin`,
 * which the config has already settled — `http://localhost:<port>` for a service no route names,
 * and none for one with no `port` or one the dev reverse proxy reaches only through `'*'` or
 * `paths`.
 */
export function originsOf<P extends string = string>(config: unknown): Partial<Record<P, string>> {
  const services = (config as { services?: Record<string, ServiceOrigin> } | null)?.services ?? {};
  const origins: Partial<Record<P, string>> = {};
  for (const [name, service] of Object.entries(services)) {
    if (typeof service.publicOrigin === 'string') {
      origins[name as P] = service.publicOrigin;
    }
  }
  return origins;
}

/** Variables a package manager sets for the scripts it runs, and for the binaries it shims. */
const PACKAGE_MANAGER_VARS = ['INIT_CWD', 'NODE', 'NODE_PATH', 'PNPM_SCRIPT_SRC_DIR'];

/** Variables Vitest sets in its process when `VITEST` is set: its own, and Vite's env. */
const VITEST_VARS = ['NODE_ENV', 'MODE', 'DEV', 'PROD', 'SSR', 'BASE_URL', 'TEST'];

/** Variables Jest sets in its process when `JEST_WORKER_ID` is set. */
const JEST_VARS = ['NODE_ENV', 'JEST_WORKER_ID'];

/**
 * `env` without what a package manager script and a test runner add to it, which would otherwise
 * reach every service of a session started from a test: `npm_*`, `INIT_CWD`, `NODE`, `NODE_PATH`
 * and `PNPM_SCRIPT_SRC_DIR`; under Vitest, `VITEST*`, `NODE_ENV`, `MODE`, `DEV`, `PROD`, `SSR`,
 * `BASE_URL` and `TEST`; under Jest, `JEST_WORKER_ID` and `NODE_ENV`. What an outer stackctl
 * added, the session drops itself.
 */
export function stackEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const drop = new Set(PACKAGE_MANAGER_VARS);
  if (env.VITEST !== undefined) {
    VITEST_VARS.forEach((key) => drop.add(key));
  }
  if (env.JEST_WORKER_ID !== undefined) {
    JEST_VARS.forEach((key) => drop.add(key));
  }
  return Object.fromEntries(
    Object.entries(env).filter(
      ([key]) =>
        !drop.has(key) &&
        !key.startsWith('npm_') &&
        !(env.VITEST !== undefined && key.startsWith('VITEST')),
    ),
  );
}
