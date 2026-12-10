import { describe, test, expect } from 'vitest';
import {
  type BottomAnchor,
  RowIndex,
  anchorOffset as anchorOffsetIn,
  bottomAnchor as bottomAnchorIn,
  computeWindow as computeWindowIn,
  convertOffset as convertOffsetIn,
  windowRows,
} from './log-window';

/** A layout of lines with these row counts. */
function rowLayout(counts: readonly number[]): RowIndex {
  const index = new RowIndex();
  index.sync(
    counts.map((rows, id) => ({ id, rows })),
    'counts',
    (line) => line.rows,
  );
  return index;
}

// The window functions take a layout of running row totals; these cases give each line's row count.
const computeWindow = (counts: number[], height: number, offset: number) =>
  computeWindowIn(rowLayout(counts), height, offset);
const bottomAnchor = (counts: number[], offset: number) =>
  bottomAnchorIn(rowLayout(counts), offset);
const anchorOffset = (counts: number[], anchor: BottomAnchor) =>
  anchorOffsetIn(rowLayout(counts), anchor);
const convertOffset = (from: number[], to: number[], offset: number) =>
  convertOffsetIn(rowLayout(from), rowLayout(to), offset);

describe('computeWindow', () => {
  test('returns an empty window for an empty buffer', () => {
    expect(computeWindow([], 10, 0)).toEqual({
      startIndex: 0,
      endIndex: 0,
      topClip: 0,
      bottomClip: 0,
      totalRows: 0,
      maxScroll: 0,
    });
  });

  test('shows every line when the buffer is shorter than the pane', () => {
    const w = computeWindow([1, 1, 1], 10, 0);
    expect(w).toEqual({
      startIndex: 0,
      endIndex: 3,
      topClip: 0,
      bottomClip: 0,
      totalRows: 3,
      maxScroll: 0,
    });
  });

  test('follows the newest rows when scrollOffset is 0 and the buffer overflows', () => {
    // 5 single-row lines, pane of 3 -> show the last 3 (indices 2,3,4).
    const w = computeWindow([1, 1, 1, 1, 1], 3, 0);
    expect(w.startIndex).toBe(2);
    expect(w.endIndex).toBe(5);
    expect(w.topClip).toBe(0);
    expect(w.bottomClip).toBe(0);
    expect(w.maxScroll).toBe(2);
  });

  test('scrolls up by whole rows', () => {
    const w = computeWindow([1, 1, 1, 1, 1], 3, 1);
    expect(w.startIndex).toBe(1);
    expect(w.endIndex).toBe(4);
    expect(w.topClip).toBe(0);
    expect(w.bottomClip).toBe(0);
  });

  test('shows the top of the buffer at maximum scroll', () => {
    const w = computeWindow([1, 1, 1, 1, 1], 3, 2);
    expect(w.startIndex).toBe(0);
    expect(w.endIndex).toBe(3);
    expect(w.topClip).toBe(0);
    expect(w.bottomClip).toBe(0);
  });

  test('clamps a scrollOffset beyond maxScroll', () => {
    const clamped = computeWindow([1, 1, 1, 1, 1], 3, 999);
    const atMax = computeWindow([1, 1, 1, 1, 1], 3, 2);
    expect(clamped).toEqual(atMax);
  });

  test('clips partial rows of wrapped (multi-row) lines at both edges', () => {
    // line0=3 rows, line1=1 row, line2=3 rows (total 7), pane 4, scrolled up 1.
    // flat window = rows [2,6): drop top 2 of line0, keep all line1, drop bottom 1 of line2.
    const w = computeWindow([3, 1, 3], 4, 1);
    expect(w.startIndex).toBe(0);
    expect(w.endIndex).toBe(3);
    expect(w.topClip).toBe(2);
    expect(w.bottomClip).toBe(1);
    expect(w.totalRows).toBe(7);
    expect(w.maxScroll).toBe(3);
  });

  test('follows correctly with wrapped lines (no clip at the bottom)', () => {
    // total 7, pane 4, follow -> rows [3,7): startIndex 1 (line1), no clips.
    const w = computeWindow([3, 1, 3], 4, 0);
    expect(w.startIndex).toBe(1);
    expect(w.endIndex).toBe(3);
    expect(w.topClip).toBe(0);
    expect(w.bottomClip).toBe(0);
  });

  test('renders nothing when the pane has zero height', () => {
    const w = computeWindow([1, 1, 1], 0, 0);
    expect(w.startIndex).toBe(w.endIndex);
    expect(w.maxScroll).toBe(3);
  });
});

