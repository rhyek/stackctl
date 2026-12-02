import { EventEmitter } from 'node:events';
import path from 'node:path';
import { errorMessage } from '../errors';
import { commandLine } from '../format';
import type { HookExecOptions, HookExecResult } from '../hook-exec';
import { type ExecSpec, exitCodeOf } from '../scripts';
import { SHUTDOWN_GRACE_MS } from '../shutdown-timing';
import { callEach } from '../util';
import {
  type ChildRecords,
  type ProcessExit,
  type ProcessState,
  ServiceProcess,
  type ServiceProcessEvents,
  type ServiceProcessOptions,
  type SupervisedProcess,
} from './service-process';

/** How much of each output stream a command's result keeps: its end. */
export const OUTPUT_TAIL_BYTES = 64 * 1024;

/** A command a `command` callback ran exited with a code other than 0. */
export class CommandExitError extends Error {
  /** The command's exit code, by shell convention: 128 + the signal's number for a signal. */
  readonly exitCode: number;

  constructor(label: string, exitCode: number) {
    super(`\`${label}\` exited with code ${String(exitCode)}`);
    this.name = 'CommandExitError';
    this.exitCode = exitCode;
  }
}

/** What a {@link CallbackProcess} gives the callback it runs: the part of its context it owns. */
export interface CommandIo {
  /** Runs a command as the service; see `CommandContext.exec`. */
  exec: (command: string, args?: string[], opts?: HookExecOptions) => Promise<HookExecResult>;
  /** Runs one of the service's own scripts; see `CommandContext.run`. */
  run: (script: string, args?: string[], opts?: HookExecOptions) => Promise<HookExecResult>;
  /** Writes a line under the service's label. */
  log: (message: string) => void;
  /** Aborted when the service is being stopped. */
  signal: AbortSignal;
}

export interface CallbackProcessOptions {
  /** The service the process belongs to. */
  name: string;
  /** The service's directory: where a command runs, and what its `cwd` resolves against. */
  cwd: string;
  /** The service's environment: what a command gets, its own `env` merged over it. */
  env: NodeJS.ProcessEnv;
  /** Calls the config's `command` callback, given what the process supplies of its context. */
  call: (io: CommandIo) => unknown;
  /** How one of the service's scripts is run, with `env` as the environment it starts from. */
  script: (script: string, args: string[], env: NodeJS.ProcessEnv) => ExecSpec;
  /** Each line a command prints; `isError` when it came from stderr. */
  onLine: (text: string, isError: boolean) => void;
  /** The process's own lines: what the callback logs, and the error it crashed with. */
  onStatus: (text: string, isError: boolean) => void;
  /** The session's child records, which every command's process group is added to. */
  records: ChildRecords;
  /** How long a stop waits before it kills what still runs and gives up on the callback. */
  graceMs?: number;
  /** Makes the process of each command; a {@link ServiceProcess} unless given. */
  createProcess?: (opts: ServiceProcessOptions) => SupervisedProcess;
}

/** The end of what a stream printed, line by line. */
class Tail {
  private text = '';

  push(line: string): void {
    this.text = this.text === '' ? line : `${this.text}\n${line}`;
    // Cut only now and then: a cut copies what is kept.
    if (this.text.length > 2 * OUTPUT_TAIL_BYTES) {
      this.text = this.text.slice(-OUTPUT_TAIL_BYTES);
    }
  }

  get value(): string {
    return this.text.slice(-OUTPUT_TAIL_BYTES);
  }
}

/**
 * A service a `command` callback runs: the service runs for as long as the callback does, and
 * for as long as a command it started still runs. Each command the callback runs with `exec` or
 * `run` is a {@link ServiceProcess} of its own, so it leads a process group, is recorded with the
 * session's children and is stopped as a dev script is. The same surface as a `ServiceProcess`:
 * it emits `state` on every change and `exit` once.
 *
 * It exits with 0 when the callback returns, and with the code of the first command to fail
 * after it returned. A callback that throws has crashed it: the error is logged, the commands
 * still running are stopped, and it exits with the failing command's code (else 1). A stop ends
 * every command and lets none start; the callback is given up on when the grace period ends, and
 * what still runs is killed.
 */
