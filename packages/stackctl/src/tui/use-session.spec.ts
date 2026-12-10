import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import React, { useSyncExternalStore } from 'react';
import { Text, render } from 'ink';
import { afterEach, expect, test } from 'vitest';
import { LogStore } from '../session/log-store';
import type { LogView } from '../session/log-view';
import type { Session } from '../session/session';
import { useLogView } from './use-session';

const h = React.createElement;
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

function store(): LogStore {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stackctl-use-session-'));
  const logs = new LogStore({ logFile: path.join(dir, 'logs.txt') });
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  cleanups.push(() => logs.close());
  return logs;
}

function append(logs: LogStore, text: string): void {
  logs.append({
    service: 'api',
    text,
    isError: false,
    at: 0,
    ts: '2026-09-06 08:00:00',
    showTs: false,
    label: { name: 'api' },
    filterKey: 'api',
  });
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

test('the screen keeps a live view of the log under StrictMode, and leaves none behind', async () => {
  const logs = store();
  const session = { logs } as unknown as Session;
  let current: LogView | null = null;
  function Harness() {
    current = useLogView(session);
    // As the viewport does: the screen watches its view while it is mounted.
    useSyncExternalStore(
      (fn) => current!.subscribe(fn),
      () => current!.getVersion(),
    );
    return h(Text, null, 'up');
  }
  const stdout = Object.assign(new Writable({ write: (_c, _e, cb) => cb() }), { columns: 80 });
  const instance = render(h(React.StrictMode, null, h(Harness)), {
    stdout: stdout as unknown as NodeJS.WriteStream,
    debug: true,
  });
  await settle();
  append(logs, 'after mount');
  expect(current!.getVisibleLines().map((l) => l.text)).toEqual(['after mount']);
  expect(logs.followedViews).toBe(1);
  instance.unmount();
  await settle();
  expect(logs.followedViews).toBe(0);
});
