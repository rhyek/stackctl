import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { lockStart } from './start-lock';

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'stackctl-lock-'));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

test('one start at a time holds a profile, in the order they let go', async () => {
  const first = await lockStart(root, 'test');
  let second = false;
  const waiting = lockStart(root, 'test').then((lock) => {
    second = true;
    return lock;
  });
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(second).toBe(false);
  first.release();
  first.release();
  (await waiting).release();
});

test("another profile's start doesn't wait", async () => {
  const held = await lockStart(root, 'test');
  const other = await lockStart(root, 'development', { timeoutMs: 0 });
  expect(other).toBeDefined();
  other.release();
  held.release();
});

test('gives up after its time, and when aborted', async () => {
  const held = await lockStart(root, 'test');
  await expect(lockStart(root, 'test', { timeoutMs: 100 })).rejects.toThrow(/test session of this workspace has been starting/); // oxfmt-ignore
  const signal = AbortSignal.timeout(100);
  await expect(lockStart(root, 'test', { signal })).rejects.toThrow('interrupted');
  held.release();
});

test('a holder killed with SIGKILL leaves nothing to clean up', async () => {
  (await lockStart(root, 'test')).release();
  const file = path.join(root, 'node_modules', '.stackctl', 'start-locks', 'test');
  const holder = spawn(process.execPath, [
    '-e',
    `const { DatabaseSync } = require('node:sqlite'); globalThis.db = new DatabaseSync(${JSON.stringify(file)}); db.exec('BEGIN EXCLUSIVE'); console.log('held'); setInterval(() => {}, 1e9)`,
  ]);
  await once(holder.stdout, 'data');
  await expect(lockStart(root, 'test', { timeoutMs: 100 })).rejects.toThrow('has been starting');
  holder.kill('SIGKILL');
  await once(holder, 'exit');
  (await lockStart(root, 'test', { timeoutMs: 1000 })).release();
});
