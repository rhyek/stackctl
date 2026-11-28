import { isPortInUse } from '../running';
import { type PortHolderOwner, portHolderOwner } from '../session-takeover';

// A service's dev port, checked right before its process spawns: something else listening there
// refuses the start. On macOS a dev server binding the wildcard address succeeds next to one on
// `127.0.0.1` or `::1`, so the service would run, and `localhost:<port>`, its healthcheck
// included, would reach the other program.

/**
 * How long a port that answers is watched before the start is refused: what a process on its way
 * out (this service's previous run, a holder the takeover killed) takes to close its socket.
 */
const HOLDER_GRACE_MS = 1000;
const POLL_MS = 100;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Why `service` may not start on `port`, which `owner` holds, as a sentence without its period:
 * `port 3001 is already in use by another program (pid 4242). Free it (…), or give api a
 * different `port`, which takes a new session`.
 */
export function heldPortMessage(service: string, port: number, owner: PortHolderOwner): string {
  const taken = `port ${String(port)} is already in use by`;
  const pid = (p: number) => ` (pid ${String(p)})`;
  switch (owner.kind) {
    case 'profile':
      return `${taken} this project's ${owner.profile} session${pid(owner.pid)}. Each profile's session needs its own ports: give ${service} a different one in this profile's .env file, which takes a new session`; // oxfmt-ignore
    case 'service':
      return `${taken} ${owner.service}${pid(owner.pid)}, which runs in this session. Give one of them a different \`port\`, which takes a new session`; // oxfmt-ignore
    case 'other': {
      const lookup =
        process.platform === 'win32'
          ? ''
          : ` (\`lsof -nP -iTCP:${String(port)} -sTCP:LISTEN\` shows what holds it)`;
      return `${taken} another program${owner.pid === null ? '' : pid(owner.pid)}. Free it${lookup}, or give ${service} a different \`port\`, which takes a new session`; // oxfmt-ignore
    }
  }
}

/**
 * The check a service's start makes of its port: `null` once nothing answers on it, on
 * `127.0.0.1` or `::1`, within a moment; otherwise why it may not start ({@link
 * heldPortMessage}). `own` is what this session runs, by service, to tell its own processes.
 */
export async function heldPortRefusal(opts: {
  service: string;
  port: number;
  root: string;
  profile: string;
  own: () => ReadonlyMap<string, readonly number[]>;
}): Promise<string | null> {
  const deadline = Date.now() + HOLDER_GRACE_MS;
  while (await isPortInUse(opts.port)) {
    if (Date.now() >= deadline) {
      const owner = await portHolderOwner({ ...opts, own: opts.own() });
      return heldPortMessage(opts.service, opts.port, owner);
    }
    await sleep(POLL_MS);
  }
  return null;
}
