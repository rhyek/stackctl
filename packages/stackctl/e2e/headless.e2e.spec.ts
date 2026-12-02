/**
 * Sessions without the TUI: a headless run, `start --detach` and `stop`, `service` driving a
 * detached session, and a takeover with `--kill-others`.
 */
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { expect, test } from 'vitest';
import { isProcessAlive } from '../src/process-info';
import { PORTS, sessionRecord } from './fixture';
import { CliProcess, runCli, track, until } from './processes';
import { fixtureWorkspace } from './suite';

const ws = fixtureWorkspace();

/** Where each of `needles` first appears in `text`, in order; `-1` for one that doesn't. */
const positions = (text: string, needles: RegExp[]) => needles.map((needle) => text.search(needle));

test('headless with every service: the lines in order; SIGINT quits with exit 0', async () => {
  const session = await CliProcess.start(['--headless', '-s', 'api', '-s', 'web', '-s', 'worker'], {
    cwd: ws(),
  });
  await session.waitForOutput(
    new RegExp(String.raw`\[web\s*\] web listening on ${String(PORTS.web)}`),
  );
  await session.waitForOutput(/\[worker\s*\] worker listening on \d+/);

  // Two chains, each in order. Between them nothing is: web says it waits as soon as it is launched,
  // while api is started once the session's first `.env` read is done, which can come either side.
  const chains = [
    [
      /\[stackctl\] \[INFO\] profile development \(default\)/,
      /\[api\s*\] started/,
      new RegExp(String.raw`\[api\s*\] api listening on ${String(PORTS.api)}`),
    ],
    [
      /\[stackctl\] \[INFO\] profile development \(default\)/,
      /\[web\s*\] waiting for api\.\.\./,
      new RegExp(String.raw`\[api\s*\] api listening on ${String(PORTS.api)}`),
      /\[web\s*\] api ready, starting\.\.\./,
      /\[web\s*\] started/,
      new RegExp(String.raw`\[web\s*\] web listening on ${String(PORTS.web)}`),
    ],
  ];
  for (const chain of chains) {
    const order = positions(session.stdout, chain);
    expect(
      order.every((at) => at >= 0),
      session.stdout,
    ).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  }
  expect(session.stdout).toMatch(/\[worker\s*\] started/);

  session.child.kill('SIGINT');
  expect(await session.waitForExit()).toEqual({ code: 0, signal: null });
  expect(session.stdout).toMatch(/shutting down/);
  expect(sessionRecord(ws())).toBeNull();
});

/** The services of the session running in `ws`, as its status lists them. */
async function sessionServices(): Promise<string[]> {
  const record = sessionRecord(ws());
  expect(record).not.toBeNull();
  const response = await fetch(`http://127.0.0.1:${String(record!.port)}/query/status`);
  const status = (await response.json()) as { services: Record<string, string> | null };
  return Object.keys(status.services ?? {}).sort();
}

test('headless -t backend starts api and worker, not web', async () => {
  const session = await CliProcess.start(['--headless', '-t', 'backend'], { cwd: ws() });
  await session.waitForOutput(
    new RegExp(String.raw`\[api\s*\] api listening on ${String(PORTS.api)}`),
  );
  await session.waitForOutput(/\[worker\s*\] worker listening on \d+/);
  expect(await sessionServices()).toEqual(['api', 'worker']);
  expect(session.stdout).not.toMatch(/\[web\s*\] started/);
  session.child.kill('SIGINT');
  expect(await session.waitForExit()).toEqual({ code: 0, signal: null });
});

test('headless -t nope: exit 1, naming the tag', async () => {
  const result = await runCli(['--headless', '-t', 'nope'], { cwd: ws() });
  expect(result.exit).toEqual({ code: 1, signal: null });
  expect(result.stderr).toContain('No service has the tag: nope');
  expect(sessionRecord(ws())).toBeNull();
});

test('headless -s . from inside apps/api starts api', async () => {
  const session = await CliProcess.start(['--headless', '-s', '.'], {
    cwd: path.join(ws(), 'apps', 'api'),
  });
  await session.waitForOutput(
    new RegExp(String.raw`\[api\s*\] api listening on ${String(PORTS.api)}`),
  );
  expect(await sessionServices()).toEqual(['api']);
  session.child.kill('SIGINT');
  expect(await session.waitForExit()).toEqual({ code: 0, signal: null });
});

test('headless -s ./apps: exit 1, it is a directory, not a service', async () => {
  const result = await runCli(['--headless', '-s', './apps'], { cwd: ws() });
  expect(result.exit).toEqual({ code: 1, signal: null });
  expect(result.stderr).toContain('"./apps" is a directory, not a service');
  expect(sessionRecord(ws())).toBeNull();
});

