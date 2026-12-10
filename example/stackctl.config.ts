import { defineConfig, logging } from 'stackctl';

export default defineConfig({
  // Let `.env.development` extend an inherited NODE_OPTIONS instead of losing to it.
  env: { override: ['NODE_OPTIONS'] },
  // stackctl's own dev reverse proxy: http://<subdomain>.localhost:21050 reaches each service
  // (and the mail catcher), with a status page while it's stopped or starting. `tls: true` would
  // serve it over TLS too, with a self-signed certificate per hostname.
  reverseProxy: {
    port: ({ envs }) => Number(envs.DEV_REVERSE_PROXY_PORT),
    // Where browsers reach it, and so every public origin. Omitted, it is this: localhost, http
    // (https with `tls: true`), on the proxy's own port. Behind a TLS terminator on 443 it would
    // be `{ domain: 'myproject.example.test', scheme: 'https' }`, and the URLs would carry no port.
    publicAddress: ({ envs }) => ({
      domain: 'localhost',
      scheme: 'http',
      port: Number(envs.DEV_REVERSE_PROXY_PORT),
    }),
    // Which service gets each request, like a Kubernetes ingress: the first entry whose subdomain
    // matches the host takes it.
    routes: [
      // The backend at http://api.localhost:21050, every path of it — its public origin.
      { subdomain: 'api', service: 'backend' },
      // An infra service is routed the same way: Mailpit's web UI at http://mail.localhost:21050.
      { subdomain: 'mail', service: 'mail' },
      // The session's own web UI (`webui` below) at http://stackctl.localhost:21050.
      { subdomain: 'stackctl', service: 'stackctl:webui' },
      // The frontend's own host, http://app.localhost:21050: its public origin, and so the
      // PUBLIC_ORIGIN its Vite config reads.
      { subdomain: 'app', service: 'frontend' },
      // Every other host — the bare http://localhost:21050, an unknown
      // http://foo.localhost:21050 — by path, the first glob that matches winning: /todos and
      // below to the backend, path unchanged, and everything else to the frontend.
      { subdomain: '*', paths: { '/todos/**': 'backend', '/**': 'frontend' } },
    ],
  },
  // The session's terminal UI in a browser, at http://localhost:21058: each tab its own view, which
  // can do anything the terminal can but end the session. Its port is STACKCTL_WEBUI_PORT, from
  // .env.development.
  webui: true,
  // Infrastructure that isn't an application service: the Postgres and the mail catcher in
  // ./docker-compose.yaml. `stackctl infra start` starts them and waits for their healthchecks;
  // `pnpm dev` does the same before starting the services, and leaves them running when you quit.
  // `infra: { 'docker-compose': {} }` alone would start both — `services` attaches callbacks, and
  // gives a service the port `reverseProxy.routes` reaches it on.
  infra: {
    'docker-compose': {
      services: {
        db: {
          tags: ['data'],
          // Once Postgres is healthy — on every `infra start` and every session start, including
          // when it was already running, so this has to be idempotent. `exec` executes a command
          // with the profile's environment (DATABASE_URI among it) and sends its output to
          // stackctl.
          lifecycle: {
            afterReady: async ({ exec, fresh }) => {
              await exec('node', ['src/migrate.ts'], { cwd: 'libs/db' });
              // `fresh`: this run created the database's volume — the very first start, or the
              // first after `stackctl infra destroy` / `infra reset`. Start from sample rows.
              if (fresh) {
                await exec('node', ['src/seed.ts'], { cwd: 'libs/db' });
              }
            },
          },
        },
        // Mailpit's web UI, routed at http://mail.localhost:21050 like an application service.
        // `port` is the host side of its port mapping — stackctl doesn't read the compose file for
        // it.
        mail: {
          port: ({ envs }) => Number(envs.MAIL_UI_PORT),
        },
      },
    },
  },
  // Each service lives at apps/<key> unless it sets `dir` itself. (The libraries the
  // services import, in libs/, are plain pnpm `workspace:*` dependencies run as source, and not
  // part of this config.)
  serviceDefaults: { rootDir: 'apps' },
  // Keyed by service name — what `-s` takes and what `deps` reference.
  services: {
    backend: {
      tags: ['backend'],
      port: ({ envs }) => Number(envs.BACKEND_PORT),
      healthcheck: '/health', // a path: probed at http://localhost:<port>/health
      // Hooks the session runs around the dev process (each may be async). `afterReady` runs once
      // per start, when the healthcheck first passes; the backend counts as ready (and the
      // frontend, which waits for it, starts) once it has finished. `buildAddress` builds on its
      // public origin, as its `urls` would: here http://api.localhost:21050/todos.
      lifecycle: {
        afterReady: ({ buildAddress, log }) => {
          log(`todos API at ${buildAddress({ path: '/todos' })}`);
        },
      },
    },
    worker: {
      tags: ['backend'],
      // Go, via the Makefile's `start` target: recompiles on start, doesn't watch — restart after edits.
      command: ['start', { watches: false }],
      port: 3002,
      healthcheck: '/health',
      // Tune the default JSON-log formatting; the callback form varies the rules per entry.
      logs: {
        formatter: logging.formatter((log) => ({
          fields: {
            custom: {
              time: { show: false },
              ...(log.context === 'heartbeat' ? { port: { show: false } } : {}),
            },
          },
        })),
      },
    },
    frontend: {
      tags: ['frontend'],
      // At http://app.localhost:21050, and every path the bare http://localhost:21050 doesn't send
      // to the backend. Vite HMR rides the proxied connection (see vite.config.ts).
      port: 21060,
      // A longer probe deadline: a dev server compiling on first request can exceed the 1500ms default.
      healthcheck: { url: '/', timeout: 5000 },
      // The footer's one link: a path, based on the public origin (http://app.localhost:21050/).
      urls: [{ label: 'Home page', url: '/' }],
      // Runs `backend` too, and waits for its healthcheck.
      deps: [{ service: 'backend', wait: true }],
    },
  },
});
