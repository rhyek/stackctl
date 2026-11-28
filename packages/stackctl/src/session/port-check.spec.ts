import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { writeRunning } from '../running';
import { heldPortMessage, heldPortRefusal } from './port-check';

const unix = process.platform !== 'win32';
const tmpDirs: string[] = [];
const children: ChildProcess[] = [];

afterEach(() => {
  // Only the children these tests spawned, by their own group, and only while still unreaped.
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        process.kill(-child.pid!, 'SIGKILL');
      } catch {
        /* gone */
      }
    }
  }
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function tmpDir(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'stackctl-port-check-')));
  tmpDirs.push(dir);
  return dir;
}

/** A process listening on `host`, on a port the system picks, leading its own group. */
async function listener(host: string, cwd: string): Promise<{ child: ChildProcess; port: number }> {
  const code = `import net from 'node:net'; const s = net.createServer().listen(0, '${host}', () => console.log(s.address().port));`; // oxfmt-ignore
  const child = spawn(process.execPath, ['--input-type=module', '-e', code], {
    cwd,
    detached: true,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  children.push(child);
  const [chunk] = (await once(child.stdout!, 'data')) as [Buffer];
  return { child, port: Number(chunk.toString().trim()) };
}

/** A port nothing listened on a moment ago. */
async function deadPort(): Promise<number> {
  const server = net.createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as net.AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** Whether this machine can bind `::1`: not with IPv6 off. */
const hasIpv6Loopback = await new Promise<boolean>((resolve) => {
  const server = net.createServer();
  server.once('error', () => resolve(false));
  server.listen(0, '::1', () => server.close(() => resolve(true)));
});

const check = (port: number, root: string, own = new Map<string, number[]>()) =>
  heldPortRefusal({ service: 'api', port, root, profile: 'development', own: () => own });

describe('heldPortMessage', () => {
  test.runIf(unix)('names another program, its pid and how to find it, and the fix', () => {
    expect(heldPortMessage('api', 3001, { kind: 'other', pid: 4242 })).toBe(
      'port 3001 is already in use by another program (pid 4242). Free it (`lsof -nP -iTCP:3001 -sTCP:LISTEN` shows what holds it), or give api a different `port`, which takes a new session',
    );
    expect(heldPortMessage('api', 3001, { kind: 'other', pid: null })).toMatch(
      /^port 3001 is already in use by another program\. Free it/,
    );
  });

  test("names another profile's session, which needs ports of its own", () => {
    expect(heldPortMessage('api', 3001, { kind: 'profile', profile: 'test', pid: 7 })).toBe(
      "port 3001 is already in use by this project's test session (pid 7). Each profile's session needs its own ports: give api a different one in this profile's .env file, which takes a new session",
    );
  });
});

describe.runIf(unix)('heldPortRefusal', () => {
  test('is null for a port nothing listens on', async () => {
    expect(await check(await deadPort(), tmpDir())).toBeNull();
  });

  test.each(['127.0.0.1', ...(hasIpv6Loopback ? ['::1'] : [])])(
    'refuses a port another program holds on %s, naming its pid',
    async (host) => {
      const held = await listener(host, tmpDir());
      expect(await check(held.port, tmpDir())).toBe(
        heldPortMessage('api', held.port, { kind: 'other', pid: held.child.pid! }),
      );
    },
    10_000,
  );

  test("names this project's session of another profile when it holds the port", async () => {
    const root = tmpDir();
    const held = await listener('127.0.0.1', root);
    writeRunning(root, { port: 1, pid: held.child.pid! }, 'test');
    expect(await check(held.port, root)).toBe(
      heldPortMessage('api', held.port, { kind: 'profile', profile: 'test', pid: held.child.pid! }),
    );
  }, 10_000);

  test("names this session's own service when its process group holds the port", async () => {
    const held = await listener('127.0.0.1', tmpDir());
    const own = new Map([['web', [held.child.pid!]]]);
    expect(await check(held.port, tmpDir(), own)).toMatch(
      new RegExp(`^port ${String(held.port)} is already in use by web \\(pid ${String(held.child.pid)}\\), which runs in this session`), // oxfmt-ignore
    );
  }, 10_000);

  test('lets a holder on its way out go: a port freed within the moment it watches is no refusal', async () => {
    const held = await listener('127.0.0.1', tmpDir());
    setTimeout(() => process.kill(-held.child.pid!, 'SIGKILL'), 200);
    expect(await check(held.port, tmpDir())).toBeNull();
  }, 10_000);
});
