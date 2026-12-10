import React from 'react';
import { render } from 'ink';
import type { RawData, WebSocket } from 'ws';
import type { Session } from '../session/session';
import { RunScreen, WEB_UPDATE_MS } from '../tui/RunScreen';
import { CLOSE, parseClientMessage } from './protocol';
import { createTabStreams } from './streams';

/** A browser tab connected to the web UI. */
export interface Tab {
  /** Pings the tab, or cuts it off when it didn't answer the last ping: its peer is gone. */
  heartbeat(): void;
  /** Ends the tab with `code`, cutting it off if it doesn't answer; resolves once it is gone. */
  end(code: number): Promise<void>;
}

/** How long a tab has to answer a close before it is cut off. */
const CLOSE_GRACE_MS = 250;

/**
 * How often a tab's screen is drawn at most: as often as it takes the log's changes. Each frame
 * goes over the network, so a busy log would otherwise send several times as much.
 */
const TAB_MAX_FPS = 1000 / WEB_UPDATE_MS;

/** A frame's text, however `ws` handed it over. */
function textOf(data: RawData): string {
  if (Array.isArray(data)) {
    return Buffer.concat(data).toString('utf8');
  }
  return (Buffer.isBuffer(data) ? data : Buffer.from(data)).toString('utf8');
}

/**
 * Serves a run screen over `session` to the tab at the other end of `ws`. The screen is mounted at
 * the tab's first size; then keys and sizes come up, and what the screen draws goes down, one
 * frame per turn. The screen is a view of the session: it never starts or quits it. A screen that
 * fails ends its own tab, never the session, and the page reconnects. `onGone` is called once the
 * tab is gone, however it ended.
 */
export function openTab(ws: WebSocket, session: Session, onGone: () => void): Tab {
  let screen: Screen | null = null;
  let gone = false;
  let answered = true;
  let pending = '';

  const flush = () => {
    if (pending !== '' && ws.readyState === ws.OPEN) {
      ws.send(Buffer.from(pending, 'utf8'));
    }
    pending = '';
  };
  const write = (chunk: string) => {
    if (pending === '') {
      setImmediate(flush);
    }
    pending += chunk;
  };

  const release = () => {
    if (!gone) {
      gone = true;
      screen?.unmount();
      screen = null;
      onGone();
    }
  };
  const closed = new Promise<void>((resolve) => ws.once('close', () => resolve()));
  void closed.then(release);

  const end = (code: number) => {
    release();
    ws.close(code);
    setTimeout(() => ws.terminate(), CLOSE_GRACE_MS).unref();
    return closed;
  };

  ws.on('pong', () => (answered = true));
  ws.on('error', () => {
    /* a dropped socket: its close follows */
  });
  ws.on('message', (data, isBinary) => {
    const message = isBinary || gone ? null : parseClientMessage(textOf(data));
    if (message?.type === 'input') {
      screen?.input(message.data);
    } else if (message?.type === 'resize') {
      if (screen) {
        screen.resize(message.cols, message.rows);
        return;
      }
      try {
        screen = mountScreen(session, message, write, () => void end(CLOSE.screenFailed));
      } catch {
        void end(CLOSE.screenFailed);
      }
    }
  });

  return {
    heartbeat() {
      if (!answered) {
        ws.terminate();
        return;
      }
      answered = false;
      ws.ping();
    },
    end,
  };
}

/** A tab's run screen: one Ink instance over the session, drawn into the tab. */
interface Screen {
  resize(cols: number, rows: number): void;
  input(data: string): void;
  unmount(): void;
}

/** Mounts a run screen at `size`, its output to `write`; `onFailed` if it fails to render. */
function mountScreen(
  session: Session,
  size: { cols: number; rows: number },
  write: (chunk: string) => void,
  onFailed: () => void,
): Screen {
  const streams = createTabStreams(size, write);
  const instance = render(React.createElement(RunScreen, { session, host: 'web' }), {
    stdin: streams.stdin,
    stdout: streams.stdout,
    stderr: streams.stdout,
    alternateScreen: true,
    exitOnCtrlC: false,
    patchConsole: false,
    interactive: true,
    maxFps: TAB_MAX_FPS,
    kittyKeyboard: { mode: 'disabled' },
  });
  let mounted = true;
  // A render error unmounts this instance alone (Ink's error boundary): the tab goes with it.
  instance.waitUntilExit().catch(() => {
    if (mounted) {
      onFailed();
    }
  });
  return {
    resize: (cols, rows) => streams.resize(cols, rows),
    input: (data) => streams.input(data),
    unmount() {
      if (mounted) {
        mounted = false;
        instance.unmount();
        streams.destroy();
      }
    },
  };
}