describe('windowRows', () => {
  const wrap = (rows: string[]) => rows;

  test('flattens the visible lines into their rendered rows', () => {
    const lines = [['a'], ['b'], ['c']];
    const w = computeWindow([1, 1, 1], 10, 0);
    expect(windowRows(lines, w, wrap)).toEqual(['a', 'b', 'c']);
  });

  test('applies top and bottom clips to partially-visible wrapped lines', () => {
    const lines = [['a1', 'a2', 'a3'], ['b1'], ['c1', 'c2', 'c3']];
    // pane 4, scrolled up 1 -> drop top 2 of line0, keep line1, drop bottom 1 of line2.
    const w = computeWindow([3, 1, 3], 4, 1);
    expect(windowRows(lines, w, wrap)).toEqual(['a3', 'b1', 'c1', 'c2']);
  });

  test('never emits more rows than the pane height', () => {
    const lines = Array.from({ length: 100 }, (_, i) => [`line ${i}`]);
    const w = computeWindow(
      lines.map(() => 1),
      12,
      0,
    );
    expect(windowRows(lines, w, wrap)).toHaveLength(12);
  });
});

// The bottom edge of the viewport as a (line, rows-clipped-below) pair, and back to a row offset
// in another layout of the same lines — how the scroll position survives a change of gutter
// width (the timestamp switching between `HH:MM:SS` and the full date reflows wrapped lines).
describe('bottomAnchor / anchorOffset', () => {
  test('following (offset 0) anchors to the last line with nothing clipped', () => {
    expect(bottomAnchor([1, 3, 2], 0)).toEqual({ line: 2, clip: 0 });
  });

  test('an offset inside a wrapped line records how many of its rows are hidden', () => {
    // rows: line0=[0], line1=[1,2,3], line2=[4,5]; offset 3 hides rows 5,4,3 → edge is in line 1, 1 row of it hidden.
    expect(bottomAnchor([1, 3, 2], 3)).toEqual({ line: 1, clip: 1 });
    expect(bottomAnchor([1, 3, 2], 2)).toEqual({ line: 1, clip: 0 });
  });

  test('clamps an offset past the top to the oldest row', () => {
    expect(bottomAnchor([1, 3, 2], 99)).toEqual({ line: 0, clip: 0 });
  });

  test('an empty buffer anchors nowhere', () => {
    expect(bottomAnchor([], 5)).toEqual({ line: -1, clip: 0 });
    expect(anchorOffset([], { line: -1, clip: 0 })).toBe(0);
  });

  test('anchorOffset inverts bottomAnchor in the same layout', () => {
    const counts = [1, 3, 2, 1, 4];
    const total = counts.reduce((a, b) => a + b, 0);
    for (let offset = 0; offset < total; offset++) {
      expect(anchorOffset(counts, bottomAnchor(counts, offset))).toBe(offset);
    }
  });

  test('carries the same bottom edge into a layout where lines wrap differently', () => {
    // Line 1 takes 3 rows in the wide-gutter layout but 2 in the narrow one.
    const wide = [1, 3, 2];
    const narrow = [1, 2, 2];
    // Edge in line 1 with 1 row hidden → same in the narrow layout: offset = 2 (line 2) + 1.
    expect(convertOffset(wide, narrow, 3)).toBe(3);
    // Edge in line 1 with 2 rows hidden: the narrow line has only 2 rows, so the clip is capped at 1.
    expect(convertOffset(wide, narrow, 4)).toBe(3);
    // Following stays following.
    expect(convertOffset(wide, narrow, 0)).toBe(0);
    expect(convertOffset(narrow, wide, 0)).toBe(0);
  });

  test('scrolling one row at a time in the narrow layout never gets stuck', () => {
    const wide = [1, 3, 2, 5];
    const narrow = [1, 2, 1, 3];
    const seen = new Set<number>();
    for (let offset = 0; offset < 7; offset++) {
      const back = convertOffset(narrow, wide, offset);
      expect(seen.has(back), `offset ${String(offset)} maps onto an already-used wide offset`).toBe(
        false,
      );
      seen.add(back);
      // and round-trips
      expect(convertOffset(wide, narrow, back)).toBe(offset);
    }
  });
});

