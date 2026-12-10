import { filterTerms, normalize } from '../tui/text-cells';
import { callEach } from '../util';
import type { Entry, LogSource } from './log-store';
import type { LogFilter, LogLine, TimestampMode, WrappedRow } from './types';

/** What a view reads of its store: the buffer, each line's entry, and the layout. */
export interface ViewHost {
  /** The buffered lines, oldest first; the store's own array, changed in place. */
  lines(): readonly LogLine[];
  /** Each buffered line's entry, by index into `lines()`. */
  entryOf(): readonly Entry[];
  /** The id the next appended line gets. */
  nextId(): number;
  /** The buffer's version: it changes whenever its lines or their layout do. */
  version(): number;
  /** The buffer's layout epoch ({@link LogSource.getLayoutEpoch}). */
  layoutEpoch(): number;
  /** Has the store tell the view of each line from now on; `unfollow` stops it. */
  follow(view: LogView): void;
  unfollow(view: LogView): void;
  countRows(line: LogLine, cols: number, mode: TimestampMode): number;
  wrapLineRows(line: LogLine, cols: number, mode: TimestampMode): WrappedRow[];
}

interface ActiveFilter {
  terms: string[];
  service: string | undefined;
}

function matches(line: LogLine, filter: ActiveFilter): boolean {
  if (filter.service !== undefined && line.service !== filter.service) {
    return false;
  }
  if (filter.terms.length === 0) {
    return true;
  }
  const haystack = normalize(`${line.filterKey} ${line.text}`);
  return filter.terms.every((term) => haystack.includes(term));
}

