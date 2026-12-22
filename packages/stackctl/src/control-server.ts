import http from 'node:http';
import path from 'node:path';
import { startedByAgent } from './agent-detection';
import {
  EVENTS_HEARTBEAT_MS,
  type SessionEvent,
  type SessionServiceStatus,
  type SessionStartHooks,
} from './control-client';
import type { DevReverseProxyServer } from './dev-reverse-proxy';
import { currentProfile, currentProfileSource, isStringArray } from './env-base';
import {
  EventTail,
  fileSize,
  relativeTo,
  type EventBy,
  type EventLog,
  type StateEntry,
} from './event-log';
import {
  INFRA_ACTIONS,
  type InfraAction,
  type InfraRunOutcome,
  type InfraStatus,
} from './infra/control';
import type { ServiceCallbacks } from './lifecycle/service-types';
import { sessionId } from './running';
import type { AttachRequest } from './session-hold';
import { SessionUsers } from './session-users';

/** What `POST /command/service/<action>/<name>` can do to an application service. */
export type ServiceAction = 'start' | 'stop' | 'restart';

export const SERVICE_ACTIONS: readonly ServiceAction[] = ['start', 'stop', 'restart'];

/** How often an open `/events` stream reads the event log for lines other processes wrote. */
const EVENTS_POLL_MS = 250;

/** How many ports a start tries when each one it binds turns out taken. */
const BIND_ATTEMPTS = 10;

/** Binds `server` to `127.0.0.1:port`; rejects with the bind's error, `EADDRINUSE` when taken. */
function listenOn(server: http.Server, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
}

/** How much of a `POST /attach` body is read: a command line, at most. */
const ATTACH_BODY_LIMIT = 64 * 1024;

/** A request's body as JSON; `{}` when it has none, or one that isn't an object. */
async function readAttachRequest(req: http.IncomingMessage): Promise<AttachRequest> {
  let text = '';
  for await (const chunk of req.setEncoding('utf8')) {
    text += String(chunk);
    if (text.length > ATTACH_BODY_LIMIT) {
      return {};
    }
  }
  try {
    const body: unknown = JSON.parse(text);
    return typeof body === 'object' && body !== null ? body : {};
  } catch {
    return {};
  }
}

/** Whether what a client says it is, is a command: anything can be in a request. */
function isCommandBy(by: unknown): by is Extract<EventBy, { kind: 'cli' | 'sdk' }> {
  const { kind, argv, cwd } = (by ?? {}) as Record<string, unknown>;
  return (kind === 'cli' || kind === 'sdk') && isStringArray(argv) && typeof cwd === 'string';
}

/** What a request's path is parsed against: any fixed origin will do, only the path is read. */
const REQUEST_URL_BASE = 'http://localhost';

/**
 * How a service action went: `done` (a start or stop, finished), `accepted` (a restart, under
 * way), `unknown` (no such service in the session), `busy` (a start while a restart is under
 * way), `waiting` (a start or restart of a service waiting for its deps), `unavailable` (a start
 * with no dev command), `closing` (a start of a service not in the session, while the session is
 * shutting down).
 */
export type ServiceRunOutcome =
  | 'done'
  | 'accepted'
  | 'unknown'
  | 'busy'
  | 'waiting'
  | 'unavailable'
  | 'closing';

