import { startedByAgent } from './agent-detection';
import { createControlClient, type SessionStatus } from './control-client';
import { currentProfile } from './env-base';
import { findSession, type FoundSession, unresponsiveMessage } from './find-session';
import { canSignal } from './process-info';
import { clearRecordAdvice, isRecordedSession } from './session-identity';
import { describeUser } from './session-users';

/**
 * Deciding whether a starting session may quit the one already running for this project in the
 * same profile. A project runs one session per profile: a session in another profile runs alongside
 * this one, so it is never quit, and never asked about.
 *
 * This runs as a **preflight**, before acquisition (`session-takeover.ts`) — it has to.
 * Acquisition doesn't only hand off the control port: right after, it frees the configured dev
 * ports by SIGKILLing whatever in this workspace holds them, which is the running session's
 * package processes. So there is no "start anyway, but leave the other one alone" — by the time
 * acquisition is underway, the other session is already dying. Declining has to mean exiting
 * before any of it begins.
 */

/** What a starting session should do about the session already running. */
export type TakeoverDecision =
  /** Quit the running session and take over — today's unconditional behavior. */
  | 'kill'
  /** Ask the person at the keyboard first. */
  | 'prompt'
  /** Refuse: nobody can be asked, and taking over wasn't authorized. */
  | 'error';

export interface TakeoverInput {
  /** `--kill-others` was passed. */
  killOthers: boolean;
  /** The **running** session reported `startedByAgent` on `/query/status`. */
  runningStartedByAgent: boolean;
  /** *This* process was started by a coding agent. */
  selfStartedByAgent: boolean;
  /** Processes use the running session: `startStack()`, `attach()`, `exec --needs`. */
  inUse: boolean;
  /** A person can actually answer a prompt (both ends of the terminal are a TTY). */
  isInteractive: boolean;
}

/**
 * The whole policy, as a pure function.
 *
 * The agent-to-agent rule is a boolean AND, not an identity check: an agent may replace a
 * session another agent started. Environment variables can say *that* an agent is driving,
 * never *which* agent or which of its sessions — so two agents working the same repo will
 * replace each other's sessions. That is the intended trade: an agent should never have to
 * stop and ask about a session no human is watching. A session some process uses is the exception:
 * replacing it would take the services from under a test run.
 */
export function resolveTakeover(input: TakeoverInput): TakeoverDecision {
  if (input.killOthers) {
    return 'kill';
  }
  if (input.runningStartedByAgent && input.selfStartedByAgent && !input.inUse) {
    return 'kill';
  }
  return input.isInteractive ? 'prompt' : 'error';
}

/** `{ ok: false }` carries the text to print before exiting non-zero. */
export type PreflightOutcome =
  /** `replaces`: the session id of the running session this one may quit. */
  { ok: true; replaces?: string | null } | { ok: false; message: string };

export interface PreflightOptions {
  /** Absolute path to this session's config — identifies "the same project". */
  configPath: string;
  /** This session's profile (the active one unless given) — only a session in it is quit. */
  profile?: string;
  /** `--kill-others`. */
  killOthers: boolean;
  /** An explicit `apiPort` from the config, which pins where a running instance would be. */
  apiPortOverride?: number;
  cwd?: string;
  /** Test seams. */
  deps?: Partial<PreflightDeps>;
}

/** A session recorded as running that doesn't answer as itself; see `findSession`. */
export type UnresponsiveSession = Extract<FoundSession, { kind: 'unresponsive' }>;

export interface PreflightDeps {
  /**
   * Reads the running instance's `/query/status`; null when no instance is running, and the
   * unresponsive session when one is recorded alive but doesn't answer as itself.
   */
  queryRunning(
    cwd: string,
    apiPortOverride: number | undefined,
  ): Promise<SessionStatus | UnresponsiveSession | null>;
  /**
   * Whether the silent `pid` is the session `profile`'s record in the workspace at `cwd` names; see
   * `isRecordedSession`. Only `yes` lets `--kill-others` kill it.
   */
  isRecordedSession(cwd: string, profile: string, pid: number): Promise<'yes' | 'no' | 'unknown'>;
  /** Kills an unresponsive session's process tree, `--kill-others` having said to. */
  stopUnresponsive(session: UnresponsiveSession): Promise<void>;
  /** Asks the person at the keyboard; `false` covers "no" and "cancelled". */
  askToQuit(status: SessionStatus): Promise<boolean>;
  isInteractive(): boolean;
  selfStartedByAgent(): boolean;
}

