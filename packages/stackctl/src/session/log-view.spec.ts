import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, expect, test, vi } from 'vitest';
import { LINE_OVERHEAD_BYTES, type LogSource, LogStore } from './log-store';
import type { LogView } from './log-view';
import type { LogFilter, LogLine } from './types';

let dir: string;
let store: LogStore | undefined;

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stackctl-log-view-'));
});

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

afterEach(async () => {
  await store?.close();
  store = undefined;
});

let files = 0;

function newStore(maxBytes?: number): LogStore {
  store = new LogStore({ logFile: path.join(dir, `session-${String(files++)}.log`), maxBytes });
  return store;
}

/** A view the store follows, as a screen's is while it is mounted: it takes each line as it comes. */
function followed(s: LogStore): LogView {
  const view = s.createView();
  view.subscribe(() => {});
  return view;
}

function line(
  text: string,
  service = 'web',
  opts: Partial<Omit<LogLine, 'id'>> = {},
): Omit<LogLine, 'id'> {
  return {
    service,
    text,
    isError: false,
    at: Date.now(),
    ts: '2026-09-06 08:00:00',
    showTs: true,
    label: { name: service },
    filterKey: service,
    ...opts,
  };
}

const texts = (s: LogSource) => s.getVisibleLines().map((l) => l.text);
const ids = (s: LogSource) => s.getVisibleLines().map((l) => l.id);
const flush = () => new Promise<void>((resolve) => queueMicrotask(resolve));

test('two views filter independently', () => {
  const s = newStore();
  const a = followed(s);
  const b = followed(s);
  s.append(line('listening', 'api'));
  s.append(line('ready', 'web'));
  a.applyFilter({ text: 'api' });
  expect(texts(a)).toEqual(['listening']);
  expect(texts(b)).toEqual(['listening', 'ready']);
  // A line arriving later lands in each view by its own filter.
  s.append(line('GET /todos', 'api'));
  expect(texts(a)).toEqual(['listening', 'GET /todos']);
  expect(texts(b)).toEqual(['listening', 'ready', 'GET /todos']);
});

test("a view's clear hides only its own lines", () => {
  const s = newStore();
  const a = followed(s);
  const b = followed(s);
  s.append(line('one'));
  s.append(line('two'));
  a.clear();
  expect(texts(a)).toEqual([]);
  expect(texts(b)).toEqual(['one', 'two']);
  expect(texts(s)).toEqual(['one', 'two']);
  s.append(line('three'));
  expect(texts(a)).toEqual(['three']);
  expect(texts(b)).toEqual(['one', 'two', 'three']);
});

test('a cleared view applies a later filter to the lines since its clear only', () => {
  const s = newStore();
  const a = followed(s);
  s.append(line('GET /todos'));
  a.clear();
  s.append(line('POST /todos'));
  a.applyFilter({ text: 'todos' });
  expect(texts(a)).toEqual(['POST /todos']);
  a.applyFilter(null);
  expect(texts(a)).toEqual(['POST /todos']);
});

test('a filtered view reveals an entry whose continuation matches', () => {
  const s = newStore();
  const a = followed(s);
  const b = followed(s);
  a.applyFilter({ text: 'todos' });
  s.append(line('[INFO] request'));
  s.append(line('ready', 'api'));
  expect(texts(a)).toEqual([]);
  s.append(line('  path: /todos'));
  expect(texts(a)).toEqual(['[INFO] request', '  path: /todos']);
  expect(texts(b)).toEqual(['[INFO] request', 'ready', '  path: /todos']);
});

test('eviction keeps every view consistent', () => {
  const s = newStore((12 + LINE_OVERHEAD_BYTES) * 40);
  const a = followed(s);
  const b = followed(s);
  const filter: LogFilter = { text: 'match' };
  a.applyFilter(filter);
  for (let i = 0; i < 200; i++) {
    const text = i % 3 === 0 ? `match ${String(i)}` : `  more ${String(i)}`;
    s.append(line(text, i % 5 === 0 ? 'api' : 'web'));
  }
  const first = s.getVisibleLines()[0]!.id;
  for (const view of [a, b]) {
    const shown = ids(view);
    expect(shown).toEqual([...shown].sort((x, y) => x - y));
    expect(shown.every((id) => id >= first)).toBe(true);
  }
  expect(ids(b)).toEqual(ids(s));
  const fresh = s.createView();
  fresh.applyFilter(filter);
  expect(ids(a)).toEqual(ids(fresh));
});

