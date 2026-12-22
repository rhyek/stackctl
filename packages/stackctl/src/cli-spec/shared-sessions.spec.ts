import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'vitest';
import type { SessionStatus } from '../control-client';
import type { Running } from '../spawn';
import { cliEnv } from './env';
import { buildDir, cli, killOwned, own, packageDir, setUpCliWorkspace, start } from './harness';
import { testPort } from './ports';

/** Sessions several processes use at once: `detached`, `attachExisting`, `release()`, `--needs`. */
setUpCliWorkspace('shared-sessions');

const PORTS = { api: testPort('sharedApi'), admin: testPort('sharedAdmin'), landing: testPort('sharedLanding') }; // oxfmt-ignore
const SHARED = { detached: true, attachExisting: true };

/** A suite: starts or attaches to a stack, then does what it is told, a line at a time. */
const SUITE = `
import readline from 'node:readline';
const { startStack } = await import(process.argv[2]);
const say = (message) => console.log(JSON.stringify(message));
let stack;
try {
  stack = await startStack({ profile: 'test', ...JSON.parse(process.argv[3]) });
  const up = async (name) => (await fetch('http://localhost:' + JSON.parse(process.argv[4])[name])).ok;
  say({ ready: { pid: stack.pid, session: stack.session, services: stack.services, up: await Promise.all(stack.services.map(up)) } });
} catch (error) {
  say({ failed: error.message });
  process.exit(1);
}
readline.createInterface({ input: process.stdin }).on('line', async (line) => {
  if (line === 'return') process.stdin.destroy();
  else say({ did: line, ...(await stack[line]()) });
});
`;

interface Ready {
  pid: number;
  session: string;
  services: string[];
  up: boolean[];
}

