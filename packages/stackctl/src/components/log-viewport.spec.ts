import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import React from 'react';
import { render } from 'ink';
import { afterAll, afterEach, beforeAll, expect, test } from 'vitest';
import { type LogSource, LogStore } from '../session/log-store';
import type { LogView } from '../session/log-view';
import type { LogLine, TimestampMode } from '../session/types';
import { type LogViewport, useLogViewport } from './LogPane';

// The viewport against a from-scratch computation: whatever the log, the width or the scroll
// position went through, what it shows must be what every line's row count, summed afresh, says.

const h = React.createElement;

let dir: string;
let store: LogStore | undefined;
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stackctl-log-viewport-'));
});
afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});
afterEach(async () => {
  await store?.close();
  store = undefined;
});

/** A small PRNG, so a failure replays. */
function random(seed: number): () => number {
  let s = seed;
  return () => {
    s = (s * 1_103_515_245 + 12_345) % 2 ** 31;
    return s / 2 ** 31;
  };
}

function mount(view: LogSource, size: { width: number; height: number }) {
  const handle: { viewport?: LogViewport } = {};
  function Harness(props: { width: number; height: number }) {
    handle.viewport = useLogViewport(view, props.width, props.height);
    return null;
  }
  const stdout = Object.assign(new Writable({ write: (_c, _e, cb) => cb() }), { columns: 200 });
  const instance = render(h(Harness, size), {
    stdout: stdout as unknown as NodeJS.WriteStream,
    debug: true,
  });
  return {
    viewport: () => handle.viewport!,
    resize: (next: { width: number; height: number }) => instance.rerender(h(Harness, next)),
    settle: () => new Promise<void>((resolve) => setTimeout(resolve, 5)),
    unmount: () => instance.unmount(),
  };
}

/** What the viewport must show, worked out from every line's row count. */
function expected(
  view: LogView,
  width: number,
  height: number,
  mode: TimestampMode,
  offset: number,
) {
  const lines = view.getVisibleLines();
  const counts = lines.map((line) => view.countRows(line, width, mode));
  const total = counts.reduce((sum, n) => sum + n, 0);
  const maxScroll = Math.max(0, total - height);
  const end = total - offset;
  const start = Math.max(0, end - height);
  const rows: string[] = [];
  let row = 0;
  lines.forEach((line, i) => {
    const wrapped = view.wrapLineRows(line, width, mode);
    expect(wrapped).toHaveLength(counts[i]!);
    for (const r of wrapped) {
      if (row >= start && row < end) {
        rows.push(r.text);
      }
      row++;
    }
  });
  return {
    rows,
    maxScroll,
    hiddenAbove: Math.max(0, maxScroll - offset),
    first: end - rows.length,
  };
}

function check(view: LogView, vp: LogViewport, width: number, height: number, step: string) {
  const want = expected(view, width, height, vp.tsMode, vp.hiddenBelow);
  expect(vp.hiddenBelow, step).toBeLessThanOrEqual(want.maxScroll);
  expect(
    vp.rows.map((r) => r.text),
    step,
  ).toEqual(want.rows);
  expect(vp.hiddenAbove, step).toBe(want.hiddenAbove);
  expect(vp.firstVisibleFlatRow, step).toBe(want.first);
}

const SERVICES = ['api', 'web', 'worker'];

function append(logs: LogStore, rand: () => number, n: number): void {
  for (let i = 0; i < n; i++) {
    const service = SERVICES[Math.floor(rand() * SERVICES.length)]!;
    const words = Math.floor(rand() * 40);
    const text = `${rand() < 0.2 ? 'error ' : ''}request ${'word '.repeat(words)}done`;
    const line: Omit<LogLine, 'id'> = {
      service,
      text,
      isError: false,
      at: 0,
      ts: '2026-09-06 08:00:00',
      showTs: true,
      label: { name: service },
      filterKey: service,
      continues: rand() < 0.15,
    };
    logs.append(line);
  }
}

test.each([1, 2, 3])(
  'matches a from-scratch count through appends, evictions, filters, widths and scrolls (seed %i)',
  async (seed) => {
    // oxfmt-ignore
    const rand = random(seed);
    // Small enough that the buffer evicts from its front as the test goes.
    store = new LogStore({ logFile: path.join(dir, `log-${String(seed)}.txt`), maxBytes: 60_000 });
    const logs = store;
    logs.addLabels(SERVICES);
    const view = logs.createView();
    let size = { width: 100, height: 20 };
    const screen = mount(view, size);
    try {
      append(logs, rand, 200);
      await screen.settle();
      check(view, screen.viewport(), size.width, size.height, 'start');
      for (let step = 0; step < 150; step++) {
        const roll = rand();
        let what: string;
        if (roll < 0.45) {
          const n = 1 + Math.floor(rand() * (rand() < 0.1 ? 300 : 5));
          append(logs, rand, n);
          what = `append ${String(n)}`;
        } else if (roll < 0.6) {
          const n = 1 + Math.floor(rand() * 30);
          screen.viewport().scrollLines(rand() < 0.6 ? n : -n);
          what = 'scroll';
        } else if (roll < 0.65) {
          screen.viewport().scrollToBottom();
          what = 'to bottom';
        } else if (roll < 0.7) {
          screen.viewport().scrollToTop();
          what = 'to top';
        } else if (roll < 0.78) {
          view.applyFilter(rand() < 0.5 ? null : { text: rand() < 0.5 ? 'error' : 'api' });
          what = 'filter';
        } else if (roll < 0.82) {
          view.clear();
          what = 'clear';
        } else if (roll < 0.9) {
          size = { width: 40 + Math.floor(rand() * 140), height: 5 + Math.floor(rand() * 40) };
          screen.resize(size);
          what = `resize ${String(size.width)}x${String(size.height)}`;
        } else if (roll < 0.92) {
          logs.addLabels([`service-${'x'.repeat(Math.floor(rand() * 12))}`]);
          what = 'wider label';
        } else {
          what = 'nothing';
        }
        await screen.settle();
        check(view, screen.viewport(), size.width, size.height, `step ${String(step)}: ${what}`);
      }
      // The buffer evicted from its front along the way.
      expect(logs.getVisibleLines()[0]!.id).toBeGreaterThan(0);
    } finally {
      screen.unmount();
    }
  },
);

