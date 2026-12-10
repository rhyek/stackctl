import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, expect, test, vi } from 'vitest';
import WebSocket from 'ws';
import { testPort } from '../cli-spec/ports';
import { LogStore } from '../session/log-store';
import type { Session, SessionSnapshot } from '../session/session';
import { CLOSE } from './protocol';
import { type WebuiServer, startWebuiServer } from './server';

const PORT = testPort('specWebui');
const ORIGIN = `http://localhost:${String(PORT)}`;

let dir: string;
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stackctl-webui-server-'));
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

function snapshot(phase: SessionSnapshot['phase']): SessionSnapshot {
  return {
    phase,
    services: [
      {
        name: 'api',
        state: 'running',
        exitCode: null,
        ready: true,
        hasHealthcheck: false,
        waitsFor: [],
        links: [],
      },
    ],
    infra: [],
    workspaceLinks: [],
    logFile: 'logs.txt',
    workspace: { name: 'example', branch: 'main' },
  };
}

let files = 0;

/** A session double over a real log: what a tab's run screen reads and calls. */
function fakeSession() {
  const listeners = new Set<() => void>();
  let phase: SessionSnapshot['phase'] = 'running';
  let current = snapshot(phase);
  let resolveClosed!: (code: number) => void;
  const logs = new LogStore({ logFile: path.join(dir, `logs-${String(files++)}.txt`) });
  cleanups.push(() => logs.close());
  logs.addLabels(['api']);
  logs.append({
    service: 'api',
    text: 'listening on 3001',
    isError: false,
    at: Date.now(),
    ts: '2026-09-06 08:00:00',
    showTs: false,
    label: { name: 'api' },
    filterKey: 'api',
  });
  const fake = {
    logs,
    commands: {},
    hardKilled: false,
    closed: new Promise<number>((resolve) => (resolveClosed = resolve)),
    getSnapshot: () => current,
    subscribe: (fn: () => void) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    start: vi.fn(() => Promise.resolve()),
    requestQuit: vi.fn(() => Promise.resolve()),
    shutdown: vi.fn(() => Promise.resolve()),
    systemLog: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
  };
  return {
    session: fake as unknown as Session,
    fake,
    phase: () => phase,
    close: (code: number) => {
      phase = 'stopping';
      current = snapshot(phase);
      listeners.forEach((fn) => fn());
      resolveClosed(code);
    },
  };
}

async function start(
  session: Session,
  opts: { allowedOrigins?: string[]; domains?: string[]; heartbeatMs?: number } = {},
): Promise<WebuiServer> {
  const server = await startWebuiServer({
    port: PORT,
    session,
    allowedOrigins: opts.allowedOrigins ?? [],
    domains: opts.domains ?? [],
    ...(opts.heartbeatMs === undefined ? {} : { heartbeatMs: opts.heartbeatMs }),
  });
  cleanups.push(() => server.close());
  return server;
}

function get(pathname: string, host = `localhost:${String(PORT)}`) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>(
    (resolve, reject) => {
      const req = http.get(
        { host: '127.0.0.1', port: PORT, path: pathname, headers: { host } },
        (res) => {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (chunk: string) => (body += chunk));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
        },
      );
      req.on('error', reject);
    },
  );
}

/** A browser tab's socket: the output it received, as text, and how it was closed. */
function connect(origin = ORIGIN) {
  const ws = new WebSocket(`ws://127.0.0.1:${String(PORT)}/socket`, {
    headers: { host: `localhost:${String(PORT)}` },
    origin,
  });
  cleanups.push(() => ws.terminate());
  const tab = { output: '', texts: [] as string[], ws };
  ws.on('message', (data, isBinary) => {
    const text = Buffer.from(data as Buffer).toString('utf8');
    if (isBinary) {
      tab.output += text;
    } else {
      tab.texts.push(text);
    }
  });
  const closed = new Promise<{ code: number; reason: string }>((resolve) =>
    ws.once('close', (code, reason) => resolve({ code, reason: String(reason) })),
  );
  const opened = new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
    ws.once('unexpected-response', (_req, res) =>
      reject(new Error(`HTTP ${String(res.statusCode)}`)),
    );
  });
  return { tab, opened, closed, send: (message: unknown) => ws.send(JSON.stringify(message)) };
}

const settle = (ms = 150) => new Promise((resolve) => setTimeout(resolve, ms));
const until = (check: () => void) => vi.waitFor(check, { timeout: 3000, interval: 20 });