// The window functions as they were written over count arrays, one loop over every line each: the
// reference the running-total versions must agree with.
const reference = {
  computeWindow(rowCounts: readonly number[], paneHeight: number, scrollOffset: number) {
    let totalRows = 0;
    for (const count of rowCounts) {
      totalRows += count;
    }
    const maxScroll = Math.max(0, totalRows - Math.max(0, paneHeight));
    if (totalRows === 0 || paneHeight <= 0) {
      return { startIndex: 0, endIndex: 0, topClip: 0, bottomClip: 0, totalRows, maxScroll };
    }
    const offset = Math.min(Math.max(0, scrollOffset), maxScroll);
    const windowEnd = totalRows - offset;
    const windowStart = Math.max(0, windowEnd - paneHeight);
    let startIndex = 0;
    let endIndex = rowCounts.length;
    let topClip = 0;
    let bottomClip = 0;
    let cumulative = 0;
    for (let i = 0; i < rowCounts.length; i++) {
      const next = cumulative + rowCounts[i]!;
      if (cumulative <= windowStart && windowStart < next) {
        startIndex = i;
        topClip = windowStart - cumulative;
      }
      if (cumulative < windowEnd && windowEnd <= next) {
        endIndex = i + 1;
        bottomClip = next - windowEnd;
      }
      cumulative = next;
    }
    return { startIndex, endIndex, topClip, bottomClip, totalRows, maxScroll };
  },
  bottomAnchor(rowCounts: readonly number[], scrollOffset: number): BottomAnchor {
    let remaining = Math.max(0, scrollOffset);
    for (let i = rowCounts.length - 1; i >= 0; i--) {
      const count = rowCounts[i]!;
      if (remaining < count) {
        return { line: i, clip: remaining };
      }
      remaining -= count;
    }
    for (let i = 0; i < rowCounts.length; i++) {
      if (rowCounts[i]! > 0) {
        return { line: i, clip: 0 };
      }
    }
    return { line: -1, clip: 0 };
  },
  anchorOffset(rowCounts: readonly number[], anchor: BottomAnchor): number {
    if (anchor.line < 0 || anchor.line >= rowCounts.length) {
      return 0;
    }
    let offset = 0;
    for (let i = anchor.line + 1; i < rowCounts.length; i++) {
      offset += rowCounts[i]!;
    }
    return offset + Math.min(anchor.clip, Math.max(0, rowCounts[anchor.line]! - 1));
  },
};

/** A small PRNG, so a failure replays. */
function random(seed: number): () => number {
  let s = seed;
  return () => {
    s = (s * 1_103_515_245 + 12_345) % 2 ** 31;
    return s / 2 ** 31;
  };
}

describe('over running totals', () => {
  test('every function agrees with the one-loop reference, zero-row lines included', () => {
    const rand = random(11);
    for (let trial = 0; trial < 300; trial++) {
      const counts = Array.from({ length: Math.floor(rand() * 30) }, () =>
        rand() < 0.1 ? 0 : 1 + Math.floor(rand() * 4),
      );
      const total = counts.reduce((a, b) => a + b, 0);
      const layout = rowLayout(counts);
      for (const height of [0, 1, 3, 10, 50]) {
        for (let offset = -1; offset <= total + 2; offset++) {
          expect(computeWindowIn(layout, height, offset), `${String(counts)} h${String(height)} o${String(offset)}`).toEqual(reference.computeWindow(counts, height, offset)); // oxfmt-ignore
        }
      }
      for (let offset = -1; offset <= total + 2; offset++) {
        expect(bottomAnchorIn(layout, offset), `${String(counts)} o${String(offset)}`).toEqual(reference.bottomAnchor(counts, offset)); // oxfmt-ignore
      }
      for (let clip = 0; clip < 5; clip++) {
        for (let line = -1; line <= counts.length; line++) {
          expect(anchorOffsetIn(layout, { line, clip })).toBe(reference.anchorOffset(counts, { line, clip })); // oxfmt-ignore
        }
      }
    }
  });
});

