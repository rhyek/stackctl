import { expect, test, vi } from 'vitest';
import { createTabStreams } from './streams';

test('stdout reports a TTY of the given size and forwards what is written', () => {
  const written: string[] = [];
  const tab = createTabStreams({ cols: 100, rows: 30 }, (chunk) => written.push(chunk));
  expect(tab.stdout.isTTY).toBe(true);
  expect(tab.stdout.columns).toBe(100);
  expect(tab.stdout.rows).toBe(30);
  tab.stdout.write('hello');
  tab.stdout.write(Buffer.from('é'));
  expect(written.join('')).toBe('helloé');
  tab.destroy();
});

test("stdout turns each line feed into CR LF, as a terminal's line discipline does", () => {
  const written: string[] = [];
  const tab = createTabStreams({ cols: 80, rows: 24 }, (chunk) => written.push(chunk));
  tab.stdout.write('one\ntwo\r\nthree\n');
  expect(written.join('')).toBe('one\r\ntwo\r\r\nthree\r\n');
  tab.destroy();
});

test('resize changes the size and emits resize, once per change', () => {
  const tab = createTabStreams({ cols: 80, rows: 24 }, () => {});
  const onResize = vi.fn();
  tab.stdout.on('resize', onResize);
  tab.resize(120, 40);
  tab.resize(120, 40);
  expect(tab.stdout.columns).toBe(120);
  expect(tab.stdout.rows).toBe(40);
  expect(onResize).toHaveBeenCalledTimes(1);
  tab.destroy();
});

test('stdin is a raw-mode TTY that reads what input gives it', async () => {
  const tab = createTabStreams({ cols: 80, rows: 24 }, () => {});
  expect(tab.stdin.isTTY).toBe(true);
  expect(() => tab.stdin.setRawMode(true)).not.toThrow();
  expect(tab.stdin.isRaw).toBe(true);
  tab.stdin.ref();
  tab.stdin.unref();
  const read = new Promise<string>((resolve) => {
    tab.stdin.once('readable', () => resolve(String(tab.stdin.read())));
  });
  tab.input('q');
  expect(await read).toBe('q');
  tab.destroy();
});

test('nothing is forwarded once destroyed', () => {
  const written: string[] = [];
  const tab = createTabStreams({ cols: 80, rows: 24 }, (chunk) => written.push(chunk));
  tab.destroy();
  tab.stdout.write('late');
  tab.input('late');
  expect(written).toEqual([]);
});