/** The index of the first line in `lines` (in id order) whose id is above `id`. */
export function firstAfter(lines: readonly LogLine[], id: number): number {
  let lo = 0;
  let hi = lines.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (lines[mid]!.id <= id) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

/** How a view tells its listeners of changes. */
export interface ViewOptions {
  /**
   * The least time between two notices, in ms: changes in between are told once, together. A
   * screen's rendering follows its notices, so this caps how often it re-renders. 0 (the default)
   * tells them after the current microtask.
   */
  updateEveryMs?: number;
}

/**
 * One screen's view of the session's log: the store's lines, less what this screen cleared and
 * what its filter hides. The terminal and each web UI tab have their own, so one's filter or
 * clear never changes what another shows.
 *
 * A filter shows or hides whole entries: an entry is shown while any of its lines this view
 * counts (buffered, and not cleared) matches. Listeners hear of changes once per microtask.
 *
 * The store follows a view only while something subscribes to it, as a screen's viewport does
 * while it is mounted, and keeps it current line by line. A view nobody watches costs nothing,
 * needs no disposing, and catches up with the store when it is read.
 */
export class LogView implements LogSource {
  private filter: ActiveFilter | null = null;
  /** Lines below this id were cleared in this view. */
  private from = 0;
  /** The lines shown, or `null` for the store's own array: no filter, and nothing cleared. */
  private shown: LogLine[] | null = null;
  /** Per entry, how many of its counted lines match the filter; only entries above zero. */
  private readonly matching = new Map<Entry, number>();
  private version = 0;
  private notifying = false;
  /** Whether the store tells this view of each line: while it has subscribers. */
  private followed = false;
  /** The store's version this view was last brought up to, while not followed. */
  private syncedAt = -1;
  /** Moved when this view's lines change other than at their ends: see {@link getLayoutEpoch}. */
  private layoutEpoch = 0;
  private readonly listeners = new Set<() => void>();

  /** When the listeners were last told, for a view with an update interval. */
  private lastTold = -Infinity;
  private readonly updateEveryMs: number;

  constructor(
    private readonly host: ViewHost,
    opts: ViewOptions = {},
  ) {
    this.updateEveryMs = opts.updateEveryMs ?? 0;
  }

  /** Shows only the lines `filter` matches, whole entries at a time; `null` shows every line. */
  applyFilter(filter: LogFilter | null): void {
    const terms = filter ? filterTerms(filter.text) : [];
    const service = filter?.service;
    this.filter = terms.length > 0 || service !== undefined ? { terms, service } : null;
    this.rebuild();
    this.bump();
  }

  /** Hides every line buffered so far, in this view only. The buffer and the logfile keep them. */
  clear(): void {
    this.from = this.host.nextId();
    this.rebuild();
    this.bump();
  }

  /** Listens for changes; the store follows the view from the first subscriber to the last. */
  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    if (!this.followed) {
      this.catchUp();
      this.followed = true;
      this.host.follow(this);
    }
    return () => {
      this.listeners.delete(fn);
      if (this.listeners.size === 0 && this.followed) {
        this.followed = false;
        this.syncedAt = this.host.version();
        this.host.unfollow(this);
      }
    };
  }

  getVersion(): number {
    this.catchUp();
    return this.version;
  }

  getVisibleLines(): readonly LogLine[] {
    this.catchUp();
    return this.shown ?? this.host.lines();
  }

  getLayoutEpoch(): number {
    this.catchUp();
    // Both only ever grow, so their sum moves whenever either does.
    return this.host.layoutEpoch() + this.layoutEpoch;
  }

  countRows(line: LogLine, cols: number, mode: TimestampMode): number {
    return this.host.countRows(line, cols, mode);
  }

  wrapLineRows(line: LogLine, cols: number, mode: TimestampMode): WrappedRow[] {
    return this.host.wrapLineRows(line, cols, mode);
  }

  /** The store appended `line` of `entry` (already in its buffer). The store bumps the view. */
  onAppend(line: LogLine, entry: Entry): void {
    if (!this.filter) {
      this.shown?.push(line);
      return;
    }
    const wasShown = this.matching.has(entry);
    if (matches(line, this.filter)) {
      this.matching.set(entry, (this.matching.get(entry) ?? 0) + 1);
    }
    if (wasShown) {
      this.shown!.push(line);
    } else if (this.matching.has(entry)) {
      this.reveal(entry);
    }
  }

  /** The store evicted `lines` (with their `entries`) from its front. The store bumps the view. */
  onEvict(lines: readonly LogLine[], entries: readonly Entry[]): void {
    const hidden = new Set<Entry>();
    if (this.filter) {
      lines.forEach((line, i) => {
        const entry = entries[i]!;
        if (line.id < this.from || !matches(line, this.filter!)) {
          return;
        }
        const left = this.matching.get(entry)! - 1;
        if (left === 0) {
          this.matching.delete(entry);
          hidden.add(entry);
        } else {
          this.matching.set(entry, left);
        }
      });
    }
    if (this.shown === null) {
      return;
    }
    const buffered = this.host.lines();
    if (!this.filter && (buffered.length === 0 || buffered[0]!.id >= this.from)) {
      // The cleared lines are all gone from the buffer: the store's own array is this view again.
      this.shown = null;
      return;
    }
    if (buffered.length > 0) {
      this.shown.splice(0, firstAfter(this.shown, buffered[0]!.id - 1));
    }
    if (hidden.size > 0) {
      this.layoutEpoch++;
      const firstId = buffered[0]!.id;
      const entryOf = this.host.entryOf();
      this.shown = this.shown.filter((line) => !hidden.has(entryOf[line.id - firstId]!));
    }
  }

  /**
   * Bumps the version now and tells the listeners once: after the current microtask, or, with an
   * update interval, no sooner than that long after they were last told.
   */
  bump(): void {
    if (!this.followed) {
      this.syncedAt = this.host.version();
    }
    this.version++;
    if (this.notifying) {
      return;
    }
    this.notifying = true;
    const tell = () => {
      this.notifying = false;
      this.lastTold = Date.now();
      callEach(this.listeners, undefined);
    };
    const wait = this.lastTold + this.updateEveryMs - Date.now();
    if (wait > 0) {
      setTimeout(tell, wait).unref();
    } else {
      queueMicrotask(tell);
    }
  }

  /** Brings a view nobody follows up to the store, when the store has changed since. */
  private catchUp(): void {
    if (!this.followed && this.syncedAt !== this.host.version()) {
      this.rebuild();
      this.syncedAt = this.host.version();
      this.version++;
    }
  }

  /** The index into the buffer of the first line this view counts. */
  private firstCounted(): number {
    const lines = this.host.lines();
    return lines.length === 0 ? 0 : Math.max(0, Math.min(lines.length, this.from - lines[0]!.id));
  }

  /** Recomputes what this view shows from the buffer, for a new filter or clear mark. */
  private rebuild(): void {
    this.layoutEpoch++;
    const lines = this.host.lines();
    const entryOf = this.host.entryOf();
    const start = this.firstCounted();
    this.matching.clear();
    if (!this.filter) {
      const cleared = lines.length === 0 ? this.from > 0 : this.from > lines[0]!.id;
      this.shown = cleared ? lines.slice(start) : null;
      return;
    }
    for (let i = start; i < lines.length; i++) {
      if (matches(lines[i]!, this.filter)) {
        const entry = entryOf[i]!;
        this.matching.set(entry, (this.matching.get(entry) ?? 0) + 1);
      }
    }
    const shown: LogLine[] = [];
    for (let i = start; i < lines.length; i++) {
      if (this.matching.has(entryOf[i]!)) {
        shown.push(lines[i]!);
      }
    }
    this.shown = shown;
  }

  /**
   * Shows an entry the filter hid until its newest line matched: its counted lines, merged into
   * the shown lines in buffer order.
   */
  private reveal(entry: Entry): void {
    const lines = this.host.lines();
    const entryOf = this.host.entryOf();
    const firstId = lines[0]!.id;
    const revealed: LogLine[] = [];
    const start = Math.max(this.firstCounted(), entry.startId - firstId);
    for (let i = start; i < lines.length; i++) {
      if (entryOf[i] === entry) {
        revealed.push(lines[i]!);
      }
    }
    const shown = this.shown!;
    const tail = shown.splice(firstAfter(shown, revealed[0]!.id - 1));
    if (tail.length > 0) {
      // Lines go in among those already shown, not only at the end.
      this.layoutEpoch++;
    }
    let t = 0;
    for (const line of revealed) {
      while (t < tail.length && tail[t]!.id < line.id) {
        shown.push(tail[t++]!);
      }
      shown.push(line);
    }
    while (t < tail.length) {
      shown.push(tail[t++]!);
    }
  }
}