const defaultDeps: PreflightDeps = {
  async queryRunning(cwd, apiPortOverride) {
    if (apiPortOverride !== undefined) {
      return createControlClient(apiPortOverride).query.status();
    }
    const found = await findSession({ workspaceDir: cwd });
    return found.kind === 'running' ? found.status : found.kind === 'unresponsive' ? found : null;
  },
  // A pid this user can't signal is another user's process now: never the session.
  isRecordedSession: async (cwd, profile, pid) =>
    canSignal(pid) ? isRecordedSession(cwd, profile, pid) : 'unknown',
  async stopUnresponsive(session) {
    // Loaded here: only a takeover of a hung session needs it.
    const { killProcessTrees } = await import('./session-takeover');
    await killProcessTrees([session.pid]);
  },
  async askToQuit(status) {
    // Loaded here, not up top: most sessions start with no other one to ask about.
    const { confirm, isCancel } = await import('@clack/prompts');
    const answer = await confirm({
      message: `Another ${status.profile} stackctl session is running for this project (pid ${status.pid})${status.users.length > 0 ? `, used by ${status.users.map(describeUser).join('; ')}` : ''}. Quit it and start this one?`,
      initialValue: true,
    });
    return !isCancel(answer) && answer;
  },
  isInteractive: () => Boolean(process.stdin.isTTY && process.stdout.isTTY),
  selfStartedByAgent: startedByAgent,
};

/**
 * Clears the way for a new session, or explains why it can't. `{ ok: true }` means start
 * normally — either nothing is running, or quitting it is authorized and the acquisition
 * path's existing handoff will do it.
 */
export async function preflightTakeover(opts: PreflightOptions): Promise<PreflightOutcome> {
  const deps = { ...defaultDeps, ...opts.deps };
  const cwd = opts.cwd ?? process.cwd();
  const profile = opts.profile ?? currentProfile();

  const running = await deps.queryRunning(cwd, opts.apiPortOverride);
  // Recorded alive in this workspace, but not answering as itself: nothing can ask it to quit.
  if (running && 'kind' in running) {
    if (!opts.killOthers) {
      return {
        ok: false,
        message: `${unresponsiveMessage(running, profile)}. Stop it, or re-run with --kill-others to kill it and take over.`,
      };
    }
    // Killed only once it is known to be the session: a record outlives a crash or a reboot, and
    // its pid can be another process of this user's, in the workspace. One whose port another
    // session answers on isn't the session either.
    if (
      running.reason === 'mismatch' ||
      (await deps.isRecordedSession(cwd, profile, running.pid)) !== 'yes'
    ) {
      return { ok: false, message: unverifiedMessage(cwd, profile, running.pid) };
    }
    await deps.stopUnresponsive(running);
    return { ok: true };
  }
  // Nothing running, something running for a *different* config, or this project's session in
  // another profile — all of which the handoff protocol leaves alone anyway (it relocates rather
  // than quitting them). A pinned `apiPort` held by another profile's session fails there instead.
  if (!running || running.configPath !== opts.configPath || running.profile !== profile) {
    return { ok: true };
  }

  const decision = resolveTakeover({
    killOthers: opts.killOthers,
    runningStartedByAgent: running.startedByAgent,
    selfStartedByAgent: deps.selfStartedByAgent(),
    inUse: running.users.length > 0,
    isInteractive: deps.isInteractive(),
  });

  const replaces = running.sessionId;
  if (decision === 'kill') {
    return { ok: true, replaces };
  }
  if (decision === 'prompt') {
    return (await deps.askToQuit(running))
      ? { ok: true, replaces }
      : { ok: false, message: 'Left the running stackctl session alone.' };
  }
  return { ok: false, message: blockedMessage(running) };
}

/** The refusal to kill a silent session that can't be confirmed as the recorded one. */
function unverifiedMessage(cwd: string, profile: string, pid: number): string {
  return `a ${profile} session is recorded as running (pid ${String(pid)}), but stackctl can't confirm that process is that session, so it won't kill it. ${clearRecordAdvice(cwd, profile)} and start again.`; // oxfmt-ignore
}

/**
 * The no-TTY refusal. Its reader is almost always a coding agent — an agent's shell is
 * exactly what has no TTY — so it is written to tell an agent what to do next, and to make
 * plain that `--kill-others` is the user's call, not the agent's.
 */
function blockedMessage(running: SessionStatus): string {
  const users = running.users.map(describeUser).join('; ');
  const whose = users
    ? `it is in use by ${users}`
    : running.startedByAgent
      ? 'it was started by a coding agent'
      : 'it was not started by a coding agent, so someone is likely watching it in another terminal';
  return [
    `Another ${running.profile} stackctl session is already running for this project (pid ${running.pid}), and ${whose}.`,
    '',
    'stackctl will not quit it automatically, and there is no terminal here to ask.',
    '',
    ...(users
      ? ['  - Use it too: stackctl exec --needs <service> -- <command>, or wait for it to end.']
      : []),
    '  - Ask the user to stop that session, then run stackctl again.',
    '  - Or re-run with --kill-others to quit it and take over.',
    '',
    'Do not pass --kill-others on your own initiative: it terminates that session and every',
    'dev process under it. Ask the user first.',
  ].join('\n');
}