describe('shared sessions', () => {
  let ws: string;
  let suiteFile: string;
  const record = () => path.join(ws, 'node_modules/.stackctl/profiles/test/running.json');
  const configFile = () => path.join(ws, 'stackctl.config.ts');
  const CONFIG = `import { defineConfig } from 'stackctl';
export default defineConfig({ serviceDefaults: { rootDir: 'packages' }, services: {
  api: { port: ${String(PORTS.api)}, healthcheck: '/' },
  admin: { port: ${String(PORTS.admin)}, healthcheck: '/', deps: ['api'] },
  landing: { port: ${String(PORTS.landing)}, healthcheck: '/', deps: ['api'] },
  broken: { healthcheck: 'http://127.0.0.1:9/', deps: ['api'] },
} });
`;

  beforeAll(() => {
    ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'stackctl-cli-shared-')));
    fs.writeFileSync(path.join(ws, 'package.json'), JSON.stringify({ name: 'sharedroot', type: 'module' })); // oxfmt-ignore
    fs.writeFileSync(path.join(ws, 'pnpm-workspace.yaml'), "packages:\n  - 'packages/*'\n");
    fs.writeFileSync(configFile(), CONFIG);
    const standIn = path.join(ws, 'node_modules', 'stackctl');
    fs.mkdirSync(standIn, { recursive: true });
    fs.symlinkSync(path.join(packageDir, 'package.json'), path.join(standIn, 'package.json'));
    fs.symlinkSync(buildDir, path.join(standIn, 'dist'));
    for (const name of ['api', 'admin', 'landing', 'broken']) {
      const dir = path.join(ws, 'packages', name);
      fs.mkdirSync(dir, { recursive: true });
      const dev = name === 'broken' ? 'exit 3' : 'node server.cjs';
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, scripts: { dev } }));
      // Slow enough to listen that a suite which doesn't wait for a dep finds it down.
      fs.writeFileSync(
        path.join(dir, 'server.cjs'),
        "setTimeout(() => require('http').createServer((q, s) => s.end(String(process.pid))).listen(process.env.PORT), 400)", // oxfmt-ignore
      );
    }
    suiteFile = path.join(ws, 'suite.mjs');
    fs.writeFileSync(suiteFile, SUITE);
  });
  afterAll(() => fs.rmSync(ws, { recursive: true, force: true }));

  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const until = async (done: () => boolean, ms = 15_000) => {
    const deadline = Date.now() + ms;
    while (!done() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return done();
  };

  /** Everything a test started: ended after it, whatever happened. */
  const helpers = new Set<Pick<Running, 'kill' | 'done'>>();
  const spawnTracked = (args: string[], env: Record<string, string> = {}): Running => {
    const child = start('node', args, {
      cwd: ws,
      env: { STACKCTL_STARTED_BY_AGENT: '0', ...env },
    });
    helpers.add(child);
    void child.done.then(() => helpers.delete(child));
    return child;
  };
  afterEach(async () => {
    for (const child of helpers) {
      child.kill('SIGKILL');
      await child.done;
    }
    const running = fs.existsSync(record())
      ? (JSON.parse(fs.readFileSync(record(), 'utf8')) as { pid: number })
      : null;
    if (running && !(await until(() => !alive(running.pid), 5000))) {
      const session = await own(running.pid);
      await start('node', [cli, '--profile', 'test', 'stop'], { cwd: ws }).done;
      if (session) {
        await killOwned(session);
      }
    }
    fs.writeFileSync(configFile(), CONFIG);
  });

  /** A running suite: what it has said, and what it is told. */
  function suite(options: object, env?: Record<string, string>) {
    const stackModule = pathToFileURL(path.join(buildDir, 'stack.js')).href;
    const args = [suiteFile, stackModule, JSON.stringify(options), JSON.stringify(PORTS)];
    // Its stdin stays open, which `start()`'s doesn't: it is told what to do on it.
    const child = spawn(process.execPath, args, {
      cwd: ws,
      env: cliEnv(env),
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    const done = once(child, 'exit').then(([code]) => ({ exitCode: code as number | null }));
    const helper = { kill: (signal?: NodeJS.Signals) => child.kill(signal), done: done as never };
    helpers.add(helper);
    void done.then(() => helpers.delete(helper));
    const said: { ready?: Ready; failed?: string; did?: string }[] = [];
    let pending = '';
    child.stdout.on('data', (chunk: Buffer) => {
      pending += chunk.toString();
      const lines = pending.split('\n');
      pending = lines.pop()!;
      lines.filter(Boolean).forEach((line) => said.push(JSON.parse(line) as (typeof said)[number]));
    });
    const next = async (key: 'ready' | 'failed' | 'did') => {
      await until(() => said.some((message) => key in message || 'failed' in message), 40_000);
      return said.find((message) => key in message) ?? said.at(-1) ?? {};
    };
    return {
      child,
      settled: async () => (await until(() => said.length > 0, 40_000), said[0]!),
      ready: async () => {
        const message = await next('ready');
        expect(message.ready, message.failed).toBeDefined();
        return message.ready!;
      },
      tell: async (line: 'release' | 'stop') => {
        child.stdin.write(`${line}\n`);
        expect(await next('did')).toMatchObject({ did: line });
      },
      kill: async () => {
        child.kill('SIGKILL');
        await done;
      },
      /** Nothing left for it to do: it exits on its own. */
      finish: async () => {
        child.stdin.write('return\n');
        return done;
      },
    };
  }

  const status = async (): Promise<SessionStatus | null> => {
    const { stdout } = await start('node', [cli, '--profile', 'test', 'status', '--json'], { cwd: ws }).done; // oxfmt-ignore
    return (JSON.parse(stdout) as { status: SessionStatus | null }).status;
  };
  const answer = async (name: keyof typeof PORTS) =>
    (await fetch(`http://localhost:${String(PORTS[name])}`)).text();

  test('suites that start at the same instant share one session, which outlives all but the last', async () => {
    const suites = [['admin'], ['landing'], ['admin'], ['api']].map((services) => suite({ services, ...SHARED })); // oxfmt-ignore
    const ready = await Promise.all(suites.map((s) => s.ready()));
    const pid = ready[0]!.pid;
    expect(ready.map((r) => r.pid)).toEqual([pid, pid, pid, pid]);
    expect(ready.filter((r) => r.session === 'started')).toHaveLength(1);
    // Every service it asked for, and their deps, answered as soon as its stack was ready.
    expect(ready.flatMap((r) => r.up)).not.toContain(false);
    expect((await status())!.users).toHaveLength(4);
    const api = await answer('api');

    // The starter first, killed.
    const starter = ready.findIndex((r) => r.session === 'started');
    await suites.splice(starter, 1)[0]!.kill();
    await suites.pop()!.finish();
    expect(await until(() => !alive(pid), 1500)).toBe(false);
    expect(await answer('api')).toBe(api);
    expect((await status())!.users).toHaveLength(2);

    // One leaves by exiting on its own: the connection doesn't keep it running.
    expect((await suites.pop()!.finish()).exitCode).toBe(0);
    await suites.pop()!.kill();
    expect(await until(() => !alive(pid))).toBe(true);
    expect(fs.existsSync(record())).toBe(false);
  }, 90_000);

  test('plain starts at the same instant: one works, the others are told of it', async () => {
    const suites = [1, 2, 3].map(() => suite({ services: ['admin'] }));
    const settled = await Promise.all(suites.map((s) => s.settled()));
    expect(settled.filter((m) => m.ready)).toHaveLength(1);
    const failed = settled.flatMap((m) => m.failed ?? []);
    expect(failed).toHaveLength(2);
    failed.forEach((why) => expect(why).toMatch(/already running \(pid \d+\)/));
  }, 60_000);

  test("a session a person started gets a suite's services, and outlives it", async () => {
    const session = spawnTracked([cli, '--profile', 'test', '--headless', '-s', 'api']);
    expect((await start('node', [cli, '--profile', 'test', 'wait'], { cwd: ws }).done).exitCode).toBe(0); // oxfmt-ignore
    const api = await answer('api');
    const one = suite({ services: ['admin'], ...SHARED });
    expect(await one.ready()).toMatchObject({ pid: session.pid, session: 'attached', services: ['api', 'admin'], up: [true, true] }); // oxfmt-ignore
    expect((await status())!.users).toMatchObject([{ pid: one.child.pid, by: { kind: 'sdk' } }]);
    await one.tell('release');
    expect(await status()).toMatchObject({ users: [], endsUnused: false, closing: false });
    expect(await answer('api')).toBe(api);
    session.kill('SIGTERM');
    await session.done;
  }, 60_000);

  test('release() leaves the session to its other users, and stops it when there are none', async () => {
    const first = suite({ services: ['api'] });
    const { pid } = await first.ready();
    const second = suite({ services: ['api'], attachExisting: true });
    expect(await second.ready()).toMatchObject({ pid, session: 'attached' });
    await first.tell('release');
    expect(alive(pid)).toBe(true);
    await second.tell('release');
    // Resolved once the session had exited.
    expect(alive(pid)).toBe(false);
  }, 60_000);

  test("a session that isn't detached ends with its starter, whoever else uses it", async () => {
    const first = suite({ services: ['api'], attachExisting: true });
    const { pid } = await first.ready();
    const second = suite({ services: ['api'], ...SHARED });
    await second.ready();
    await first.kill();
    expect(await until(() => !alive(pid))).toBe(true);
  }, 60_000);

  test('stop() closes the session for everyone', async () => {
    const first = suite({ services: ['api'], ...SHARED });
    const { pid } = await first.ready();
    const second = suite({ services: ['api'], ...SHARED });
    await second.ready();
    await second.tell('stop');
    expect(alive(pid)).toBe(false);
  }, 60_000);

  test('a suite whose service is broken fails alone', async () => {
    const good = suite({ services: ['admin'], ...SHARED });
    const { pid } = await good.ready();
    expect((await suite({ services: ['broken'], ...SHARED }).settled()).failed).toMatch(/broken stopped while starting/); // oxfmt-ignore
    // Nor does the broken service, still in the session, fail the next.
    const next = suite({ services: ['landing'], ...SHARED });
    expect(await next.ready()).toMatchObject({
      pid,
      services: ['api', 'landing'],
      up: [true, true],
    });
  }, 60_000);

  test('a detached session whose start fails leaves nothing running', async () => {
    const failed = suite({ services: ['broken'], ...SHARED });
    expect((await failed.settled()).failed).toMatch(/broken stopped while starting.*logs\.txt/);
    expect(await until(() => !fs.existsSync(record()))).toBe(true);
  }, 60_000);

  test('a starter killed while its detached session starts leaves nothing running', async () => {
    const killed = suite({ services: ['admin'], ...SHARED });
    expect(await until(() => fs.existsSync(record()))).toBe(true);
    const { pid } = JSON.parse(fs.readFileSync(record(), 'utf8')) as { pid: number };
    await killed.kill();
    expect(await until(() => !alive(pid))).toBe(true);
    expect(fs.existsSync(record())).toBe(false);
  }, 60_000);

  test('attaches to a session still in its start, and waits for it', async () => {
    const hook = 'beforeStart: () => new Promise((resolve) => setTimeout(resolve, 2500))';
    fs.writeFileSync(configFile(), CONFIG.replace('defineConfig({', `defineConfig({ session: { lifecycle: { ${hook} } },`)); // oxfmt-ignore
    const first = suite({ services: ['api'], ...SHARED });
    expect(await until(() => fs.existsSync(record()))).toBe(true);
    // Nothing but the wait itself keeps this one running.
    const second = suite({ services: ['admin'], ...SHARED });
    const [{ pid }, attached] = await Promise.all([first.ready(), second.ready()]);
    expect(attached).toMatchObject({ pid, session: 'attached', up: [true, true] });
  }, 60_000);

  test('a session ending as a suite starts is waited out, and replaced', async () => {
    const first = suite({ services: ['api'], ...SHARED });
    const { pid } = await first.ready();
    const [, second] = await Promise.all([first.kill(), suite({ services: ['api'], ...SHARED }).ready()]); // oxfmt-ignore
    expect(second.up).toEqual([true]);
    // Attached in time to keep it, or started its own once it was gone: never both.
    expect(alive(second.pid)).toBe(true);
    expect(second.pid === pid || !alive(pid)).toBe(true);
  }, 60_000);

  test('refuses a session started with another config for the services asked for', async () => {
    const first = suite({ services: ['api'], ...SHARED });
    const { pid } = await first.ready();
    fs.writeFileSync(configFile(), CONFIG.replace("healthcheck: '/', deps", "healthcheck: '/other', deps")); // oxfmt-ignore
    expect((await suite({ services: ['admin'], ...SHARED }).settled()).failed).toMatch(/started with another config: service admin changed since/); // oxfmt-ignore
    // `api` is as it was.
    expect((await suite({ services: ['api'], ...SHARED }).ready()).pid).toBe(pid);
  }, 60_000);

  test('an agent never replaces a session in use, as it would an idle one', async () => {
    const agent = { STACKCTL_STARTED_BY_AGENT: '1' };
    const using = suite({ services: ['api'] }, agent);
    const { pid } = await using.ready();
    const headless = spawnTracked([cli, '--profile', 'test', '--headless', '-s', 'landing'], agent);
    const refused = await headless.done;
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toMatch(/in use by sdk: node suite\.mjs/);
    expect(alive(pid)).toBe(true);
  }, 60_000);

  describe('exec --needs', () => {
    const FETCH = `fetch('http://localhost:${String(PORTS.admin)}').then((r) => process.exit(r.ok ? 7 : 1), () => process.exit(2))`; // oxfmt-ignore

    test("runs a command with its services up, and exits with the command's code", async () => {
      const run = spawnTracked([cli, '--profile', 'test', 'exec', '--needs', 'admin', 'api', '--', 'node', '-e', FETCH]); // oxfmt-ignore
      expect(await until(() => fs.existsSync(record()))).toBe(true);
      const { pid } = JSON.parse(fs.readFileSync(record(), 'utf8')) as { pid: number };
      const result = await run.done;
      expect(result.exitCode, result.stderr).toBe(7);
      expect(result.stdout).toBe('');
      expect(await until(() => !alive(pid))).toBe(true);
    }, 60_000);

    test('shares the session with a suite, killed or not', async () => {
      const js = suite({ services: ['landing'], ...SHARED });
      const { pid } = await js.ready();
      const idle = ['node', '-e', "console.log('go');setInterval(() => {}, 1e9)"];
      const wrapped = spawnTracked([cli, '--profile', 'test', 'exec', '--needs', 'admin', '--', ...idle]); // oxfmt-ignore
      let out = '';
      wrapped.stdout!.on('data', (chunk: Buffer) => (out += chunk.toString()));
      expect(await until(() => out.includes('go'), 30_000)).toBe(true);
      await js.kill();
      expect(await until(() => !alive(pid), 1000)).toBe(false);
      wrapped.kill('SIGTERM');
      await wrapped.done;
      expect(await until(() => !alive(pid))).toBe(true);
    }, 60_000);

    test('says why its services never came up, and runs nothing', async () => {
      const run = spawnTracked([cli, '--profile', 'test', 'exec', '--needs', 'broken', '--', 'echo', 'ran']); // oxfmt-ignore
      const result = await run.done;
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toMatch(/broken stopped while starting/);
      expect(result.stdout).toBe('');
    }, 60_000);
  });
});
