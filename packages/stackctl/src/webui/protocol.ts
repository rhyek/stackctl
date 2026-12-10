// What a web UI tab and the session say over the socket.
//
// From the tab, text frames of JSON: its size (the first one mounts its screen) and what it
// typed. From the session, binary frames of the terminal's output, and nothing else: the code it
// closes the socket with says why the tab ended.

/** A tab's terminal size, the bounds of what a screen is drawn at. */
const MAX_CELLS = 1000;

/** What a tab sends. */
export type ClientMessage =
  | { type: 'resize'; cols: number; rows: number }
  | { type: 'input'; data: string };

/** The codes the session closes a tab's socket with, each telling the page what to do next. */
export const CLOSE = {
  /** The session ended: the page waits for the next one on the same address. */
  sessionEnded: 4000,
  /** The socket came from a page at another address: retrying can't help, so the page stops. */
  wrongOrigin: 4403,
  /** This tab's screen failed: the page reconnects and gets a new one. */
  screenFailed: 1011,
} as const;

const isCells = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_CELLS;

/** A tab's message, or `null` for anything that isn't one: it is ignored. */
export function parseClientMessage(text: string): ClientMessage | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null) {
    return null;
  }
  const message = value as Record<string, unknown>;
  if (message.type === 'resize' && isCells(message.cols) && isCells(message.rows)) {
    return { type: 'resize', cols: message.cols, rows: message.rows };
  }
  if (message.type === 'input' && typeof message.data === 'string') {
    return { type: 'input', data: message.data };
  }
  return null;
}