export interface ControlManager {
  serviceStatuses(): unknown;
  /**
   * Whether each service is ready: running, passing its healthcheck, and its `afterStart` and
   * `afterReady` finished without failing (see `/query/status` `ready`).
   */
  getAllReadiness(): Record<string, boolean>;
  /**
   * Why a service can't get ready because a start hook failed: the hook's error, for one its
   * `afterStart` or `afterReady` failed (`failed`) or its `beforeStart` (`stopped`), or a
   * `waiting` one's failed dependency and its error (see `/query/status` `errors`). Only those
   * services are keys.
   */
  serviceErrors(): Record<string, string>;
  /**
   * The `lifecycle` hook each service runs now: a start hook, or the stop hook a stop still
   * runs, which a stop asked for now abandons (see `/query/status` `serviceHooks`). Only those
   * services are keys.
   */
  serviceHooks(): Record<string, keyof ServiceCallbacks>;
  /**
   * Where the session's own `afterStart` and `afterReady` are: the session is ready only once they
   * are `none` or `done` (see `/query/status` `sessionStartHooks`).
   */
  sessionStartHooks(): SessionStartHooks;
  /**
   * Why the session's start failed after its services were started: its `afterStart` or
   * `afterReady` threw (`session afterReady failed: <message>`), or another step of its start
   * failed after that; otherwise `null` (see `/query/status` `sessionError`).
   */
  sessionError(): string | null;
  /** The whole resolved config (defaults applied), included in `/query/status` once attached. */
  getConfig(): unknown;
  /** Absolute path to the logfile currently being written (rotation-aware). */
  getLogFile(): string;
  /**
   * Runs an action on an application service, for `by`; a `stop` resolves once its process has
   * exited and its stop hooks, which have no time limit, have finished.
   */
  runPackage(pkg: string, action: ServiceAction, by: EventBy): Promise<ServiceRunOutcome>;
  /** Every infra service's status, or `null` for a session without infra. */
  getInfraStatuses(): Record<string, InfraStatus> | null;
  /**
   * Calls `fn` whenever the statuses, readiness or infra states may have changed (`/events`
   * compares, so a call with nothing changed costs nothing). Returns the unsubscribe.
   */
  subscribeState(fn: () => void): () => void;
  /** Starts an action on an infra service, for `by`; returns at once (see `InfraControl.run`). */
  runInfra(service: string, action: InfraAction, by: EventBy): InfraRunOutcome;
  quit(): void;
  /**
   * Emit a `[control]` log line noting a mutating command arrived over the control API (as
   * opposed to the same action triggered by a UI hotkey). `attrs` carries the variables the
   * command was called with (e.g. `{ service: 'web' }`), rendered as indented properties; an
   * `attrs.service` naming a known service also scopes the line to it for output filtering.
   */
  logControl(command: string, attrs?: Record<string, unknown>): void;
}

