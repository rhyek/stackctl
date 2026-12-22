import fs from 'node:fs';

// The ports the CLI specs and the end-to-end suite bind, by name, from stackctl's block in the
// port registry (21050–21099). A worktree of this repo runs the suites on ports of its own, so two
// worktrees can run them at once: its root `.env.worktree` holds WORKTREE_PORT_SHIFT, the distance
// from this block to the worktree's. Nothing else in the suites writes a port number it binds.
// (Test-only: `src/cli-spec/` is never built into the package.)

const BLOCK = { first: 21050, last: 21099 };

const BASE = {
  /** The CLI specs' service with a port and nothing else (`harness.ts`). */
  cliPortOnly: 21093,
  /** The CLI specs' `api` service (`harness.ts`). */
  cliApi: 21094,
  /** The server the service-lifecycle spec's `api` starts. */
  cliLifecycleApi: 21092,
  /** The end-to-end fixture's `api` service. */
  e2eApi: 21081,
  /** The end-to-end fixture's `web` service. */
  e2eWeb: 21082,
  /** The end-to-end fixture's control API, when a test pins it. */
  e2eControl: 21085,
  /** The end-to-end fixture's web UI, when a test configures one. */
  e2eWebui: 21086,
  /** The end-to-end fixture's dev reverse proxy, when a test configures one. */
  e2eProxy: 21087,
  /** The web UI server's spec (`src/webui/server.spec.ts`). */
  specWebui: 21095,
  /** The shared-sessions spec's `api`, `admin` and `landing` services. */
  sharedApi: 21096,
  sharedAdmin: 21097,
  sharedLanding: 21098,
  /** The first of the ten ports the end-to-end fixture may take (21080–21089). */
  e2eFirst: 21080,
} as const;

/** A port the suites bind. */
export type TestPortName = keyof typeof BASE;

for (const [name, port] of Object.entries(BASE)) {
  if (port < BLOCK.first || port > BLOCK.last) {
    throw new Error(`ports.ts: ${name} (${String(port)}) is outside ${String(BLOCK.first)}-${String(BLOCK.last)}`); // oxfmt-ignore
  }
}

/** This checkout's distance from the registry's block: 0 in the main checkout. */
function worktreePortShift(): number {
  try {
    const env = fs.readFileSync(new URL('../../../../.env.worktree', import.meta.url), 'utf8');
    return Number(/^WORKTREE_PORT_SHIFT=(-?\d+)$/m.exec(env)?.[1] ?? 0);
  } catch {
    return 0;
  }
}

const SHIFT = worktreePortShift();

/** The port `name` binds in this checkout. */
export function testPort(name: TestPortName): number {
  return BASE[name] + SHIFT;
}