describe('RowIndex', () => {
  type Line = { id: number; rows: number };
  const count = (line: Line) => line.rows;

  /** Checks the index against the lines' row counts, summed afresh. */
  function expectMatches(index: RowIndex, lines: Line[]): void {
    expect(index.length).toBe(lines.length);
    let before = 0;
    for (let i = 0; i < lines.length; i++) {
      expect(index.rowsBefore(i)).toBe(before);
      for (let row = before; row < before + lines[i]!.rows; row++) {
        expect(index.lineAt(row)).toBe(i);
      }
      before += lines[i]!.rows;
    }
    expect(index.rowsBefore(lines.length)).toBe(before);
    expect(index.totalRows).toBe(before);
  }

  test('follows appends at the end and evictions from the front, counting only new lines', () => {
    const rand = random(5);
    const index = new RowIndex();
    let lines: Line[] = [];
    let next = 0;
    let counted = 0;
    const counting = (line: Line) => {
      counted++;
      return count(line);
    };
    for (let step = 0; step < 400; step++) {
      const added = Math.floor(rand() * 20);
      for (let i = 0; i < added; i++) {
        lines.push({ id: next++, rows: 1 + Math.floor(rand() * 3) });
      }
      if (rand() < 0.3) {
        lines = lines.slice(Math.floor(rand() * Math.min(lines.length, 40)));
      }
      counted = 0;
      index.sync(lines, 'k', counting);
      expect(counted, `step ${String(step)}`).toBeLessThanOrEqual(added);
      expectMatches(index, lines);
    }
  });

  test('counts the rows added at the end, whatever leaves the front', () => {
    const index = new RowIndex();
    const line = (id: number) => ({ id, rows: 1 + (id % 3) });
    let lines = [0, 1, 2, 3].map(line);
    index.sync(lines, 'k', count);
    const generation = index.generation;
    const added = index.rowsAdded;
    // Two lines leave the front and two arrive: the total is back where it was.
    lines = [2, 3, 4, 5].map(line);
    index.sync(lines, 'k', count);
    expect(index.generation).toBe(generation);
    expect(index.rowsAdded - added).toBe(line(4).rows + line(5).rows);
    // A new key lays every line out afresh.
    index.sync(lines, 'other', count);
    expect(index.generation).toBe(generation + 1);
  });

  test('counts every line again for a new key', () => {
    const index = new RowIndex();
    const lines = [
      { id: 0, rows: 1 },
      { id: 1, rows: 2 },
    ];
    index.sync(lines, 'a', count);
    let counted = 0;
    index.sync(lines, 'b', (line) => {
      counted++;
      return line.rows * 2;
    });
    expect(counted).toBe(2);
    expect(index.totalRows).toBe(6);
  });

  test('rebuilds when the lines changed other than at the ends', () => {
    const index = new RowIndex();
    index.sync(
      [0, 1, 2, 3, 4].map((id) => ({ id, rows: 1 })),
      'k',
      count,
    );
    // A line taken out of the middle, one put back at the front, and every line gone.
    for (const changed of [
      [0, 1, 3, 4].map((id) => ({ id, rows: 1 })),
      [0, 1, 3, 4, 5].map((id) => ({ id, rows: 1 })),
      [-1, 0, 1, 2, 3, 4].map((id) => ({ id, rows: 2 })),
      [] as Line[],
    ]) {
      index.sync(changed, 'k', count);
      expectMatches(index, changed);
    }
  });
});