export async function startControlServer(opts: {
  /** Called for `POST /command/quit`, with who asked. */
  quitHandler: (by: EventBy) => void;
  port: number;
  /**
   * Picks another port when `port` turns out taken at the bind, given every port tried so far.
   * Omitted (a pinned port), a taken port fails the start.
   */
  nextPort?: (tried: number[]) => number;
  /**
   * The session's event log: the server writes the session's state changes to it, and `/events`
   * streams its lines, whoever wrote them.
   */
  events: EventLog;
  /** Absolute path to the config this session started with; surfaced on `/query/status` for handoff. */
  configPath?: string;
  /**
   * This session's initial logfile, surfaced on `/query/status` before the process manager
   * attaches. Once attached, the manager's rotation-aware `getLogFile()` supersedes it.
   */
  logFile?: string;
  /**
   * The session's dev reverse proxy, if the config declares one — surfaced on `/query/status`
   * so a client can learn the public hostnames without parsing the config.
   */
  reverseProxy?: Pick<DevReverseProxyServer, 'port' | 'domain' | 'domains' | 'routes'> | null;
  /** The processes attached to the session (`POST /attach`); none are kept unless given. */
  users?: SessionUsers;
}): Promise<{
  bindSession(m: ControlManager): void;
  /**
   * Swaps the handler invoked by `/command/quit`. The server is typically created
   * before the process manager exists (so it can be reached mid-build), then a
   * later phase that owns graceful shutdown takes over quit-routing by calling
   * this — without it, a quit request during that phase would still hit the
   * original (e.g. hard-exit) handler it was constructed with.
   */
  setQuitHandler(fn: (by: EventBy) => void): void;
  /**
   * Send `200 { ok: true }` to any `POST /command/quit` request currently being
   * held open (see the handler), releasing a blocked caller. The graceful
   * shutdown path calls this once services are torn down; a no-op when nothing
   * is waiting (e.g. a Ctrl+C quit, which never went through the HTTP handler).
   */
  ackQuit(): void;
  /** Sends every open `/events` stream the event log's lines it hasn't sent yet. */
  flush(): void;
  close(): Promise<void>;
  port: number;
}> {
  let manager: ControlManager | null = null;
  let quitHandler = opts.quitHandler;
  const users = opts.users ?? new SessionUsers();
  /** Answers with `body` as JSON. */
  const send = (res: http.ServerResponse, code: number, body: unknown) => {
    res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  };
  // `POST /command/quit` responses held open until the graceful shutdown path
  // acks them (see the handler and ackQuit). Usually 0 or 1 entry.
  let pendingQuits: http.ServerResponse[] = [];
  const flushQuits = () => {
    const held = pendingQuits;
    pendingQuits = [];
    for (const res of held) {
      try {
        send(res, 200, { ok: true });
      } catch {
        /* socket already gone */
      }
    }
  };

  // `GET /events` responses: each gets the snapshot, then every line the event log gets.
  const streams = new Set<http.ServerResponse>();
  let heartbeat: ReturnType<typeof setInterval> | null = null;
  let poll: ReturnType<typeof setInterval> | null = null;
  let unsubscribe: (() => void) | null = null;
  let trackScheduled = false;
  /** What the event log was last told of the session's state; `null` before the session binds. */
  let logged: LiveState | null = null;
  const tail = new EventTail(opts.events.file, fileSize(opts.events.file));

  const liveState = (): LiveState => {
    const services = manager ? (manager.serviceStatuses() as Record<string, string>) : null;
    const ready = manager ? manager.getAllReadiness() : null;
    const errors = manager ? manager.serviceErrors() : null;
    const infra = manager ? manager.getInfraStatuses() : null;
    const sessionStartHooks = manager ? manager.sessionStartHooks() : 'none';
    const hooksSettled = sessionStartHooks === 'none' || sessionStartHooks === 'done';
    const sessionReady = manager !== null && hooksSettled && everythingReady(services, ready, infra); // oxfmt-ignore
    return { services, ready, errors, infra, sessionReady, sessionError: manager ? manager.sessionError() : null, sessionStartHooks }; // oxfmt-ignore
  };
  const statusBody = () => ({
    pid: process.pid,
    sessionId: sessionId(),
    configPath: opts.configPath ?? null,
    profile: currentProfile(),
    profileSource: currentProfileSource(),
    startedByAgent: startedByAgent(),
    logFile: manager ? manager.getLogFile() : (opts.logFile ?? null),
    ...liveState(),
    serviceHooks: manager ? manager.serviceHooks() : null,
    users: users.list(),
    endsUnused: users.endsSession,
    closing: users.closed,
    config: manager ? manager.getConfig() : null,
    reverseProxy: opts.reverseProxy
      ? {
          port: opts.reverseProxy.port,
          domain: opts.reverseProxy.domain,
          domains: opts.reverseProxy.domains,
          // As `reverseProxy.routes` resolves it: `subdomain` a list, `paths` in its order.
          routes: opts.reverseProxy.routes,
        }
      : null,
  });
  const writeEvent = (res: http.ServerResponse, event: SessionEvent) => {
    res.write(`${JSON.stringify(event)}\n`);
  };
  /** The event log's lines since the last call, to every open stream, as they are in the file. */
  const flush = () => {
    const lines = tail.read();
    for (const res of streams) {
      for (const line of lines) {
        res.write(`${line}\n`);
      }
    }
  };
  // Changes come in bursts (every logged line is one): one comparison per turn of the loop, and
  // one line per change for the event log, whether a client listens or not.
  const scheduleTrack = () => {
    if (trackScheduled || !manager) {
      return;
    }
    trackScheduled = true;
    setImmediate(() => {
      trackScheduled = false;
      const next = liveState();
      const changes = stateChanges(logged, next);
      logged = next;
      for (const change of changes) {
        opts.events.write(change);
      }
    });
  };
  const stopWritten = opts.events.onWrite(flush);
  const openStream = (req: http.IncomingMessage, res: http.ServerResponse) => {
    res.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store' });
    // What came before the snapshot goes to the streams already open; this one starts here.
    flush();
    streams.add(res);
    writeEvent(res, { type: 'snapshot', ...statusBody() } as SessionEvent);
    heartbeat ??= setInterval(() => {
      for (const open of streams) {
        writeEvent(open, { type: 'heartbeat', at: Date.now() });
      }
    }, EVENTS_HEARTBEAT_MS).unref();
    // Other processes' lines (a CLI's `infra restart`), read when this one writes and in between.
    poll ??= setInterval(flush, EVENTS_POLL_MS).unref();
    req.on('close', () => {
      streams.delete(res);
      if (streams.size === 0) {
        stopTimers();
      }
    });
  };
  const stopTimers = () => {
    if (heartbeat) {
      clearInterval(heartbeat);
      heartbeat = null;
    }
    if (poll) {
      clearInterval(poll);
      poll = null;
    }
  };
  const endStreams = () => {
    flush();
    for (const res of streams) {
      res.end();
    }
    streams.clear();
    stopTimers();
  };

  /**
   * `POST /attach`: the client uses the session for as long as it keeps the connection open,
   * which the operating system closes for one that dies.
   */
  const attach = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    const asked = await readAttachRequest(req);
    if (asked.sessionId !== undefined && asked.sessionId !== sessionId()) {
      return send(res, 409, { ok: false, error: 'another session answers here' });
    }
    // Gone before its request was read: its `close` has come and gone too.
    if (req.socket.destroyed) {
      return;
    }
    const said = isCommandBy(asked.by) ? asked.by : undefined;
    const by: EventBy =
      said?.kind === 'sdk' && opts.configPath !== undefined
        ? relativeTo(path.dirname(opts.configPath), said)
        : (said ?? {
            kind: 'control-api',
            request: 'POST /attach',
            userAgent: req.headers['user-agent'] ?? null,
          });
    const user = {
      pid: typeof asked.pid === 'number' ? asked.pid : null,
      by,
      since: new Date().toISOString(),
    };
    const attached = users.attach(user, { starter: asked.starter === true });
    if (!attached) {
      return send(res, 503, { ok: false, error: 'the session is shutting down' });
    }
    res.on('close', attached.leave);
    res.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store' });
    res.write(
      `${JSON.stringify({ type: 'attached', pid: process.pid, sessionId: sessionId(), id: attached.user.id })}\n`,
    );
  };

  // Localhost-only convenience API: HTTP methods are intentionally not enforced.
  const handleRequest = (req: http.IncomingMessage, res: http.ServerResponse): void => {
    // Only the path is read, so the request's own `Host` never takes part in parsing it. A target
    // that is no URL, which any client can send, names nothing here.
    let requested: string;
    try {
      requested = new URL(req.url ?? '/', REQUEST_URL_BASE).pathname;
    } catch {
      return send(res, 404, { error: 'not found' });
    }
    const pathname = requested.replace(/\/+$/, '') || '/';
    const parts = pathname.split('/').filter(Boolean);
    // The single consolidated query endpoint. `pid`/`configPath`/`logFile`/`startedByAgent`
    // are available even before the process manager attaches (from the server's own opts, or
    // from this process's own environment); `services`/`config` — and the rotation-aware
    // `logFile` — come from the manager once it does.
    if (pathname === '/query/status') {
      return send(res, 200, statusBody());
    }
    // A long-lived stream of JSON lines: the snapshot, then each change, and a heartbeat.
    if (pathname === '/events') {
      return openStream(req, res);
    }
    if (pathname === '/attach') {
      return void attach(req, res).catch(() => res.destroy());
    }
    /** Who asked: this request, by its path and its client. */
    const by: EventBy = {
      kind: 'control-api',
      request: `${req.method ?? 'GET'} ${pathname}`,
      userAgent: req.headers['user-agent'] ?? null,
    };
    if (pathname === '/command/quit') {
      manager?.logControl('quit');
      // Blocking quit: hold the response open and let the graceful shutdown path
      // ack it (via ackQuit) once services are torn down and their ports freed —
      // so a caller (notably a newer session handing off) knows the ports are
      // clear before it starts. `Connection: close` lets close() reclaim the
      // socket the moment we finally respond. A shutdown that hard-exits before
      // acking (e.g. no manager attached yet) just drops the held request; the
      // caller falls back to polling this pid.
      res.setHeader('Connection', 'close');
      pendingQuits.push(res);
      return quitHandler(by);
    }
    if (pathname === '/') {
      return send(res, 200, { ok: true, pid: process.pid, attached: Boolean(manager) });
    }

    if (!manager) {
      return send(res, 503, { error: 'manager not attached' });
    }

    // `/command/service/<action>/<name>`: a restart is accepted at once and runs on;
    // a start or stop answers once it's done, so a caller that stops a service knows its process
    // has exited and its stop hooks have run.
    if (parts[0] === 'command' && parts[1] === 'service' && parts[2] && parts[3]) {
      const action = parts[2] as ServiceAction;
      const name = parts[3];
      if (!SERVICE_ACTIONS.includes(action)) {
        return send(res, 404, { ok: false, error: `unknown service action "${parts[2]}"` });
      }
      manager.logControl(action, { service: name });
      void manager.runPackage(name, action, by).then(
        (outcome) => {
          switch (outcome) {
            case 'done':
              return send(res, 200, { ok: true });
            case 'accepted':
              return send(res, 202, { ok: true });
            case 'busy':
              return send(res, 409, {
                ok: false,
                error: `service "${name}" is restarting`,
              });
            case 'waiting':
              return send(res, 409, {
                ok: false,
                error: `service "${name}" is waiting for its dependencies`,
              });
            case 'unavailable':
              return send(res, 409, {
                ok: false,
                error: `service "${name}" has no dev command`,
              });
            case 'closing':
              return send(res, 503, {
                ok: false,
                error: `service "${name}" could not be added: the session is shutting down`,
              });
            case 'unknown':
              return send(res, 404, { ok: false, error: `no service "${name}" in this session` });
          }
        },
        (err: unknown) =>
          send(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) }),
      );
      return;
    }
    // `/command/infra/<action>/<service>`: accepted at once, like a service restart — the
    // service's status on `/query/status` shows the action under way, then where it ended.
    if (parts[0] === 'command' && parts[1] === 'infra' && parts[2] && parts[3]) {
      const action = parts[2] as InfraAction;
      if (!INFRA_ACTIONS.includes(action)) {
        return send(res, 404, { error: `unknown infra action "${parts[2]}"` });
      }
      manager.logControl(`infra ${action}`, { infraService: parts[3] });
      const outcome = manager.runInfra(parts[3], action, by);
      return outcome === 'accepted'
        ? send(res, 202, { ok: true })
        : outcome === 'busy'
          ? send(res, 409, { ok: false, error: `infra service "${parts[3]}" is busy` })
          : send(res, 404, { ok: false, error: `no infra service "${parts[3]}" in this session` });
    }
    send(res, 404, { error: 'not found' });
  };
  const server = http.createServer(handleRequest);

  // The port was free when the session chose it, but another process can take it before this
  // bind: only the bind itself tells. A port picked at random is traded for another.
  const tried: number[] = [];
  for (let port = opts.port; ; port = opts.nextPort!(tried)) {
    tried.push(port);
    try {
      await listenOn(server, port);
      break;
    } catch (err) {
      const taken = (err as NodeJS.ErrnoException).code === 'EADDRINUSE';
      if (!taken || !opts.nextPort || tried.length >= BIND_ATTEMPTS) {
        throw err;
      }
    }
  }
  const actualPort = (server.address() as { port: number }).port;

  return {
    bindSession: (m) => {
      manager = m;
      unsubscribe = m.subscribeState(scheduleTrack);
      scheduleTrack();
    },
    setQuitHandler: (fn) => {
      quitHandler = fn;
    },
    ackQuit: flushQuits,
    flush,
    close: () => {
      // Answer any still-held quit request before closing, so server.close()
      // never blocks waiting on an un-responded socket.
      flushQuits();
      // An open `/events` stream would hold `server.close()` for as long as its client listens.
      endStreams();
      stopWritten();
      unsubscribe?.();
      unsubscribe = null;
      const stopped = new Promise<void>((settle) => {
        // Called back once the server has stopped, or at once (with an error) if it already had.
        server.close(() => {
          settle();
        });
      });
      server.closeAllConnections();
      return stopped;
    },
    port: actualPort,
  };
}

