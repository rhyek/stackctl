import fs from 'node:fs';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { pathnameOf } from '../request-path';
import type { Session } from '../session/session';
import { webuiPage } from './page';
import { CLOSE } from './protocol';
import { frameAncestors, isAllowedHost, isSameOrigin } from './security';
import { type Tab, openTab } from './tab';

/** The session's web UI: its terminal UI, served to browsers on a loopback port. */
export interface WebuiServer {
  port: number;
  /** Tells every tab the session ended, then stops listening. */
  close(): Promise<void>;
}

/** The files the page loads, by the name it asks for them under `assets/`. Nothing else is served. */
const ASSETS: Record<string, { module: string; type: string }> = {
  'xterm.mjs': { module: '@xterm/xterm/lib/xterm.mjs', type: 'text/javascript; charset=utf-8' },
  'xterm.css': { module: '@xterm/xterm/css/xterm.css', type: 'text/css; charset=utf-8' },
  'addon-fit.mjs': {
    module: '@xterm/addon-fit/lib/addon-fit.mjs',
    type: 'text/javascript; charset=utf-8',
  },
};

/** How often a tab is pinged. */
const HEARTBEAT_MS = 30_000;

/** A tab's messages are keys and sizes: anything bigger is not one. */
const MAX_MESSAGE_BYTES = 1024 * 1024;

const assetCache = new Map<string, Buffer>();

function readAsset(name: string): Buffer {
  let body = assetCache.get(name);
  if (!body) {
    body = fs.readFileSync(fileURLToPath(import.meta.resolve(ASSETS[name]!.module)));
    assetCache.set(name, body);
  }
  return body;
}

function reply(res: http.ServerResponse, status: number, text: string): void {
  res.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(text);
}

/**
 * Starts the web UI on `127.0.0.1:port`. Each socket is a tab with a run screen of its own over
 * `session` ({@link openTab}), until it closes or the web UI does. Requests whose `Host` is
 * neither a loopback name nor under `domains` (the reverse proxy's) are refused, and so are
 * sockets from any page but the web UI's own. The page may be framed by `allowedOrigins`.
 *
 * The session that starts it closes it: each tab is then told the session ended.
 */
export async function startWebuiServer(opts: {
  port: number;
  session: Session;
  allowedOrigins: readonly string[];
  domains: readonly string[];
  /** How often a tab is pinged; one that misses a ping is dropped. */
  heartbeatMs?: number;
}): Promise<WebuiServer> {
  const { session, allowedOrigins, domains } = opts;
  const tabs = new Set<Tab>();
  let closing = false;

  const server = http.createServer((req, res) => {
    if (!isAllowedHost(req.headers.host, domains)) {
      reply(res, 421, 'This host is not one the stackctl web UI serves.\n');
      return;
    }
    const pathname = pathnameOf(req.url);
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      reply(res, 405, 'Method not allowed.\n');
      return;
    }
    if (pathname === '/') {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'content-security-policy': frameAncestors(allowedOrigins),
        'x-content-type-options': 'nosniff',
      });
      res.end(webuiPage());
      return;
    }
    const asset = pathname.startsWith('/assets/') ? pathname.slice('/assets/'.length) : null;
    if (asset !== null && Object.hasOwn(ASSETS, asset)) {
      res.writeHead(200, {
        'content-type': ASSETS[asset]!.type,
        'cache-control': 'no-cache',
        'x-content-type-options': 'nosniff',
      });
      res.end(readAsset(asset));
      return;
    }
    reply(res, 404, 'Not found.\n');
  });

  // `tabs` tracks the sockets, so `ws` doesn't: its close would wait for every one to say goodbye.
  const sockets = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_MESSAGE_BYTES,
    clientTracking: false,
  });

  server.on('upgrade', (req, socket, head) => {
    const pathname = pathnameOf(req.url);
    const refuse = (status: string) => {
      socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    };
    if (!isAllowedHost(req.headers.host, domains)) {
      refuse('421 Misdirected Request');
    } else if (pathname !== '/socket') {
      refuse('404 Not Found');
    } else if (closing) {
      refuse('503 Service Unavailable');
    } else if (!isSameOrigin(req.headers.origin, req.headers.host)) {
      // Accepted only to be closed with a reason the page can show: a browser hides why an
      // upgrade was refused, and the page would wait for the session forever. Nothing is mounted.
      const reason = `a page at ${String(req.headers.origin)} can't use the web UI at ${String(req.headers.host)}`;
      sockets.handleUpgrade(req, socket, head, (ws) =>
        ws.close(CLOSE.wrongOrigin, reason.slice(0, 120)),
      );
    } else {
      sockets.handleUpgrade(req, socket, head, (ws) => {
        const tab = openTab(ws, session, () => tabs.delete(tab));
        tabs.add(tab);
      });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', (err: NodeJS.ErrnoException) => {
      reject(
        err.code === 'EADDRINUSE'
          ? new Error(`webui: port ${String(opts.port)} is already in use`)
          : err,
      );
    });
    server.listen(opts.port, '127.0.0.1', () => resolve());
  });

  // A tab whose peer went away without a word (asleep, out of signal) stops costing a screen.
  const heartbeat = setInterval(() => {
    for (const tab of tabs) {
      tab.heartbeat();
    }
  }, opts.heartbeatMs ?? HEARTBEAT_MS);
  heartbeat.unref();

  let closed: Promise<void> | null = null;
  const close = () => {
    closed ??= (async () => {
      closing = true;
      clearInterval(heartbeat);
      await Promise.all([...tabs].map((tab) => tab.end(CLOSE.sessionEnded)));
      await new Promise<void>((resolve) => sockets.close(() => resolve()));
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    })();
    return closed;
  };

  return { port: opts.port, close };
}