test('serves the page, with the frame-ancestors policy', async () => {
  const t = fakeSession();
  await start(t.session, { allowedOrigins: ['https://console.example.dev'] });
  const page = await get('/');
  expect(page.status).toBe(200);
  expect(page.headers['content-type']).toMatch(/^text\/html/);
  expect(page.headers['content-security-policy']).toBe(
    "frame-ancestors 'self' https://console.example.dev",
  );
  expect(page.body).toContain('assets/xterm.mjs');
});

test("serves xterm.js's files from the allowlist only", async () => {
  const t = fakeSession();
  await start(t.session);
  const script = await get('/assets/xterm.mjs');
  expect(script.status).toBe(200);
  expect(script.headers['content-type']).toMatch(/javascript/);
  expect((await get('/assets/xterm.css')).headers['content-type']).toMatch(/^text\/css/);
  expect((await get('/assets/../../package.json')).status).toBe(404);
  expect((await get('/assets/nothing.js')).status).toBe(404);
  expect((await get('/elsewhere')).status).toBe(404);
});

test('refuses a Host it does not know with 421', async () => {
  const t = fakeSession();
  await start(t.session, { domains: ['example.dev'] });
  expect((await get('/', 'evil.test')).status).toBe(421);
  expect((await get('/', 'stackctl.example.dev')).status).toBe(200);
});

/** Sends `request` as written, and resolves with the status line of the answer. */
function raw(request: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(PORT, '127.0.0.1');
    cleanups.push(() => socket.destroy());
    socket.once('data', (chunk: Buffer) => resolve(chunk.toString('utf8').split('\r\n')[0]!));
    socket.once('error', reject);
    socket.write(request);
  });
}

test.each([
  ['a page', 'GET //[ HTTP/1.1\r\nHost: localhost\r\n\r\n'],
  [
    'a socket',
    'GET //[ HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n',
  ],
])(
  'a request for %s at a target that is no URL is not found, and the web UI serves on',
  async (_what, request) => {
    const t = fakeSession();
    await start(t.session);
    expect(await raw(request)).toBe('HTTP/1.1 404 Not Found');
    expect((await get('/')).status).toBe(200);
  },
);

test("refuses a socket from another page's origin, telling the page why", async () => {
  const t = fakeSession();
  await start(t.session);
  const other = connect('https://evil.test');
  await other.opened;
  other.send({ type: 'resize', cols: 100, rows: 20 });
  const { code, reason } = await other.closed;
  expect(code).toBe(CLOSE.wrongOrigin);
  expect(reason).toContain('https://evil.test');
  expect(other.tab.output).toBe('');
});

test('a socket renders the run screen once it says its size', async () => {
  const t = fakeSession();
  await start(t.session);
  const a = connect();
  await a.opened;
  await settle(50);
  expect(a.tab.output).toBe('');
  a.send({ type: 'resize', cols: 100, rows: 20 });
  await until(() => expect(a.tab.output).toContain('listening on 3001'));
});

test('each socket renders at its own size', async () => {
  const t = fakeSession();
  await start(t.session);
  const narrow = connect();
  const wide = connect();
  await Promise.all([narrow.opened, wide.opened]);
  narrow.send({ type: 'resize', cols: 60, rows: 20 });
  wide.send({ type: 'resize', cols: 140, rows: 30 });
  await until(() => {
    expect(narrow.tab.output).toContain('listening on 3001');
    expect(wide.tab.output).toContain('listening on 3001');
  });
  await settle();
  // The footer's rule spans the screen's width, less its heading: each tab draws its own.
  const longestRule = (output: string) =>
    Math.max(0, ...(output.match(/─+/g) ?? []).map((run) => run.length));
  expect(longestRule(narrow.tab.output)).toBeGreaterThan(30);
  expect(longestRule(narrow.tab.output)).toBeLessThan(60);
  expect(longestRule(wide.tab.output)).toBeGreaterThan(100);
  const before = narrow.tab.output.length;
  wide.send({ type: 'resize', cols: 120, rows: 30 });
  await settle();
  expect(narrow.tab.output.length).toBe(before);
});

