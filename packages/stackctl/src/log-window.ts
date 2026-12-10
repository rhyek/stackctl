/**
 * Variable-height virtualization for the log viewport, anchored at the bottom.
 *
 * Given where every line's rendered rows fall (a {@link RowLayout}), the pane height, and how far
 * the view is scrolled up from the newest output, this returns just the slice of lines that
 * intersect the visible window (plus how many rendered rows of the first/last line spill past the
 * top/bottom edges). The caller renders only that slice — never the whole buffer — which is what
 * keeps a huge log cheap to draw, the same idea as a windowed/virtualized list on the web.
 *
 * Finding the slice is cheap too: a layout answers in running totals, by binary search, and a
 * {@link RowIndex} keeps one up to date as lines arrive and leave, counting only those.
 *
 * `scrollOffset` is measured in rendered rows from the bottom: `0` follows the
 * newest output; `maxScroll` pins the very top.
 */
export type LogWindow = {
  /** First visible line (inclusive). */
  startIndex: number;
  /** Last visible line (exclusive). */
  endIndex: number;
  /** Rendered rows of the first visible line hidden above the top edge. */
  topClip: number;
  /** Rendered rows of the last visible line hidden below the bottom edge. */
  bottomClip: number;
  /** Total rendered rows across every line. */
  totalRows: number;
  /** Largest valid `scrollOffset` (rows of history above the viewport). */
  maxScroll: number;
};

/** Where a list of lines' rendered rows fall, as running totals. */
export interface RowLayout {
  /** How many lines. */
  readonly length: number;
  /** Rendered rows across every line. */
  readonly totalRows: number;
  /** Rendered rows of the lines before line `i` (`0 ≤ i ≤ length`). */
  rowsBefore(i: number): number;
  /** The line rendered row `row` belongs to (`0 ≤ row < totalRows`). */
  lineAt(row: number): number;
}

/** Rendered rows of line `i`. */
function rowsOf(layout: RowLayout, i: number): number {
  return layout.rowsBefore(i + 1) - layout.rowsBefore(i);
}

/**
 * The first `i` in `[0, length)` whose running total through it, `ends(i)`, is above `row`: the line
 * the row belongs to, past any line of no rows.
 */
function search(length: number, row: number, ends: (i: number) => number): number {
  let lo = 0;
  let hi = length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (ends(mid) > row) {
      hi = mid;
    } else {
      lo = mid + 1;
    }
  }
  return lo;
}

/**
 * The layout of a log's shown lines in one width and timestamp mode, kept up to date from one
 * update to the next. Lines leave from the front of a log and arrive at its end, so {@link sync}
 * drops the first and counts only the last; anything else (a new width or label width, a filter,
 * a clear) comes with a new `key`, and every line is counted again.
 */
export class RowIndex implements RowLayout {
  /** The line ids indexed, in order; the live ones from `start`. */
  private ids: number[] = [];
  /** Running row totals through each line, from the first line ever indexed since a rebuild. */
  private ends: number[] = [];
  /** The first live entry: entries before it were evicted. */
  private start = 0;
  private key: string | null = null;
  private laidOut = 0;
  private added = 0;

  /**
   * Moves each time every line is counted afresh (a new key, or lines that changed other than at
   * their ends). Between two moves, {@link rowsAdded} says how far the end has grown.
   */
  get generation(): number {
    return this.laidOut;
  }

  /**
   * Rendered rows of the lines appended since the index was last laid out afresh: what a view
   * scrolled up away from the end has had added below it, whatever left from the front meanwhile.
   */
  get rowsAdded(): number {
    return this.added;
  }

  get length(): number {
    return this.ids.length - this.start;
  }

  get totalRows(): number {
    return this.length === 0 ? 0 : this.ends[this.ends.length - 1]! - this.origin();
  }

  rowsBefore(i: number): number {
    return i <= 0 ? 0 : this.ends[this.start + i - 1]! - this.origin();
  }

  lineAt(row: number): number {
    const origin = this.origin();
    return search(this.length, row, (i) => this.ends[this.start + i]! - origin);
  }

  /**
   * Brings the index to `lines` (in id order) under `key`, counting a line's rows with `count`
   * only when it wasn't indexed before.
   */
  sync<L extends { id: number }>(
    lines: readonly L[],
    key: string,
    count: (line: L) => number,
  ): void {
    if (key !== this.key || !this.extend(lines, count)) {
      this.ids = [];
      this.ends = [];
      this.start = 0;
      this.key = key;
      this.laidOut++;
      this.added = 0;
      this.append(lines, 0, count);
    }
  }

  /** The running total the live lines count from. */
  private origin(): number {
    return this.start === 0 ? 0 : this.ends[this.start - 1]!;
  }

  /**
   * Drops the lines evicted from the front and counts the ones appended at the end; `false` when
   * `lines` aren't the indexed ones with lines gone from the front and added at the end.
   */
  private extend<L extends { id: number }>(
    lines: readonly L[],
    count: (line: L) => number,
  ): boolean {
    if (lines.length === 0) {
      this.start = this.ids.length;
      return true;
    }
    const first = lines[0]!.id;
    while (this.start < this.ids.length && this.ids[this.start]! < first) {
      this.start++;
    }
    const live = this.length;
    if (
      live > 0 &&
      (this.ids[this.start] !== first ||
        lines.length < live ||
        lines[live - 1]!.id !== this.ids[this.ids.length - 1])
    ) {
      // oxfmt-ignore
      return false;
    }
    this.compact();
    this.append(lines, live, count);
    return true;
  }

