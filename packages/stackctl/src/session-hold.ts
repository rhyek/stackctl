import http from 'node:http';
import type { EventBy } from './event-log';

/** What `POST /attach` takes, as JSON. All of it is optional: `curl -N -X POST` attaches too. */
export interface AttachRequest {
  /** The session meant: another one answering on the port refuses. */
  sessionId?: string;
  pid?: number;
  by?: EventBy;
  /** This process started the session. */
  starter?: boolean;
}

/** A process's use of a session: its open `POST /attach` connection. */
export interface SessionHold {
  /** Its `id` among the session's `users`. */
  id: number;
  /** Leaves the session. A process that exits, however it does, leaves it too. */
  release(): void;
}

/** How long a session has to answer. */
const ANSWER_TIMEOUT_MS = 5000;

/**
 * Attaches this process to the session on `port`; `null` when it takes no more users (it is
 * shutting down), is another session, or is gone. The connection never keeps the process running.
 */
export function holdSession(port: number, request: AttachRequest): Promise<SessionHold | null> {
  return new Promise((resolve) => {
    const body = JSON.stringify(request);
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: '/attach',
      method: 'POST',
      // A connection of its own, never one a pool would reuse.
      agent: false,
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
    });
    const refused = () => {
      clearTimeout(timer);
      req.destroy();
      resolve(null);
    };
    const timer = setTimeout(refused, ANSWER_TIMEOUT_MS);
    // Also the session's end, once attached, which its user has other ways to learn of.
    req.on('error', refused);
    req.on('response', (res) => {
      res.on('error', () => {});
      if (res.statusCode !== 200) {
        refused();
        return;
      }
      // One line says it is attached; nothing follows it.
      res.setEncoding('utf8').once('data', (line: string) => {
        clearTimeout(timer);
        res.resume();
        res.socket.unref();
        const { id } = JSON.parse(line) as { id: number };
        resolve({ id, release: () => void req.destroy() });
      });
    });
    req.end(body);
  });
}
