import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import React from 'react';
import { render } from 'ink';
import { afterAll, afterEach, beforeAll, expect, test, vi } from 'vitest';
import { LogStore } from '../session/log-store';
import type { Session, SessionSnapshot } from '../session/session';
import * as spawn from '../spawn';
import { createTabStreams } from '../webui/streams';
import { RunScreen, type ScreenHost } from './RunScreen';

const h = React.createElement;

// A native clipboard command is spawned through `runCommand`: a web host must never run one.
vi.mock('../spawn', async (importOriginal) => {
  const original = await importOriginal<typeof import('../spawn')>();
  return { ...original, runCommand: vi.fn(original.runCommand) };
});

let dir: string;
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stackctl-run-screen-host-'));
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    cleanup();
  }
});

function snapshot(phase: SessionSnapshot['phase'] = 'running'): SessionSnapshot {
  const service = (name: string): SessionSnapshot['services'][number] => ({
    name,
    state: 'running',
    exitCode: null,
    ready: true,
    hasHealthcheck: false,
    waitsFor: [],
    links: [],
  });
  return {
    phase,
    services: [service('api'), service('web')],
    infra: [],
    workspaceLinks: [],
    logFile: 'logs.txt',
    workspace: { name: 'example', branch: 'main' },
  };
}

let files = 0;

/** A session double over a real log: what the run screen reads and calls. */
function fakeSession(commands: Record<string, string[]> = {}) {
  const listeners = new Set<() => void>();
  let current = snapshot();
  let resolveClosed!: (code: number) => void;
  const logs = new LogStore({ logFile: path.join(dir, `logs-${String(files++)}.txt`) });
  cleanups.push(() => void logs.close());
  const line = (service: string, text: string) =>
    logs.append({
      service,
      text,
      isError: false,
      at: Date.now(),
      ts: '2026-09-06 08:00:00',
      showTs: false,
      label: { name: service },
      filterKey: service,
    });
  logs.addLabels(['api', 'web']);
  const fake = {
    logs,
    commands,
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
    line,
    setPhase: (phase: SessionSnapshot['phase']) => {
      current = snapshot(phase);
      listeners.forEach((fn) => fn());
    },
    close: (code: number) => resolveClosed(code),
  };
}

/** Mounts a run screen on TTY-like streams of its own; `screen()` is everything it wrote. */
function mount(session: Session, host: ScreenHost, cols = 100, rows = 20) {
  let out = '';
  const tab = createTabStreams({ cols, rows }, (chunk) => (out += chunk));
  const instance = render(h(RunScreen, { session, host }), {
    stdin: tab.stdin,
    stdout: tab.stdout,
    stderr: tab.stdout,
    exitOnCtrlC: false,
    patchConsole: false,
    interactive: true,
  });
  cleanups.push(() => {
    instance.unmount();
    tab.destroy();
  });
  return {
    tab,
    screen: () => out,
    /** What was written since the last call. */
    since: (() => {
      let seen = 0;
      return () => {
        const next = out.slice(seen);
        seen = out.length;
        return next;
      };
    })(),
  };
}

const settle = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms));

test('a web host never starts the session; the terminal does', async () => {
  const web = fakeSession();
  mount(web.session, 'web');
  const terminal = fakeSession();
  mount(terminal.session, 'terminal');
  await settle();
  expect(web.fake.start).not.toHaveBeenCalled();
  expect(terminal.fake.start).toHaveBeenCalledTimes(1);
});

test('a web host ignores Ctrl+C and draws no quit hint', async () => {
  const t = fakeSession();
  const view = mount(t.session, 'web');
  await settle();
  expect(view.screen()).toContain('c clear');
  expect(view.screen()).not.toContain('^c quit');
  view.tab.input('\x03');
  await settle();
  view.tab.input('\x03');
  await settle();
  expect(t.fake.requestQuit).not.toHaveBeenCalled();
  expect(t.fake.shutdown).not.toHaveBeenCalled();
});

test("a web host's commands menu runs only the commands found; the terminal's takes a typed one", async () => {
  for (const host of ['web', 'terminal'] as const) {
    const t = fakeSession({ api: ['build'] });
    const view = mount(t.session, host);
    await settle();
    view.tab.input('m');
    await settle();
    expect(view.screen(), host).toContain('build');
    expect(view.screen().includes('custom command'), host).toBe(host === 'terminal');
  }
});

test('a web host offers no commands menu on a service with no commands found', async () => {
  const t = fakeSession({ web: ['build'] });
  const view = mount(t.session, 'web');
  await settle();
  expect(view.screen()).not.toContain('m commands');
  view.tab.input('m');
  await settle();
  expect(view.screen()).not.toContain('api · run');
});

test('a web host copies via OSC 52 only', async () => {
  const t = fakeSession();
  t.line('api', 'listening on 3001');
  const view = mount(t.session, 'web');
  await settle();
  view.since();
  // A double-click on the first log row's text selects a word and copies it.
  for (let i = 0; i < 2; i++) {
    view.tab.input('\x1b[<0;20;1M');
    view.tab.input('\x1b[<0;20;1m');
  }
  await settle(150);
  expect(view.since()).toContain('\x1b]52;c;');
  expect(vi.mocked(spawn.runCommand)).not.toHaveBeenCalled();
});

test('two screens filter independently', async () => {
  const t = fakeSession();
  t.line('api', 'GET /todos');
  t.line('web', 'compiled bundle');
  const a = mount(t.session, 'web');
  const b = mount(t.session, 'web');
  await settle();
  a.tab.input('/');
  await settle();
  a.tab.input('todos');
  await settle();
  a.tab.input('\r');
  await settle();
  a.since();
  b.since();
  t.line('web', 'compiled again');
  await settle();
  expect(a.since()).not.toContain('compiled again');
  expect(b.since()).toContain('compiled again');
});

test('a web host says the session is shutting down, without Ctrl+C advice', async () => {
  const t = fakeSession();
  const view = mount(t.session, 'web');
  await settle();
  t.setPhase('stopping');
  await settle();
  expect(view.screen()).toContain('Session shutting down');
  expect(view.screen()).not.toContain('Ctrl+C');
});

test('a web host updates at most 10 times a second; the terminal on every change', async () => {
  for (const [host, expected] of [
    ['web', { updateEveryMs: 100 }],
    ['terminal', { updateEveryMs: 0 }],
  ] as const) {
    // oxfmt-ignore
    const t = fakeSession();
    const createView = vi.spyOn(t.fake.logs, 'createView');
    mount(t.session, host);
    await settle();
    expect(createView, host).toHaveBeenCalledWith(expected);
  }
});

test('a tab opened while the session stops says so, and its keys quit nothing', async () => {
  const t = fakeSession();
  t.setPhase('stopping');
  const view = mount(t.session, 'web');
  await settle();
  expect(view.screen()).toContain('Session shutting down');
  view.tab.input('\x03');
  view.tab.input('q');
  await settle();
  expect(t.fake.requestQuit).not.toHaveBeenCalled();
  expect(t.fake.shutdown).not.toHaveBeenCalled();
  expect(t.fake.start).not.toHaveBeenCalled();
});