test('start --detach in CI: the session outlives the command, and stop ends it', async () => {
  const ci = { CI: '1' };
  // If the test fails halfway, the detached session is still stopped.
  track({
    close: async () => {
      if (sessionRecord(ws(), 'test')) {
        await runCli(['stop'], { cwd: ws(), env: ci });
      }
    },
  });

  const start = await runCli(['start', '--detach', '-s', 'api'], { cwd: ws(), env: ci });
  expect(start.exit, start.stderr).toEqual({ code: 0, signal: null });
  const ready =
    /^test session ready: pid (\d+), control API on (\d+), log (\S+\/sessions\/\d+\/logs\.txt)$/m.exec(
      start.stdout,
    );
  expect(ready, start.stdout).not.toBeNull();
  const pid = Number(ready![1]);
  expect(sessionRecord(ws(), 'test')).toMatchObject({ pid, port: Number(ready![2]) });
  // The command is gone; its session isn't, and api answers.
  expect(isProcessAlive(pid)).toBe(true);
  const health = await fetch(`http://127.0.0.1:${String(PORTS.api)}/health`);
  expect(health.status).toBe(200);

  const stop = await runCli(['stop'], { cwd: ws(), env: ci });
  expect(stop.exit, stop.stderr).toEqual({ code: 0, signal: null });
  expect(stop.stdout).toContain(`stopped test session (pid ${String(pid)})`);
  await until(
    () => !isProcessAlive(pid),
    15_000,
    () => `the session (pid ${String(pid)}) still runs`,
  );
  expect(sessionRecord(ws(), 'test')).toBeNull();
});

test('start --detach refuses a service whose port another program holds on ::1, naming it', async () => {
  // The case that slips past a bind: on macOS api's server binds the wildcard address beside it,
  // and \`localhost\` reaches this one.
  const holder = net.createServer((socket) => socket.destroy());
  holder.listen(PORTS.api, '::1');
  const bound = await Promise.race([
    once(holder, 'listening').then(() => true),
    once(holder, 'error').then(() => false),
  ]);
  if (!bound) {
    return; // This machine can't bind `::1`.
  }
  track({ close: () => new Promise<void>((resolve) => holder.close(() => resolve())) });
  const ci = { CI: '1' };
  track({
    close: async () => {
      if (sessionRecord(ws(), 'test')) {
        await runCli(['stop'], { cwd: ws(), env: ci });
      }
    },
  });

  const start = await runCli(['start', '--detach', '-s', 'api'], { cwd: ws(), env: ci });
  expect(start.exit, start.stdout).toEqual({ code: 1, signal: null });
  expect(start.stderr).toContain(
    `api failed to start: port ${String(PORTS.api)} is already in use by another program (pid ${String(process.pid)}).`,
  );
  expect(servicePids('api')).toEqual([]);
});

/** The pids of `name`'s running dev processes, as the fixture server records them. */
const servicePids = (name: string) => {
  try {
    return fs
      .readdirSync(path.join(ws(), '.e2e-pids'))
      .filter((file) => file.startsWith(`${name}-`))
      .map((file) => Number(file.slice(name.length + 1)));
  } catch {
    return [];
  }
};

test.each([
  ['exec', 'a command'],
  ['run', 'its dev script'],
  ['unawaited', 'a command it does not wait for'],
])(
  'a service a `command` callback runs with %s (%s): started, restarted, stopped, and ended with the session',
  async (how) => {
    const env = { E2E_WORKER_CALLBACK: how };
    const session = await CliProcess.start(['--headless', '-s', 'worker'], { cwd: ws(), env });
    await session.waitForOutput(/\[worker\s*\] callback: session/);
    await session.waitForOutput(/\[worker\s*\] worker listening on \d+/);
    const [before] = servicePids('worker');
    expect(before).toBeDefined();

    const restart = await runCli(['service', 'restart', '-s', 'worker'], { cwd: ws(), env });
    expect(restart.exit, restart.stderr).toEqual({ code: 0, signal: null });
    await session.waitForOutput(/\[worker\s*\] callback: restart/);
    await until(
      () => {
        const pids = servicePids('worker');
        return pids.length === 1 && pids[0] !== before;
      },
      10_000,
      () =>
        `worker's processes: ${servicePids('worker').join(', ')}, before the restart ${String(before)}`,
    );
    expect(isProcessAlive(before!)).toBe(false);

    // A stop reaches the server as SIGTERM, which it exits on: well inside the 10 s after which
    // a process that is still running would be killed.
    const [running] = servicePids('worker');
    const asked = Date.now();
    const stop = await runCli(['service', 'stop', '-s', 'worker'], { cwd: ws(), env });
    expect(stop.exit, stop.stderr).toEqual({ code: 0, signal: null });
    await until(
      () => servicePids('worker').length === 0,
      5_000,
      () => `worker still runs: ${servicePids('worker').join(', ')}`,
    );
    expect(Date.now() - asked).toBeLessThan(5_000);
    expect(isProcessAlive(running!)).toBe(false);

    // And so does the session quitting.
    const start = await runCli(['service', 'start', '-s', 'worker'], { cwd: ws(), env });
    expect(start.exit, start.stderr).toEqual({ code: 0, signal: null });
    await until(
      () => servicePids('worker').length === 1,
      10_000,
      () => 'worker never started again',
    );
    session.child.kill('SIGINT');
    expect(await session.waitForExit()).toEqual({ code: 0, signal: null });
    expect(servicePids('worker')).toEqual([]);
  },
);

