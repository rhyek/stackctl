import { Readable, Writable } from 'node:stream';

/** A web UI tab's terminal, as Ink sees it: a TTY stdin and stdout over the tab's socket. */
export interface TabStreams {
  stdin: NodeJS.ReadStream;
  stdout: NodeJS.WriteStream;
  /** The tab's terminal changed size: Ink re-lays-out on the `resize` this emits. */
  resize(cols: number, rows: number): void;
  /** What the tab's terminal typed: keys, mouse reports and pastes, as raw input. */
  input(data: string): void;
  /** Ends both streams; nothing is forwarded after this. */
  destroy(): void;
}

/**
 * Streams that present as a terminal of `size`, for an Ink instance rendering into a browser tab:
 * what Ink writes goes to `write`, and what the tab types is fed in through `input`. They report
 * `isTTY`, so Ink renders interactively, takes raw keys and follows resizes.
 */
export function createTabStreams(
  size: { cols: number; rows: number },
  write: (chunk: string) => void,
): TabStreams {
  let destroyed = false;
  const stdout = Object.assign(
    new Writable({
      decodeStrings: false,
      write(chunk: string | Buffer, _encoding, callback) {
        if (!destroyed) {
          // A terminal's line discipline (ONLCR) sends each line feed as CR LF; Ink counts on it.
          write(
            (typeof chunk === 'string' ? chunk : chunk.toString('utf8')).replaceAll('\n', '\r\n'),
          );
        }
        callback();
      },
    }),
    {
      isTTY: true,
      columns: size.cols,
      rows: size.rows,
      getColorDepth: () => 24,
      hasColors: () => true,
    },
  );
  const stdin = Object.assign(new Readable({ read() {} }), {
    isTTY: true,
    isRaw: false,
    setRawMode(mode: boolean) {
      stdin.isRaw = mode;
      return stdin;
    },
    ref() {
      return stdin;
    },
    unref() {
      return stdin;
    },
  });
  return {
    stdin: stdin as unknown as NodeJS.ReadStream,
    stdout: stdout as unknown as NodeJS.WriteStream,
    resize(cols, rows) {
      if (destroyed || (cols === stdout.columns && rows === stdout.rows)) {
        return;
      }
      stdout.columns = cols;
      stdout.rows = rows;
      stdout.emit('resize');
    },
    input(data) {
      if (!destroyed) {
        stdin.push(data);
      }
    },
    destroy() {
      destroyed = true;
      stdin.destroy();
      stdout.destroy();
    },
  };
}
