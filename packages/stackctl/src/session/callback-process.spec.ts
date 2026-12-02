import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { HookExecResult } from '../hook-exec';
import {
  CallbackProcess,
  type CommandIo,
  CommandExitError,
  OUTPUT_TAIL_BYTES,
} from './callback-process';
import {
  ChildRecords,
  type ProcessExit,
  type ProcessState,
  type ServiceProcessEvents,
  type ServiceProcessOptions,
  type SupervisedProcess,
} from './service-process';

let nextPid = 700_000;

/** A command that runs only in the test: it exits when the test says so, or when killed. */
class StubCommand extends EventEmitter<ServiceProcessEvents> implements SupervisedProcess {
  state: ProcessState = 'idle';
  pid: number | null = null;
  exitCode: number | null = null;
  stops = 0;
  kills = 0;
  /** A kill takes effect only when the test says so, as a real process's exit follows its signal. */
  lingers = false;
  constructor(readonly opts: ServiceProcessOptions) {
    super();
  }
  get pids(): number[] {
    return this.pid === null || this.state === 'exited' ? [] : [this.pid];
  }
  start(): void {
    this.pid = nextPid++;
    this.state = 'running';
  }
  stop(): Promise<ProcessExit> {
    this.stops++;
    return new Promise(() => {});
  }
  kill(): void {
    this.kills++;
    if (!this.lingers) {
      this.exit({ code: null, signal: 'SIGKILL' });
    }
  }
  line(text: string, isError = false): void {
    this.opts.onLine(text, isError);
  }
  exit(exit: ProcessExit): void {
    if (this.state === 'exited') {
      return;
    }
    this.exitCode =
      exit.code ?? (exit.signal === 'SIGKILL' ? 137 : exit.signal === 'SIGTERM' ? 143 : 1);
    this.state = 'exited';
    this.emit('exit', exit);
  }
}

const GRACE_MS = 1_000;

/** A callback process over stub commands, with what it reported. */
function make(call: (io: CommandIo) => unknown) {
  const commands: StubCommand[] = [];
  const lines: { text: string; isError: boolean }[] = [];
  const status: { text: string; isError: boolean }[] = [];
  const states: ProcessState[] = [];
  const exits: ProcessExit[] = [];
  const proc = new CallbackProcess({
    name: 'api',
    cwd: '/work/apps/api',
    env: { PORT: '21001' },
    call,
    script: (script, args, env) => ({
      cmd: '/bin/sh',
      args: ['-c', `script:${script}`, 'sh', ...args],
      env: { ...env, npm_lifecycle_event: script },
    }),
    onLine: (text, isError) => lines.push({ text, isError }),
    onStatus: (text, isError) => status.push({ text, isError }),
    records: new ChildRecords('/nowhere'),
    graceMs: GRACE_MS,
    createProcess: (opts) => {
      const command = new StubCommand(opts);
      commands.push(command);
      return command;
    },
  });
  proc.on('state', (state) => states.push(state));
  proc.on('exit', (exit) => exits.push(exit));
  return { proc, commands, lines, status, states, exits };
}