  private append<L extends { id: number }>(
    lines: readonly L[],
    from: number,
    count: (line: L) => number,
  ): void {
    let total = this.ends.length === 0 ? 0 : this.ends[this.ends.length - 1]!;
    for (let i = from; i < lines.length; i++) {
      const rows = count(lines[i]!);
      total += rows;
      this.added += rows;
      this.ids.push(lines[i]!.id);
      this.ends.push(total);
    }
  }

  /** Lets go of evicted entries once they are most of the arrays. */
  private compact(): void {
    if (this.start < 1024 || this.start * 2 < this.ids.length) {
      return;
    }
    const origin = this.origin();
    this.ids = this.ids.slice(this.start);
    this.ends = this.ends.slice(this.start).map((end) => end - origin);
    this.start = 0;
  }
}

export function computeWindow(
  layout: RowLayout,
  paneHeight: number,
  scrollOffset: number,
): LogWindow {
  const totalRows = layout.totalRows;
  const maxScroll = Math.max(0, totalRows - Math.max(0, paneHeight));

  if (totalRows === 0 || paneHeight <= 0) {
    return { startIndex: 0, endIndex: 0, topClip: 0, bottomClip: 0, totalRows, maxScroll };
  }

  const offset = Math.min(Math.max(0, scrollOffset), maxScroll);
  const windowEnd = totalRows - offset; // exclusive bottom edge, in flat row space
  const windowStart = Math.max(0, windowEnd - paneHeight); // inclusive top edge

  // The line whose row-range contains the top edge, and the one with the last visible row.
  const startIndex = layout.lineAt(windowStart);
  const endIndex = layout.lineAt(windowEnd - 1) + 1;
  return {
    startIndex,
    endIndex,
    topClip: windowStart - layout.rowsBefore(startIndex),
    bottomClip: layout.rowsBefore(endIndex) - windowEnd,
    totalRows,
    maxScroll,
  };
}

/**
 * Flattens the windowed lines into exactly the rendered rows that fit the pane,
 * clipping the partially-visible first/last lines. `wrap` turns a line into its
 * rendered rows (called only for the handful of lines actually on screen).
 */
export function windowRows<T, R = string>(
  lines: readonly T[],
  window: LogWindow,
  wrap: (line: T, index: number) => readonly R[],
): R[] {
  const out: R[] = [];
  for (let i = window.startIndex; i < window.endIndex; i++) {
    const rows = wrap(lines[i]!, i);
    const from = i === window.startIndex ? window.topClip : 0;
    const to = i === window.endIndex - 1 ? rows.length - window.bottomClip : rows.length;
    for (let r = from; r < to; r++) {
      out.push(rows[r]!);
    }
  }
  return out;
}

/**
 * The viewport's bottom edge as a position in the *lines* rather than in rendered rows: the line
 * the edge falls in, and how many of that line's rows are hidden below it. Unlike a row offset
 * this survives a change of layout — when the timestamp gutter narrows and wrapped lines take
 * fewer rows, the same anchor names the same content.
 */
export type BottomAnchor = {
  /** Index of the line at the bottom edge (`-1` for an empty buffer). */
  line: number;
  /** Rows of that line hidden below the edge (`0` = its last row is the last visible row). */
  clip: number;
};

/** Locate the bottom edge for `scrollOffset` (rows from the bottom) in a layout. */
export function bottomAnchor(layout: RowLayout, scrollOffset: number): BottomAnchor {
  const total = layout.totalRows;
  if (total === 0) {
    return { line: -1, clip: 0 };
  }
  const offset = Math.max(0, scrollOffset);
  if (offset >= total) {
    // Past the top: the oldest row, as computeWindow would clamp to.
    return { line: layout.lineAt(0), clip: 0 };
  }
  // The last visible row, counted from the top.
  const row = total - 1 - offset;
  const line = layout.lineAt(row);
  return { line, clip: layout.rowsBefore(line + 1) - 1 - row };
}

/** The row offset that puts `anchor` at the bottom edge in a layout (the inverse of {@link bottomAnchor}). */
export function anchorOffset(layout: RowLayout, anchor: BottomAnchor): number {
  if (anchor.line < 0 || anchor.line >= layout.length) {
    return 0;
  }
  const below = layout.totalRows - layout.rowsBefore(anchor.line + 1);
  // The line may have fewer rows in this layout than where the anchor was taken.
  return below + Math.min(anchor.clip, Math.max(0, rowsOf(layout, anchor.line) - 1));
}

/** Re-express a row offset taken in layout `from` in layout `to`, keeping the same bottom edge. */
export function convertOffset(from: RowLayout, to: RowLayout, scrollOffset: number): number {
  return anchorOffset(to, bottomAnchor(from, scrollOffset));
}