test('Ctrl+C from a tab leaves the session running', async () => {
  const t = fakeSession();
  await start(t.session);
  const a = connect();
  await a.opened;
  a.send({ type: 'resize', cols: 100, rows: 20 });
  await until(() => expect(a.tab.output).toContain('listening on 3001'));
  a.send({ type: 'input', data: '\x03' });
  a.send({ type: 'input', data: '\x03' });
  await settle();
  expect(t.fake.requestQuit).not.toHaveBeenCalled();
  expect(t.fake.shutdown).not.toHaveBeenCalled();
});

test('malformed messages are ignored', async () => {
  const t = fakeSession();
  await start(t.session);
  const a = connect();
  await a.opened;
  a.tab.ws.send('not json');
  a.send({ type: 'resize', cols: -1, rows: 'x' });
  a.send({ type: 'input', data: 42 });
  await settle(50);
  expect(a.tab.output).toBe('');
  a.send({ type: 'resize', cols: 100, rows: 20 });
  await until(() => expect(a.tab.output).toContain('listening on 3001'));
});

test('closing tells each tab the session ended, and refuses a socket opened after', async () => {
  const t = fakeSession();
  const server = await start(t.session);
  const a = connect();
  await a.opened;
  a.send({ type: 'resize', cols: 100, rows: 20 });
  await until(() => expect(a.tab.output).toContain('listening on 3001'));
  const closing = server.close();
  expect((await a.closed).code).toBe(CLOSE.sessionEnded);
  // Only output comes down the socket: the close code says why it ended.
  expect(a.tab.texts).toEqual([]);
  const late = connect();
  // Refused while it says goodbye to the tabs, cut off as it drops its connections, and not
  // there at all once it has: which one depends on timing, and none of them opens.
  await expect(late.opened).rejects.toThrow(/HTTP 503|ECONNRESET|ECONNREFUSED/);
  await closing;
});

/**
 * A peer that opens the socket and then goes silent, as a sleeping laptop or a phone out of
 * signal does: it answers neither a ping nor a close. Resolves once the upgrade is done.
 */
async function silentPeer(): Promise<{ closed: Promise<void> }> {
  const socket = net.connect(PORT, '127.0.0.1');
  cleanups.push(() => socket.destroy());
  const host = `localhost:${String(PORT)}`;
  socket.write(
    [
      'GET /socket HTTP/1.1',
      `Host: ${host}`,
      `Origin: http://${host}`,
      'Upgrade: websocket',
      'Connection: Upgrade',
      'Sec-WebSocket-Version: 13',
      'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
      '',
      '',
    ].join('\r\n'),
  );
  await new Promise<void>((resolve, reject) => {
    socket.once('data', (chunk: Buffer) =>
      chunk.toString('utf8').startsWith('HTTP/1.1 101')
        ? resolve()
        : reject(new Error(String(chunk))),
    );
    socket.once('error', reject);
  });
  // Reads what comes, and answers nothing.
  socket.on('data', () => {});
  return { closed: new Promise<void>((resolve) => socket.once('close', () => resolve())) };
}

test('closing does not wait for a tab that never answers', async () => {
  const t = fakeSession();
  const server = await start(t.session);
  const peer = await silentPeer();
  const started = Date.now();
  await server.close();
  await peer.closed;
  expect(Date.now() - started).toBeLessThan(2000);
});

test('a tab that stops answering pings is dropped', async () => {
  const t = fakeSession();
  await start(t.session, { heartbeatMs: 100 });
  const peer = await silentPeer();
  const started = Date.now();
  await peer.closed;
  expect(Date.now() - started).toBeLessThan(1500);
});

test('a tab whose screen fails is closed, so the page reconnects; the session runs on', async () => {
  const t = fakeSession();
  t.fake.logs.createView = () => {
    throw new Error('screen fault');
  };
  await start(t.session);
  const a = connect();
  await a.opened;
  a.send({ type: 'resize', cols: 100, rows: 20 });
  expect((await a.closed).code).toBe(CLOSE.screenFailed);
  expect(t.fake.shutdown).not.toHaveBeenCalled();
  expect(t.fake.requestQuit).not.toHaveBeenCalled();
});

test('a closed tab releases its view of the log', async () => {
  const t = fakeSession();
  await start(t.session);
  const a = connect();
  await a.opened;
  a.send({ type: 'resize', cols: 100, rows: 20 });
  await until(() => expect(a.tab.output).toContain('listening on 3001'));
  expect(t.fake.logs.followedViews).toBe(1);
  a.tab.ws.close();
  await until(() => expect(t.fake.logs.followedViews).toBe(0));
});