/** What `/events` compares between one change and the next. */
interface LiveState {
  services: Record<string, string> | null;
  ready: Record<string, boolean> | null;
  errors: Record<string, string> | null;
  infra: Record<string, InfraStatus> | null;
  /** Ready as a whole: {@link everythingReady}, and the session's own start hooks settled. */
  sessionReady: boolean;
  sessionError: string | null;
  sessionStartHooks: SessionStartHooks;
}

/**
 * Whether everything a session runs is ready: attached, every infra service running, and every
 * service that isn't stopped ready. A `failed` service is never ready, so a session with one isn't.
 * The session's `afterReady` runs once this first holds; the session is ready once it has finished.
 */
export function everythingReady(
  services: Record<string, string> | null,
  ready: Record<string, boolean> | null,
  infra: Record<string, InfraStatus> | null,
): boolean {
  if (!services) {
    return false;
  }
  if (infra && Object.values(infra).some((state) => state !== 'running')) {
    return false;
  }
  return Object.entries(services).every(
    ([name, status]) => status === 'stopped' || ready?.[name] === true,
  );
}

/**
 * The state lines that take the event log from `prev` (`null`: nothing written yet) to `next`, each
 * with what it was. The first call writes every service and infra service as it is. A session
 * error that is new comes first: it is why the services' lines that follow it (a shutdown's
 * `stopped`) changed.
 */
