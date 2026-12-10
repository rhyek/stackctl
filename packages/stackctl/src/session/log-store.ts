import fs from 'node:fs';
import path from 'node:path';
import stringWidth from 'string-width';
import { stripAnsi } from '../format';
import { callEach } from '../util';
import { expandTabs } from '../wrap-rows';
import { countRows, labelGutter, wrapLineRows } from './log-layout';
import { LogView, type ViewOptions } from './log-view';
import type { LogLine, TimestampMode, WrappedRow } from './types';

/** What the log viewport reads: the visible lines, their layout, and a change signal. */
export interface LogSource {
  subscribe(fn: () => void): () => void;
  getVersion(): number;
  getVisibleLines(): readonly LogLine[];
  /**
   * Moves whenever the visible lines change other than by lines leaving the front and arriving at
   * the end (a filter, a clear), or their row counts change (a wider label): a viewport keeping
   * row totals from one version to the next counts every line again.
   */
  getLayoutEpoch(): number;
  countRows(line: LogLine, cols: number, mode: TimestampMode): number;
  wrapLineRows(line: LogLine, cols: number, mode: TimestampMode): WrappedRow[];
}

/**
 * The screen buffer's default budget, in the bytes {@link lineBytes} counts: about as many lines
 * as a 50,000-line cap holds at the example's typical length (27 characters, the mean of its
 * logfiles: 382 bytes a line). 18 MiB holds about 49,400 such lines, 33,200 of 120 characters and
 * 16,700 of 400.
 *
 * Measured in the run screen at 61×166 once a flood had filled it (Node 26): a full buffer of
 * 27-character lines adds about 20 MB of live heap, and about 40 MB of footprint a minute later.
 * What a repaint costs doesn't follow the buffer's size: the viewport keeps its row totals as
 * lines arrive and leave (`RowIndex`, `log-window.ts`). Under 20 lines a second with bursts of
 * 300, the run screen used about as much CPU with 40,000 lines buffered as with none.
 */
export const DEFAULT_LOG_BYTES = 18 * 1024 * 1024;

/**
 * What a line is charged beyond its text. It is a weight, calibrated against measurement rather
 * than an itemized size. Measured on Node 26: 50,000 ASCII lines, heap after GC, each line
 * counted at 166 columns in both layouts, as the viewport counts every buffered line.
 *
 * - A buffered line costs about 200 bytes plus its text at one byte a character: V8 stores ASCII
 *   in one byte, so the charge's second byte a character pays for the row copy below.
 * - Counting its rows adds about 210 bytes.
 * - Once it is drawn, the rows it keeps (gutter plus text) add about 280 bytes for a one-row line,
 *   and about 1,600 for a 400-character line wrapped to four rows.
 *
 * A 27-character line is charged 382 bytes and costs 438 bytes, or 719 once drawn. A
 * 400-character line is charged 1,128 bytes and costs 806, or 2,402 drawn. So a full buffer of
 * long lines costs about 1.1 times a full buffer of typical ones when every line has been drawn
 * (the rows are what make up the difference), and about 0.6 times when few have, as after a
 * flood. Text that isn't ASCII, which V8 stores at two bytes a character, is charged at its size.
 */
export const LINE_OVERHEAD_BYTES = 328;

/**
 * How far below the budget an eviction goes: a 64th of it. Dropping lines one at a time would move
 * the whole buffer's array on every append once it is full; dropping a slice at a time does it
 * once per few thousand lines.
 */
const EVICTION_SLACK = 64;

/** A line's cost against the budget: its text in UTF-16 code units × 2, plus the overhead. */
export function lineBytes(line: LogLine): number {
  return line.text.length * 2 + LINE_OVERHEAD_BYTES;
}