test('a scrolled-up view keeps the same line at its bottom edge as lines arrive', async () => {
  store = new LogStore({ logFile: path.join(dir, 'anchored.txt') });
  const logs = store;
  logs.addLabels(SERVICES);
  const view = logs.createView();
  const rand = random(7);
  const screen = mount(view, { width: 80, height: 10 });
  try {
    append(logs, rand, 100);
    await screen.settle();
    screen.viewport().scrollLines(25);
    await screen.settle();
    const bottom = () => {
      const vp = screen.viewport();
      return vp.rows.at(-1)!.lineIndex - (view.getVisibleLines().length - 1);
    };
    const lineAtBottom = () => view.getVisibleLines()[screen.viewport().rows.at(-1)!.lineIndex]!.id;
    const before = lineAtBottom();
    for (let i = 0; i < 10; i++) {
      append(logs, rand, 3);
      await screen.settle();
      expect(lineAtBottom()).toBe(before);
    }
    expect(bottom()).toBeLessThan(0);
  } finally {
    screen.unmount();
  }
});

test('a scrolled-up view holds still while a full buffer drops its oldest lines', async () => {
  // Small enough that every burst below makes the buffer drop lines from its front.
  store = new LogStore({ logFile: path.join(dir, 'evicting.txt'), maxBytes: 60_000 });
  const logs = store;
  logs.addLabels(SERVICES);
  const view = logs.createView();
  const rand = random(9);
  const screen = mount(view, { width: 80, height: 10 });
  try {
    append(logs, rand, 400);
    await screen.settle();
    screen.viewport().scrollLines(25);
    await screen.settle();
    const lineAtBottom = () => view.getVisibleLines()[screen.viewport().rows.at(-1)!.lineIndex]!.id;
    const before = lineAtBottom();
    const oldest = logs.getVisibleLines()[0]!.id;
    // The buffer holds about 290 rows: five bursts of about 28 keep the held line in it.
    for (let i = 0; i < 5; i++) {
      append(logs, rand, 10);
      await screen.settle();
      expect(lineAtBottom(), `burst ${String(i)}`).toBe(before);
    }
    expect(logs.getVisibleLines()[0]!.id).toBeGreaterThan(oldest);
  } finally {
    screen.unmount();
  }
});

test('an entry the filter reveals behind lines already shown is laid out in its place', async () => {
  store = new LogStore({ logFile: path.join(dir, 'revealed.txt') });
  const logs = store;
  logs.addLabels(SERVICES);
  const view = logs.createView();
  const push = (service: string, text: string, continues = false) =>
    logs.append({
      service,
      text,
      isError: false,
      at: 0,
      ts: '2026-09-06 08:00:00',
      showTs: true,
      label: { name: service },
      filterKey: service,
      continues,
    });
  const screen = mount(view, { width: 60, height: 10 });
  try {
    view.applyFilter({ text: 'boom' });
    push('api', 'request started with a body long enough to wrap onto a second row');
    push('web', 'boom in web');
    await screen.settle();
    check(view, screen.viewport(), 60, 10, 'before');
    // The api entry's head goes in above the web line once its continuation matches.
    push('api', '  boom in api', true);
    await screen.settle();
    expect(
      screen
        .viewport()
        .rows.map((r) => r.text)
        .join('\n'),
    ).toContain('request started');
    check(view, screen.viewport(), 60, 10, 'revealed');
  } finally {
    screen.unmount();
  }
});

test('an update counts the rows of the lines that arrived, not of every line', async () => {
  store = new LogStore({ logFile: path.join(dir, 'counted.txt') });
  const logs = store;
  logs.addLabels(SERVICES);
  const view = logs.createView();
  let counted = 0;
  const source: LogSource = {
    subscribe: (fn) => view.subscribe(fn),
    getVersion: () => view.getVersion(),
    getVisibleLines: () => view.getVisibleLines(),
    getLayoutEpoch: () => view.getLayoutEpoch(),
    countRows: (line, cols, mode) => {
      counted++;
      return view.countRows(line, cols, mode);
    },
    wrapLineRows: (line, cols, mode) => view.wrapLineRows(line, cols, mode),
  };
  const rand = random(3);
  const screen = mount(source, { width: 100, height: 20 });
  try {
    append(logs, rand, 2000);
    await screen.settle();
    // Unfiltered, filtered, and after a clear: each counts every line once, then only new ones.
    for (const change of [() => {}, () => view.applyFilter({ text: 'api' }), () => view.clear()]) {
      change();
      await screen.settle();
      for (let i = 0; i < 5; i++) {
        counted = 0;
        append(logs, rand, 10);
        await screen.settle();
        // Two layouts: at most two counts a line.
        expect(counted).toBeLessThanOrEqual(20);
      }
    }
  } finally {
    screen.unmount();
  }
});