test('service restart, start and stop drive the detached session; with none they fail', async () => {
  const ci = { CI: '1' };
  track({
    close: async () => {
      if (sessionRecord(ws(), 'test')) {
        await runCli(['stop'], { cwd: ws(), env: ci });
      }
    },
  });
  const start = await runCli(['start', '--detach', '-s', 'api'], { cwd: ws(), env: ci });
  expect(start.exit, start.stderr).toEqual({ code: 0, signal: null });
  const [apiBefore] = servicePids('api');
  expect(apiBefore).toBeDefined();

  // A new api process, and the command returns only once it answers its healthcheck.
  const restart = await runCli(['service', 'restart', '-s', 'api'], { cwd: ws(), env: ci });
  expect(restart.exit, restart.stderr).toEqual({ code: 0, signal: null });
  expect(restart.stdout).toContain('restarting api');
  expect(servicePids('api')).not.toContain(apiBefore);
  expect((await fetch(`http://127.0.0.1:${String(PORTS.api)}/health`)).status).toBe(200);

  // worker wasn't picked: start adds it.
  const add = await runCli(['service', 'start', '-s', 'worker'], { cwd: ws(), env: ci });
  expect(add.exit, add.stderr).toEqual({ code: 0, signal: null });
  expect(add.stdout).toContain('started worker');
  expect(servicePids('worker')).toHaveLength(1);

  const halt = await runCli(['service', 'stop', '-s', 'worker', '-s', 'web'], {
    cwd: ws(),
    env: ci,
  });
  expect(halt.exit, halt.stderr).toEqual({ code: 0, signal: null });
  expect(halt.stdout).toContain('stopped worker\nweb is already stopped');
  await until(
    () => servicePids('worker').length === 0,
    15_000,
    () => 'worker still runs',
  );

  const unknown = await runCli(['service', 'restart', '-s', 'ghost'], { cwd: ws(), env: ci });
  expect(unknown.exit?.code).toBe(1);
  expect(unknown.stderr).toContain(
    '"ghost" is neither a service nor a directory in this workspace',
  );

  expect((await runCli(['stop'], { cwd: ws(), env: ci })).exit?.code).toBe(0);
  const none = await runCli(['service', 'restart', '-s', 'api'], { cwd: ws(), env: ci });
  expect(none.exit?.code).toBe(1);
  expect(none.stderr).toContain('No test stackctl session is running');
});

test('--kill-others takes over: the running session quits with exit 0, the new one runs until stop', async () => {
  const a = await CliProcess.start(['--headless', '-s', 'api'], { cwd: ws() });
  await a.waitForOutput(new RegExp(String.raw`\[api\s*\] api listening on ${String(PORTS.api)}`));
  expect(sessionRecord(ws())?.pid).toBe(a.owned.pid);

  const b = await CliProcess.start(['--headless', '-s', 'api', '--kill-others'], { cwd: ws() });
  expect(await a.waitForExit()).toEqual({ code: 0, signal: null });
  expect(a.stdout).toMatch(/\[control \] \[INFO\] quit/);
  await b.waitForOutput(new RegExp(String.raw`\[api\s*\] api listening on ${String(PORTS.api)}`));
  expect(b.stdout).toContain('closing previous session');
  expect(sessionRecord(ws())?.pid).toBe(b.owned.pid);

  const stop = await runCli(['stop'], { cwd: ws() });
  expect(stop.exit, stop.stderr).toEqual({ code: 0, signal: null });
  expect(await b.waitForExit()).toEqual({ code: 0, signal: null });
});