// Text that starts with a space or a tab once its leading colors are skipped.
// oxlint-disable-next-line no-control-regex -- skips leading ANSI SGR sequences
const INDENTED = /^(?:\x1b\[[0-9;]*m)*[ \t]/;

/**
 * The lines of one filter key that a view's filter shows or hides together. Only its buffered
 * lines count: once the lines that matched are evicted, the rest of the entry is hidden, exactly
 * as a filter applied afresh would judge it.
 */
export interface Entry {
  /** The id of its first line, which may since have been evicted. */
  startId: number;
}

/**
 * The session's log: one buffer of every line, bounded by a byte budget, and the logfile every
 * line is written to. Each screen reads it through a {@link LogView} of its own, which filters
 * and clears for that screen alone; the store itself is every buffered line. Listeners hear of
 * changes once per microtask.
 *
 * Line ids are consecutive, and lines leave the buffer only from its front (eviction), so a
 * buffered line's index is its id minus the first buffered line's id.
 */
export class LogStore implements LogSource {
  private readonly maxBytes: number;
  private logFile: string;
  private fd: number | null;
  private lines: LogLine[] = [];
  /** Each buffered line's entry, by index into `lines`. */
  private entryOf: Entry[] = [];
  private bytes = 0;
  private nextId = 0;
  /** Per filter key, the entry its next continuation joins. */
  private readonly entries = new Map<string, Entry>();
  private version = 0;
  /** The width every label is padded to: see {@link labelWidth}. */
  private width = 0;
  private notifying = false;
  private readonly listeners = new Set<() => void>();
  /** The views with subscribers, which hear of every line. */
  private readonly views = new Set<LogView>();
  /** See {@link LogSource.getLayoutEpoch}: moved by a wider label, which re-pads every line. */
  private layoutEpoch = 0;

  constructor(opts: { logFile: string; maxBytes?: number }) {
    this.maxBytes = opts.maxBytes ?? DEFAULT_LOG_BYTES;
    this.logFile = opts.logFile;
    // The session's folder is made here, once a session is starting for sure.
    fs.mkdirSync(path.dirname(this.logFile), { recursive: true });
    this.fd = fs.openSync(this.logFile, 'w');
  }

  /**
   * Buffers a line and writes it to the logfile. The buffer gets the text with its tabs expanded;
   * the logfile gets it as it arrived, with the stamp and the label, colors stripped.
   */
  append(input: Omit<LogLine, 'id'>): void {
    const open = this.entries.get(input.filterKey);
    const continues = open !== undefined && (input.continues ?? INDENTED.test(input.text));
    const line: LogLine = {
      id: this.nextId++,
      service: input.service,
      text: expandTabs(input.text),
      isError: input.isError,
      at: input.at,
      ts: input.ts,
      showTs: input.showTs,
      label: input.label,
      filterKey: input.filterKey,
      continues,
    };
    this.write(
      `${line.ts} ${labelGutter({ name: line.label.name }, this.width)} ${stripAnsi(input.text)}\n`,
    );

    let entry = open;
    if (!continues || !entry) {
      entry = { startId: line.id };
      this.entries.set(line.filterKey, entry);
    }
    this.lines.push(line);
    this.entryOf.push(entry);
    this.bytes += lineBytes(line);
    for (const view of this.views) {
      view.onAppend(line, entry);
    }
    this.evict();
    this.bump();
  }

  /**
   * A view of the log for one screen, with its own filter and clear. The store keeps it current
   * while something subscribes to it; nothing needs to dispose of it.
   */
  createView(opts?: ViewOptions): LogView {
    return new LogView(
      {
        lines: () => this.lines,
        entryOf: () => this.entryOf,
        nextId: () => this.nextId,
        version: () => this.version,
        layoutEpoch: () => this.layoutEpoch,
        follow: (view) => this.views.add(view),
        unfollow: (view) => this.views.delete(view),
        countRows: (line, cols, mode) => this.countRows(line, cols, mode),
        wrapLineRows: (line, cols, mode) => this.wrapLineRows(line, cols, mode),
      },
      opts,
    );
  }

  /** How many views the store keeps current: one per mounted screen. */
  get followedViews(): number {
    return this.views.size;
  }

  getLogFile(): string {
    return this.logFile;
  }

  /** Closes the logfile; nothing more is written to it. */
  async close(): Promise<void> {
    if (this.fd !== null) {
      const fd = this.fd;
      this.fd = null;
      await new Promise<void>((resolve) => fs.close(fd, () => resolve()));
    }
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  getVersion(): number {
    return this.version;
  }

  getLayoutEpoch(): number {
    return this.layoutEpoch;
  }

  getVisibleLines(): readonly LogLine[] {
    return this.lines;
  }

  countRows(line: LogLine, cols: number, mode: TimestampMode): number {
    return countRows(line, cols, mode, this.width);
  }

  wrapLineRows(line: LogLine, cols: number, mode: TimestampMode): WrappedRow[] {
    return wrapLineRows(line, cols, mode, this.width);
  }

  /**
   * The width every line's label is padded to when it is drawn: the longest name among
   * stackctl's own labels, the session's services and its infra services so far. A label
   * appended without being counted is never cut, and overflows.
   */
  get labelWidth(): number {
    return this.width;
  }

  /**
   * Counts `names` (as their labels read: `stackctl`, `api`, `infra:db`) in
   * {@link labelWidth}. A wider one re-pads every line, drawn or not; the logfile pads from then on.
   */
  addLabels(names: Iterable<string>): void {
    let width = this.width;
    for (const name of names) {
      width = Math.max(width, stringWidth(name));
    }
    if (width !== this.width) {
      this.width = width;
      this.layoutEpoch++;
      this.bump();
    }
  }

  private write(text: string): void {
    if (this.fd === null) {
      return;
    }
    try {
      fs.writeSync(this.fd, text);
    } catch {
      // The logfile is a record of the screen, not the session's lifeline: a full disk or a
      // vanished volume must not take the session down with it.
    }
  }

  /**
   * Bumps the version now and tells the listeners once, after the current microtask. A listener
   * that throws is skipped over, so it never surfaces as an uncaught error that ends the session.
   */
  private bump(): void {
    this.version++;
    for (const view of this.views) {
      view.bump();
    }
    if (this.notifying) {
      return;
    }
    this.notifying = true;
    queueMicrotask(() => {
      this.notifying = false;
      callEach(this.listeners, undefined);
    });
  }

  /** Drops the oldest lines once the buffer is over budget, down to a slack below it. */
  private evict(): void {
    if (this.bytes <= this.maxBytes) {
      return;
    }
    const target = this.maxBytes - Math.floor(this.maxBytes / EVICTION_SLACK);
    let count = 0;
    // The newest line always stays, even when it alone is over budget.
    while (this.bytes > target && count < this.lines.length - 1) {
      this.bytes -= lineBytes(this.lines[count]!);
      count++;
    }
    if (count === 0) {
      return;
    }
    const lines = this.lines.splice(0, count);
    const entries = this.entryOf.splice(0, count);
    for (const view of this.views) {
      view.onEvict(lines, entries);
    }
  }
}