test('a cleared view stays cleared once eviction passes its mark', () => {
  const s = newStore((6 + LINE_OVERHEAD_BYTES) * 4);
  const a = followed(s);
  s.append(line('one'));
  a.clear();
  for (let i = 0; i < 10; i++) {
    s.append(line(`n${String(i)}`));
  }
  expect(texts(a)).toEqual(texts(s));
  s.append(line('last'));
  expect(texts(a).at(-1)).toBe('last');
});

test('the store follows a view only while it has subscribers', () => {
  const s = newStore();
  const a = s.createView();
  expect(s.followedViews).toBe(0);
  const unsubscribe = a.subscribe(() => {});
  expect(s.followedViews).toBe(1);
  unsubscribe();
  expect(s.followedViews).toBe(0);
});

test('a view read with no subscribers catches up with the store', () => {
  const s = newStore();
  const a = s.createView();
  a.applyFilter({ text: 'api' });
  s.append(line('listening', 'api'));
  s.append(line('ready', 'web'));
  expect(texts(a)).toEqual(['listening']);
  const before = a.getVersion();
  s.append(line('GET /todos', 'api'));
  expect(a.getVersion()).toBeGreaterThan(before);
  expect(texts(a)).toEqual(['listening', 'GET /todos']);
  // Nothing new: the same lines and version.
  expect(a.getVisibleLines()).toBe(a.getVisibleLines());
  expect(a.getVersion()).toBe(a.getVersion());
});

test('a view picks up where the store is when it is subscribed again', async () => {
  const s = newStore();
  const a = s.createView();
  a.applyFilter({ text: 'api' });
  const unsubscribe = a.subscribe(() => {});
  s.append(line('one', 'api'));
  unsubscribe();
  s.append(line('two', 'api'));
  s.append(line('skip', 'web'));
  const listener = vi.fn();
  a.subscribe(listener);
  expect(texts(a)).toEqual(['one', 'two']);
  s.append(line('three', 'api'));
  await flush();
  expect(listener).toHaveBeenCalled();
  expect(texts(a)).toEqual(['one', 'two', 'three']);
});

test('a view notifies its own subscribers once per microtask', async () => {
  const s = newStore();
  const a = s.createView();
  const b = s.createView();
  const onA = vi.fn();
  const onB = vi.fn();
  a.subscribe(onA);
  b.subscribe(onB);
  for (let i = 0; i < 50; i++) {
    s.append(line(`line ${String(i)}`));
  }
  a.applyFilter({ text: 'line' });
  await flush();
  expect(onA).toHaveBeenCalledTimes(1);
  expect(onB).toHaveBeenCalledTimes(1);
  // A filter change in one view tells only that view's subscribers.
  b.applyFilter({ text: 'line 1' });
  await flush();
  expect(onA).toHaveBeenCalledTimes(1);
  expect(onB).toHaveBeenCalledTimes(2);
});

test('a view with an update interval tells its subscribers at most once per interval', async () => {
  vi.useFakeTimers();
  try {
    const s = newStore();
    const a = s.createView({ updateEveryMs: 100 });
    const onA = vi.fn();
    a.subscribe(onA);
    // Quiet until now: the first change is told at once.
    s.append(line('one'));
    await vi.advanceTimersByTimeAsync(0);
    expect(onA).toHaveBeenCalledTimes(1);
    // Changes within the interval are told once, when it is up.
    s.append(line('two'));
    await vi.advanceTimersByTimeAsync(40);
    s.append(line('three'));
    await vi.advanceTimersByTimeAsync(40);
    expect(onA).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(20);
    expect(onA).toHaveBeenCalledTimes(2);
    expect(texts(a)).toEqual(['one', 'two', 'three']);
    // Its version moves with every change: a read between notices sees them.
    s.append(line('four'));
    expect(texts(a)).toEqual(['one', 'two', 'three', 'four']);
  } finally {
    vi.useRealTimers();
  }
});

test('a view returns the same array for one version', () => {
  const s = newStore();
  const a = s.createView();
  s.append(line('a'));
  a.applyFilter({ text: 'a' });
  expect(a.getVisibleLines()).toBe(a.getVisibleLines());
});

test('a view follows the label width the store counts', () => {
  const s = newStore();
  const a = s.createView();
  s.append(line(`x${' word'.repeat(30)}`));
  const [l] = a.getVisibleLines();
  const before = a.getVersion();
  s.addLabels(['worker-long-name']);
  expect(a.getVersion()).toBeGreaterThan(before);
  expect(a.countRows(l!, 60, 'date')).toBe(s.countRows(l!, 60, 'date'));
  expect(a.wrapLineRows(l!, 60, 'date')).toEqual(s.wrapLineRows(l!, 60, 'date'));
});