function stateChanges(prev: LiveState | null, next: LiveState): StateEntry[] {
  const entries: StateEntry[] = [];
  for (const [service, status] of Object.entries(next.services ?? {})) {
    const ready = next.ready?.[service] === true;
    const error = next.errors?.[service];
    const previousStatus = (prev?.services?.[service] ?? null) as SessionServiceStatus | null;
    const previousReady = prev?.services?.[service] === undefined ? null : prev.ready?.[service] === true; // oxfmt-ignore
    if (previousStatus !== status || previousReady !== ready || prev?.errors?.[service] !== error) {
      entries.push({ type: 'service-state', service, status: status as SessionServiceStatus, ready, ...(error === undefined ? {} : { error }), previousStatus, previousReady }); // oxfmt-ignore
    }
  }
  for (const [service, status] of Object.entries(next.infra ?? {})) {
    const previousStatus = prev?.infra?.[service] ?? null;
    if (previousStatus !== status) {
      entries.push({ type: 'infra-state', service, status, previousStatus });
    }
  }
  const newError = (prev?.sessionError ?? null) !== next.sessionError;
  const hooksChanged = (prev?.sessionStartHooks ?? 'none') !== next.sessionStartHooks;
  if ((prev?.sessionReady ?? false) !== next.sessionReady || newError || hooksChanged) {
    const entry: StateEntry = { type: 'session-state', ready: next.sessionReady, hooks: next.sessionStartHooks, ...(next.sessionError === null ? {} : { error: next.sessionError }) }; // oxfmt-ignore
    if (newError) {
      entries.unshift(entry);
    } else {
      entries.push(entry);
    }
  }
  return entries;
}