/** Lets the callback's promise chain run. */
const settle = async () => {
  for (let i = 0; i < 10; i++) {
    await Promise.resolve();
  }
};

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('CallbackProcess', () => {
  test('runs once the callback is called, and exits with 0 when it returns', async () => {
    let finish!: () => void;
    const p = make(() => new Promise<void>((resolve) => (finish = resolve)));
    expect(p.proc.state).toBe('idle');
    p.proc.start();
    expect(p.proc.state).toBe('running');
    finish();
    await settle();
    expect(p.states).toEqual(['starting', 'running', 'exited']);
    expect(p.exits).toEqual([{ code: 0, signal: null }]);
    expect(p.proc.exitCode).toBe(0);
    expect(p.status).toEqual([]);
  });

  test('exec runs the command as a process of its own, in the directory, with the environment', async () => {
    const p = make(({ exec }) => exec('docker', ['compose', 'run', 'api web']));
    p.proc.start();
    expect(p.commands).toHaveLength(1);
    expect(p.commands[0]!.opts).toMatchObject({
      name: 'api',
      command: "docker compose run 'api web'",
      cwd: '/work/apps/api',
      env: { PORT: '21001' },
    });
    expect(p.commands[0]!.state).toBe('running');
  });

  test("exec's cwd resolves against the directory, and its env merges over the environment", async () => {
    const p = make(({ exec }) => exec('node', ['x.js'], { cwd: 'tools', env: { DEBUG: '1' } }));
    p.proc.start();
    expect(p.commands[0]!.opts).toMatchObject({
      cwd: '/work/apps/api/tools',
      env: { PORT: '21001', DEBUG: '1' },
    });
  });

  test('run runs one of the scripts, as the script runner lays it out', async () => {
    const p = make(({ run }) => run('dev', ['--inspect']));
    p.proc.start();
    expect(p.commands[0]!.opts).toMatchObject({
      command: '/bin/sh -c script:dev sh --inspect',
      cwd: '/work/apps/api',
      env: { PORT: '21001', npm_lifecycle_event: 'dev' },
    });
  });

  test("a command's output is the process's, and its pid the process's", async () => {
    const p = make(({ exec }) => exec('node', ['server.js']));
    expect(p.proc.pid).toBeNull();
    p.proc.start();
    p.commands[0]!.line('listening');
    p.commands[0]!.line('warn', true);
    expect(p.lines).toEqual([
      { text: 'listening', isError: false },
      { text: 'warn', isError: true },
    ]);
    expect(p.proc.pid).toBe(p.commands[0]!.pid);
    expect(p.proc.pids).toEqual([p.commands[0]!.pid]);
  });

  test('exec resolves with the exit code and what the command printed', async () => {
    let result: HookExecResult | undefined;
    const p = make(async ({ exec }) => {
      result = await exec('node', ['x.js']);
    });
    p.proc.start();
    p.commands[0]!.line('one');
    p.commands[0]!.line('oops', true);
    p.commands[0]!.line('two');
    p.commands[0]!.exit({ code: 0, signal: null });
    await settle();
    expect(result).toEqual({ exitCode: 0, stdout: 'one\ntwo', stderr: 'oops' });
    expect(p.exits).toEqual([{ code: 0, signal: null }]);
  });

  test('exec keeps only the last 64 KiB of each stream', async () => {
    let result: HookExecResult | undefined;
    const p = make(async ({ exec }) => {
      result = await exec('node', ['x.js']);
    });
    p.proc.start();
    const line = 'x'.repeat(1023);
    for (let i = 0; i < 100; i++) {
      p.commands[0]!.line(line);
    }
    p.commands[0]!.line('last');
    p.commands[0]!.exit({ code: 0, signal: null });
    await settle();
    expect(OUTPUT_TAIL_BYTES).toBe(64 * 1024);
    expect(result!.stdout.length).toBeLessThanOrEqual(OUTPUT_TAIL_BYTES);
    expect(result!.stdout.length).toBeGreaterThan(OUTPUT_TAIL_BYTES - 1024);
    expect(result!.stdout.endsWith('\nlast')).toBe(true);
  });

  test('a command that fails rejects, and unhandled it crashes the process with its code', async () => {
    const p = make(({ exec }) => exec('docker', ['compose', 'run', 'api']));
    p.proc.start();
    p.commands[0]!.exit({ code: 3, signal: null });
    await settle();
    expect(p.exits).toEqual([{ code: 3, signal: null }]);
    expect(p.proc.exitCode).toBe(3);
    expect(p.status).toEqual([
      { text: '`docker compose run api` exited with code 3', isError: true },
    ]);
  });

  test('the rejection is a CommandExitError carrying the exit code', async () => {
    let caught: unknown;
    const p = make(async ({ exec }) => {
      try {
        await exec('false');
      } catch (err) {
        caught = err;
      }
    });
    p.proc.start();
    p.commands[0]!.exit({ code: null, signal: 'SIGKILL' });
    await settle();
    expect(caught).toBeInstanceOf(CommandExitError);
    expect((caught as CommandExitError).exitCode).toBe(137);
    // The callback handled it and returned: the service exited by itself.
    expect(p.exits).toEqual([{ code: 0, signal: null }]);
  });

  test('`reject: false` gives the result of a failing command instead', async () => {
    let result: HookExecResult | undefined;
    const p = make(async ({ exec }) => {
      result = await exec('docker', ['rm', '-f', 'api'], { reject: false });
    });
    p.proc.start();
    p.commands[0]!.exit({ code: 1, signal: null });
    await settle();
    expect(result).toEqual({ exitCode: 1, stdout: '', stderr: '' });
    expect(p.exits).toEqual([{ code: 0, signal: null }]);
  });

  test('a callback that throws before running anything crashes with code 1 and its message', async () => {
    const p = make(() => {
      throw new Error('no image built');
    });
    p.proc.start();
    await settle();
    expect(p.states).toEqual(['starting', 'running', 'exited']);
    expect(p.exits).toEqual([{ code: 1, signal: null }]);
    expect(p.status).toEqual([{ text: 'no image built', isError: true }]);
  });

  test('a command the callback did not wait for keeps the process running, and gives it its exit', async () => {
    const p = make(({ exec }) => {
      void exec('node', ['server.js']);
    });
    p.proc.start();
    await settle();
    expect(p.proc.state).toBe('running');
    p.commands[0]!.exit({ code: 2, signal: null });
    await settle();
    expect(p.exits).toEqual([{ code: 2, signal: null }]);
    expect(p.status).toEqual([{ text: '`node server.js` exited with code 2', isError: true }]);
  });

  test('log writes status lines, one per line of the message', async () => {
    const p = make(({ log }) => {
      log('building\nstarting');
      return new Promise(() => {});
    });
    p.proc.start();
    expect(p.status).toEqual([
      { text: 'building', isError: false },
      { text: 'starting', isError: false },
    ]);
  });

  test('stop aborts the signal and stops the command; the process exits once both have ended', async () => {
    let aborted = false;
    const p = make(async ({ exec, signal }) => {
      signal.addEventListener('abort', () => (aborted = true));
      await exec('node', ['server.js']);
    });
    p.proc.start();
    const stopped = p.proc.stop();
    expect(aborted).toBe(true);
    expect(p.proc.state).toBe('stopping');
    expect(p.commands[0]!.stops).toBe(1);
    expect(p.exits).toEqual([]);
    p.commands[0]!.exit({ code: null, signal: 'SIGTERM' });
    await expect(stopped).resolves.toEqual({ code: null, signal: 'SIGTERM' });
    expect(p.exits).toEqual([{ code: null, signal: 'SIGTERM' }]);
    expect(p.proc.exitCode).toBe(143);
    // Ended by the stop: not a crash.
    expect(p.status).toEqual([]);
  });

  test('once a stop began, exec rejects without running anything', async () => {
    let second: unknown;
    const p = make(async ({ exec }) => {
      try {
        await exec('node', ['server.js']);
      } catch {
        /* swallowed, as a careless callback might */
      }
      second = await exec('node', ['server.js']).catch((err: unknown) => err);
    });
    p.proc.start();
    const stopped = p.proc.stop();
    p.commands[0]!.exit({ code: null, signal: 'SIGTERM' });
    await stopped;
    expect(p.commands).toHaveLength(1);
    expect(second).toBeInstanceOf(Error);
    expect((second as Error).message).toBe('api is being stopped');
    expect(p.proc.state).toBe('exited');
  });

  test('a callback that never returns is given up on when the grace period ends', async () => {
    const p = make(() => new Promise(() => {}));
    p.proc.start();
    const stopped = p.proc.stop();
    await vi.advanceTimersByTimeAsync(GRACE_MS - 1);
    expect(p.exits).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await expect(stopped).resolves.toEqual({ code: null, signal: 'SIGKILL' });
    expect(p.proc.state).toBe('exited');
  });

  test('at the end of the grace period, a command still running is killed', async () => {
    const p = make(({ exec }) => exec('node', ['server.js']));
    p.proc.start();
    void p.proc.stop();
    await vi.advanceTimersByTimeAsync(GRACE_MS);
    expect(p.commands[0]!.kills).toBe(1);
    expect(p.proc.state).toBe('exited');
  });

  test('once it has exited, its exec rejects and its log writes nothing', async () => {
    let io!: CommandIo;
    const p = make((given) => {
      io = given;
    });
    p.proc.start();
    await settle();
    expect(p.proc.state).toBe('exited');
    await expect(io.exec('node', ['late.js'])).rejects.toThrow('api is no longer running');
    await expect(io.run('dev')).rejects.toThrow('api is no longer running');
    io.log('late');
    expect(p.commands).toHaveLength(0);
    expect(p.status).toEqual([]);
  });

  test('commands run at once are all its groups, and a stop stops each', async () => {
    const p = make(({ exec }) => Promise.all([exec('node', ['a.js']), exec('node', ['b.js'])]));
    p.proc.start();
    expect(p.proc.pids).toEqual([p.commands[0]!.pid, p.commands[1]!.pid]);
    const stopped = p.proc.stop();
    expect(p.commands.map((c) => c.stops)).toEqual([1, 1]);
    p.commands[0]!.exit({ code: null, signal: 'SIGTERM' });
    await settle();
    expect(p.exits).toEqual([]);
    expect(p.proc.pids).toEqual([p.commands[1]!.pid]);
    p.commands[1]!.exit({ code: null, signal: 'SIGTERM' });
    await stopped;
    expect(p.proc.state).toBe('exited');
  });

  test('kill kills every command and exits at once', async () => {
    const p = make(({ exec }) => Promise.all([exec('node', ['a.js']), exec('node', ['b.js'])]));
    p.proc.start();
    p.proc.kill();
    expect(p.commands.map((c) => c.kills)).toEqual([1, 1]);
    expect(p.exits).toEqual([{ code: null, signal: 'SIGKILL' }]);
    expect(p.proc.exitCode).toBe(137);
    await settle();
    expect(p.status).toEqual([]);
  });

  test('stop and kill before start do nothing, and a second start does nothing', async () => {
    let calls = 0;
    const p = make(() => {
      calls++;
      return new Promise(() => {});
    });
    await expect(p.proc.stop()).resolves.toEqual({ code: null, signal: null });
    p.proc.kill();
    expect(p.proc.state).toBe('idle');
    p.proc.start();
    p.proc.start();
    expect(calls).toBe(1);
  });

  test('an exec nobody waits for, refused once a stop began, is no unhandled rejection', async () => {
    vi.useRealTimers();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      const p = make(async ({ exec }) => {
        try {
          await exec('node', ['server.js']);
        } finally {
          // Cleanup started and not waited for, as a `finally` or an abort listener might.
          void exec('docker', ['stop', 'api']);
        }
      });
      p.proc.start();
      const stopped = p.proc.stop();
      p.commands[0]!.exit({ code: null, signal: 'SIGTERM' });
      await stopped;
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
      expect(p.commands).toHaveLength(1);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  test('a callback that throws while another command runs says so at once, and ends that command', async () => {
    const p = make(({ exec }) => Promise.all([exec('node', ['server.js']), exec('false')]));
    p.proc.start();
    p.commands[1]!.exit({ code: 3, signal: null });
    await settle();
    expect(p.status).toEqual([{ text: '`false` exited with code 3', isError: true }]);
    expect(p.commands[0]!.stops).toBe(1);
    expect(p.exits).toEqual([]);
    p.commands[0]!.exit({ code: null, signal: 'SIGTERM' });
    await settle();
    expect(p.exits).toEqual([{ code: 3, signal: null }]);
    expect(p.status).toHaveLength(1);
  });

  test('at the end of the grace period it exits once the commands it killed are gone', async () => {
    const p = make(({ exec }) => exec('node', ['server.js']));
    p.proc.start();
    p.commands[0]!.lingers = true;
    const stopped = p.proc.stop();
    await vi.advanceTimersByTimeAsync(GRACE_MS);
    expect(p.commands[0]!.kills).toBe(1);
    expect(p.proc.state).toBe('stopping');
    expect(p.proc.pids).toEqual([p.commands[0]!.pid]);
    p.commands[0]!.exit({ code: null, signal: 'SIGKILL' });
    await expect(stopped).resolves.toEqual({ code: null, signal: 'SIGKILL' });
    expect(p.proc.pids).toEqual([]);
  });

  test('a kill exits once the commands it killed are gone', async () => {
    const p = make(({ exec }) => exec('node', ['server.js']));
    p.proc.start();
    p.commands[0]!.lingers = true;
    p.proc.kill();
    expect(p.proc.state).toBe('stopping');
    p.commands[0]!.exit({ code: null, signal: 'SIGKILL' });
    await settle();
    expect(p.exits).toEqual([{ code: null, signal: 'SIGKILL' }]);
  });

  test('of the commands that outlive the callback, the first to fail gives the exit code', async () => {
    const p = make(({ exec }) => {
      void exec('node', ['a.js']);
      void exec('node', ['b.js']);
    });
    p.proc.start();
    await settle();
    p.commands[0]!.exit({ code: 3, signal: null });
    await settle();
    p.commands[1]!.exit({ code: 0, signal: null });
    await settle();
    expect(p.exits).toEqual([{ code: 3, signal: null }]);
    expect(p.status).toEqual([{ text: '`node a.js` exited with code 3', isError: true }]);
  });

  test('a stop stops a command the callback did not wait for, once the callback has returned', async () => {
    const p = make(({ exec }) => {
      void exec('node', ['server.js']);
    });
    p.proc.start();
    await settle();
    expect(p.proc.state).toBe('running');
    const stopped = p.proc.stop();
    expect(p.commands[0]!.stops).toBe(1);
    expect(p.exits).toEqual([]);
    p.commands[0]!.exit({ code: null, signal: 'SIGTERM' });
    await expect(stopped).resolves.toEqual({ code: null, signal: 'SIGTERM' });
    expect(p.status).toEqual([]);
  });
});
