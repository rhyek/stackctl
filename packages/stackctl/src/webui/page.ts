// The web UI's one page: xterm.js filling the window, and a socket to the session. Every URL in it
// is relative to the page, so it works on its own port and through the reverse proxy alike.
//
// The socket's first message is the terminal's size, which mounts the tab's screen; after that,
// keys and resizes go up and the screen's output comes down. When the session ends, or the socket
// drops, the page says so and keeps trying, so the next session on the same address shows up in
// the same tab.

import { CLOSE } from './protocol';

/** How long the page waits between attempts to reach the session. */
const RETRY_MS = 2000;

const SCRIPT = `
import { Terminal } from './assets/xterm.mjs';
import { FitAddon } from './assets/addon-fit.mjs';

const host = document.getElementById('terminal');
const term = new Terminal({
  fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
  fontSize: 13,
  scrollback: 0,
  allowProposedApi: true,
});
const fit = new FitAddon();
term.loadAddon(fit);
// The screen says a copy was made once it is sent; a browser may still refuse it (no clipboard on
// a page that isn't https or localhost, a frame without clipboard-write, Safari after the click).
const refused = document.getElementById('copy-refused');
let refusedTimer = 0;
const copyRefused = () => {
  refused.hidden = false;
  clearTimeout(refusedTimer);
  refusedTimer = setTimeout(() => (refused.hidden = true), 4000);
};
// A copy in the session reaches the browser as OSC 52. Only writes are honored: answering a read
// would type the browser's clipboard into the session as keys.
term.parser.registerOscHandler(52, (data) => {
  const payload = data.slice(data.indexOf(';') + 1);
  if (payload !== '' && payload !== '?') {
    try {
      const bytes = Uint8Array.from(atob(payload), (c) => c.charCodeAt(0));
      const text = new TextDecoder().decode(bytes);
      if (navigator.clipboard) {
        navigator.clipboard.writeText(text).catch(copyRefused);
      } else {
        copyRefused();
      }
    } catch {
      // not base64: nothing to copy
    }
  }
  return true;
});
term.open(host);
fit.fit();
term.focus();

const url = new URL('socket', location.href);
url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
let socket = null;
let live = false;
let notice = false;

const send = (message) => {
  if (socket && socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(message));
  }
};

// Leaves the screen the session drew, and says why: once, not on every retry that follows.
const say = (text) => {
  if (notice) {
    return;
  }
  notice = true;
  term.write('\\x1b[?1000l\\x1b[?1002l\\x1b[?1003l\\x1b[?1006l\\x1b[?1049l\\x1b[0m\\r\\n\\x1b[2m' + text + '\\x1b[0m\\r\\n');
};

function connect() {
  socket = new WebSocket(url);
  socket.binaryType = 'arraybuffer';
  socket.onopen = () => {
    live = true;
    notice = false;
    term.reset();
    send({ type: 'resize', cols: term.cols, rows: term.rows });
  };
  socket.onmessage = (event) => term.write(new Uint8Array(event.data));
  socket.onclose = (event) => {
    // Refused for this page's address: retrying would never work, so say why and stop.
    if (event.code === ${String(CLOSE.wrongOrigin)}) {
      say('The web UI refused this page: ' + event.reason + '. Open it at its own address.');
      return;
    }
    say(
      event.code === ${String(CLOSE.sessionEnded)}
        ? 'The session ended. Waiting for the next one…'
        : live
          ? 'Lost the session. Reconnecting…'
          : 'Waiting for the session…',
    );
    live = false;
    setTimeout(connect, ${String(RETRY_MS)});
  };
}

term.onData((data) => send({ type: 'input', data }));
term.onBinary((data) => send({ type: 'input', data }));
term.onResize(({ cols, rows }) => send({ type: 'resize', cols, rows }));
new ResizeObserver(() => fit.fit()).observe(host);
connect();
`;

/** The page, as served at the web UI's root. */
export function webuiPage(): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>stackctl</title>
<link rel="stylesheet" href="assets/xterm.css">
<style>
  html, body { margin: 0; height: 100%; background: #000; overflow: hidden; }
  #terminal { position: absolute; inset: 0; padding: 4px; box-sizing: border-box; }
  #copy-refused {
    position: absolute; top: 8px; right: 8px; padding: 6px 10px; border-radius: 4px;
    background: #5c1f1f; color: #fff; font: 13px ui-monospace, Menlo, Consolas, monospace;
  }
  #copy-refused[hidden] { display: none; }
</style>
</head>
<body>
<div id="terminal"></div>
<div id="copy-refused" role="alert" hidden>The browser didn't allow the copy.</div>
<script type="module">${SCRIPT}</script>
</body>
</html>
`;
}
