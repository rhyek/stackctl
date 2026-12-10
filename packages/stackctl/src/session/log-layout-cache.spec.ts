import { expect, test, vi } from 'vitest';
import * as wrapRows from '../wrap-rows';
import { countRows } from './log-layout';
import type { LogLine } from './types';

// Every row count passes through `countWrappedRows`; counting its calls shows what was cached.
vi.mock('../wrap-rows', async (importOriginal) => {
  const original = await importOriginal<typeof import('../wrap-rows')>();
  return { ...original, countWrappedRows: vi.fn(original.countWrappedRows) };
});

function line(text: string): LogLine {
  return {
    id: 0,
    service: 'api',
    text,
    isError: false,
    at: 0,
    ts: '2026-09-06 08:00:00',
    showTs: true,
    label: { name: 'api' },
    filterKey: 'api',
    continues: false,
  };
}

test('screens of two widths keep their row counts side by side', () => {
  const counted = vi.mocked(wrapRows.countWrappedRows);
  const l = line(`x${' word'.repeat(60)}`);
  const narrow = countRows(l, 80, 'date', 6);
  const wide = countRows(l, 140, 'date', 6);
  counted.mockClear();
  // The terminal at one width and a web UI tab at another repaint in turn.
  for (let i = 0; i < 3; i++) {
    expect(countRows(l, 80, 'date', 6)).toBe(narrow);
    expect(countRows(l, 140, 'date', 6)).toBe(wide);
  }
  expect(counted).not.toHaveBeenCalled();
});

test('a new label width counts again', () => {
  const counted = vi.mocked(wrapRows.countWrappedRows);
  const l = line(`x${' word'.repeat(60)}`);
  countRows(l, 80, 'date', 6);
  counted.mockClear();
  countRows(l, 80, 'date', 12);
  expect(counted).toHaveBeenCalledTimes(1);
});