export class CallbackProcess
  extends EventEmitter<ServiceProcessEvents>
  implements SupervisedProcess
{
  readonly name: string;
  private readonly opts: CallbackProcessOptions;
  private readonly graceMs: number;
  private readonly createProcess: (opts: ServiceProcessOptions) => SupervisedProcess;
  private readonly commands = new Set<SupervisedProcess>();
  private readonly aborter = new AbortController();
  private current: ProcessState = 'idle';
  private code: number | null = null;
  /** How the callback ended, once it has: `null` for a return, its error for a throw. */
  private outcome: { error: unknown } | null | undefined;
  /** The exit of the last command to end. */
  private last: ProcessExit | null = null;
  /**
   * The first command to fail after the callback had returned: its exit code, and what it was run
   * as.
   */
  private late: { exitCode: number; label: string } | null = null;
  /** The exit a kill, or the end of a stop's grace period, decided: reported once no command runs. */
  private forced: ProcessExit | null = null;
  private graceTimer: NodeJS.Timeout | null = null;
  private resolveExit!: (exit: ProcessExit) => void;
  private readonly exited = new Promise<ProcessExit>((resolve) => {
    this.resolveExit = resolve;
  });

  constructor(opts: CallbackProcessOptions) {
    super();
    this.name = opts.name;
    this.opts = opts;
    this.graceMs = opts.graceMs ?? SHUTDOWN_GRACE_MS;
    this.createProcess = opts.createProcess ?? ((o) => new ServiceProcess(o));
  }

  get state(): ProcessState {
    return this.current;
  }

  /** The pid of a command it runs now, which is also that command's group's id; `null` with none. */
  get pid(): number | null {
    return this.pids[0] ?? null;
  }

  /** The process group of each command it runs now. */
  get pids(): readonly number[] {
    return [...this.commands].flatMap((command) => command.pids);
  }

  /** The exit code by shell convention; `null` until it has exited. */
  get exitCode(): number | null {
    return this.code;
  }

  /** Calls the callback. Only the first call does anything. */
  start(): void {
    if (this.current !== 'idle') {
      return;
    }
    this.setState('starting');
    const io: CommandIo = {
      exec: (command, args = [], opts = {}) =>
        this.command([command, ...args].join(' '), opts, (env) => ({
          command: commandLine(command, args),
          env,
        })),
      run: (script, args = [], opts = {}) =>
        this.command(script, opts, (env) => {
          const spec = this.opts.script(script, args, env);
          return { command: commandLine(spec.cmd, spec.args), env: spec.env };
        }),
      log: (message) => {
        if (this.current === 'exited') {
          return;
        }
        for (const line of message.split('\n')) {
          this.status(line, false);
        }
      },
      signal: this.aborter.signal,
    };
    // Called now, inside a promise: a callback that throws at once is one that rejects.
    const running = new Promise<unknown>((resolve) => {
      resolve(this.opts.call(io));
    });
    this.setState('running');
    running.then(
      () => this.returned(null),
      (error: unknown) => this.returned({ error }),
    );
  }

  /**
   * Aborts the callback's `signal`, stops every command it runs and lets it start no other.
   * Resolves when it has exited: once the callback has ended and no command runs, or when the
   * grace period ends, with what still runs killed. Every call while it stops gets the same
   * promise.
   */
  stop(): Promise<ProcessExit> {
    if (this.current === 'idle') {
      return Promise.resolve({ code: null, signal: null });
    }
    if (this.current === 'starting' || this.current === 'running') {
      this.setState('stopping');
      this.aborter.abort();
      for (const command of this.commands) {
        void command.stop();
      }
      this.graceTimer = setTimeout(() => {
        this.graceTimer = null;
        this.force();
      }, this.graceMs);
      this.settle();
    }
    return this.exited;
  }

  /**
   * Kills every command it runs, a stop in its grace period included, and exits once they are
   * gone, whatever the callback does: at once with none running.
   */
  kill(): void {
    if (this.current === 'idle' || this.current === 'exited') {
      return;
    }
    if (this.current !== 'stopping') {
      this.setState('stopping');
    }
    this.aborter.abort();
    this.force();
  }

  /** Gives up on the callback: kills what runs, and exits as killed once nothing does. */
  private force(): void {
    this.forced = { code: null, signal: 'SIGKILL' };
    for (const command of this.commands) {
      command.kill();
    }
    this.settle();
  }

  /**
   * Runs one command as a process of its own, `label` being what its failure names it as.
   * Rejects without running it once a stop began or the process exited.
   */
  private command(
    label: string,
    opts: HookExecOptions,
    spec: (env: NodeJS.ProcessEnv) => { command: string; env: NodeJS.ProcessEnv },
  ): Promise<HookExecResult> {
    // Nothing starts once a stop began, the process exited, or the callback threw.
    if ((this.current !== 'starting' && this.current !== 'running') || this.outcome) {
      const why = this.current === 'stopping' ? 'being stopped' : 'no longer running';
      const refused = Promise.reject<HookExecResult>(new Error(`${this.name} is ${why}`));
      // Nobody may be waiting for it: a cleanup started in a `finally`, say.
      refused.catch(() => {});
      return refused;
    }
    const result = new Promise<HookExecResult>((resolve, reject) => {
      const stdout = new Tail();
      const stderr = new Tail();
      const { command, env } = spec({ ...this.opts.env, ...opts.env });
      const child = this.createProcess({
        name: this.name,
        command,
        cwd: path.resolve(this.opts.cwd, opts.cwd ?? '.'),
        env,
        onLine: (text, isError) => {
          (isError ? stderr : stdout).push(text);
          this.line(text, isError);
        },
        records: this.opts.records,
        graceMs: this.graceMs,
      });
      this.commands.add(child);
      child.on('exit', (exit) => {
        this.commands.delete(child);
        const exitCode = child.exitCode ?? 1;
        this.last = exit;
        if (this.outcome === null && exitCode !== 0) {
          this.late ??= { exitCode, label };
        }
        if (exitCode !== 0 && opts.reject !== false) {
          reject(new CommandExitError(label, exitCode));
        } else {
          resolve({ exitCode, stdout: stdout.value, stderr: stderr.value });
        }
        // After the callback has heard of it: what it does next decides how this ends.
        void Promise.resolve().then(() => this.settle());
      });
      child.start();
    });
    // The callback may not wait for it: its failure is then this process's exit, not an
    // unhandled rejection.
    result.catch(() => {});
    return result;
  }

  /**
   * The callback ended. One that threw has crashed the service: its error is logged now, and the
   * commands it left running are stopped.
   */
  private returned(outcome: { error: unknown } | null): void {
    this.outcome = outcome;
    if (outcome && (this.current === 'starting' || this.current === 'running')) {
      this.status(errorMessage(outcome.error), true);
      for (const command of this.commands) {
        void command.stop();
      }
    }
    this.settle();
  }

  /** Exits once no command runs and the callback has ended, or was given up on. */
  private settle(): void {
    if (this.current === 'exited' || this.commands.size > 0) {
      return;
    }
    if (this.forced) {
      this.finish(this.forced);
      return;
    }
    if (this.outcome === undefined) {
      return;
    }
    if (this.current === 'stopping') {
      // Ended by the stop, however the callback took it.
      this.finish(this.last ?? { code: null, signal: 'SIGTERM' });
      return;
    }
    if (this.outcome !== null) {
      const { error } = this.outcome;
      this.finish({ code: error instanceof CommandExitError ? error.exitCode : 1, signal: null });
      return;
    }
    // A command the callback didn't wait for, which outlived it, is how the service ended.
    if (this.late) {
      this.status(new CommandExitError(this.late.label, this.late.exitCode).message, true);
      this.finish({ code: this.late.exitCode, signal: null });
      return;
    }
    this.finish({ code: 0, signal: null });
  }

  /** Records the exit and settles `stop()` before any listener hears of it. */
  private finish(exit: ProcessExit): void {
    if (this.current === 'exited') {
      return;
    }
    if (this.graceTimer) {
      clearTimeout(this.graceTimer);
      this.graceTimer = null;
    }
    this.code = exitCodeOf({ exitCode: exit.code ?? undefined, signal: exit.signal ?? undefined });
    this.current = 'exited';
    this.resolveExit(exit);
    this.notify('state', 'exited');
    this.notify('exit', exit);
  }

  private setState(state: ProcessState): void {
    this.current = state;
    this.notify('state', state);
  }

  /** Emits to each listener in turn; one that throws doesn't keep the event from the rest. */
  private notify<K extends keyof ServiceProcessEvents>(
    event: K,
    ...args: ServiceProcessEvents[K]
  ): void {
    callEach(
      this.rawListeners(event) as ((...a: ServiceProcessEvents[K]) => void)[],
      this,
      ...args,
    );
  }

  /** Passes a command's line on; a throw from `onLine` doesn't reach the command's reader. */
  private line(text: string, isError: boolean): void {
    try {
      this.opts.onLine(text, isError);
    } catch {
      /* the caller's own fault; reading goes on */
    }
  }

  private status(text: string, isError: boolean): void {
    try {
      this.opts.onStatus(text, isError);
    } catch {
      /* the caller's own fault */
    }
  }
}
