---
description: Every option of a service in stackctl.config.ts - port, healthcheck and readiness, deps, command (a script, or a callback that runs the service), urls, autostart, tags, its own env files and variables, tokens, logs, color, directory and its lifecycle hooks - and serviceDefaults, the directory, command and hooks every service takes unless it sets its own.
---

# Services

`services` is an object keyed by service name. The key is the name: what `-s` takes, what
`deps` refer to, and its directory under `rootDir`. There is no `name` field.

```ts
export default defineConfig({
  serviceDefaults: { rootDir: 'apps' },
  services: {
    api: {
      port: ({ envs }) => Number(envs.API_PORT),
      healthcheck: '/health',
      tags: ['backend'],
    },
    web: {
      port: 3000,
      deps: [{ service: 'api', wait: true }],
      urls: [''],
      tags: ['browser'],
    },
    worker: {
      command: ['start', { watches: false }],
      autostart: false,
      tags: ['backend'],
    },
  },
});
```

Every option is optional. `{}` is a valid service: it runs the `dev` script in
`<rootDir>/<name>`. [`serviceDefaults`](#servicedefaults) holds what every service takes unless
it sets it: where it lives, and how it runs.

| Option                          | Default               | What it does                                       |
| ------------------------------- | --------------------- | -------------------------------------------------- |
| [`port`](#port)                 | none                  | The dev port, given to the process as `PORT`.      |
| [`healthcheck`](#healthcheck)   | none                  | A URL polled to tell when the service is ready.    |
| [`deps`](#deps)                 | none                  | Services that run with this one.                   |
| [`command`](#command)           | `'dev'`               | The script to run, or a callback that runs it.     |
| [`urls`](#urls)                 | none                  | Links shown in the footer.                         |
| [`autostart`](#autostart)       | `true`                | Whether it starts with the session.                |
| [`selectable`](#selectable)     | `true`                | Whether the picker lists it.                       |
| [`tags`](#tags)                 | `[]`                  | Labels for picking services together.              |
| [`dir`](#dir)                   | its name              | Its directory, under its `rootDir`.                |
| [`rootDir`](#rootdir)           | the default's         | The directory it lives under.                      |
| [`env`](#env)                   | the config's          | `.env` files, variables and overrides of its own.  |
| [`tokens`](#tokens)             | none                  | Values for this service's callbacks.               |
| [`logs`](#logs)                 | inherits              | Timestamps and log formatting for this service.    |
| [`color`](#color)               | assigned              | The color of its log label.                        |
| [`publicOrigin`](#publicorigin) | from its route        | Where a browser reaches it, set part by part.      |
| [`lifecycle`](#lifecycle)       | none                  | Steps of your own around its start and stop.       |

## `port`

- **Type:** `number | (ctx) => number | undefined`

The port the dev process listens on. stackctl injects it as `PORT`, uses it for `healthcheck`
and `urls` paths, and frees it when taking over from an earlier session.

```ts
api: { port: 3001 },
// from the service's .env files
web: { port: ({ envs }) => Number(envs.WEB_PORT) },
```

A callback that returns `NaN`, the usual sign of a missing variable, is an error naming the
service and the env files that were read. Only a `PORT` in a `.env` file in the service's own
directory overrides the injected one.

A port something else already holds stops the service's start. It is left `stopped`, and the
log and `stackctl status` name what holds the port: `port 3001 is already in use by another
program (pid 4242)`, or another profile's session. Free the port and restart the service, or
give it another port, which takes a new session.

## `healthcheck`

- **Type:** `string | (ctx) => string | { url, timeout }`

A URL stackctl polls while the service runs. Once it answers, the service is **ready**: its
dot turns green, and services that wait for it start.

```ts
api: { port: 3001, healthcheck: '/health' },
web: { port: 3000, healthcheck: { url: '/', timeout: 5000 } },
```

- **A path** (`'/health'`) is probed at `http://localhost:<port>/health`: always the service
  itself, never the reverse proxy.
- **`timeout`**, in milliseconds, is how long one probe may take. The default is `1500`. Raise
  it for a service slow to answer on a cold start, such as a dev server that compiles on its
  first request.
- **Probing** starts moments after the service does and backs off to one probe every couple
  of seconds.

A service with no `healthcheck` counts as ready as soon as it is running. Its
[`lifecycle`](#lifecycle) hooks [count in its ready](./lifecycle.md) too.

## `deps`

- **Type:** `Array<string | { service, wait? }> | (ctx) => Array<…>`

The services that run alongside this one. Selecting `web` below also runs `api` and `worker`:

```ts
web: { deps: [{ service: 'api', wait: true }, 'worker'] },
```

- **`wait: true`** holds this service until that one's `healthcheck` passes. The service
  waited for must have a `healthcheck`.
- **Names are type-checked** against the keys of `services`.
- **Deps are not transitive.** Only the services you select have their deps run. If `api` needs
  `auth`, list `auth` in `web`'s deps too, or select `api`.

`deps` can be a callback over `{ profile, envs, tokens }`, resolved once per session, for a dep
that only runs in some profiles:

```ts
api: {
  deps: ({ profile }) =>
    profile === 'test' ? ['gateway'] : ['codegen', 'gateway'],
},
```

## `command`

- **Type:** `string | (ctx) => … | [either, { watches?: boolean }] | null`
- **Default:** [`serviceDefaults.command`](#servicedefaults), else `'dev'`

How the service runs: a `package.json` script or Makefile target, by name, or a callback that
runs it.

```ts
worker: { command: ['start', { watches: false }] },
api: {
  command: async ({ profile, service, run, exec }) => {
    if (profile !== 'images') {
      return run('dev');
    }
    await exec('docker', ['compose', 'run', '--rm', service.name]);
  },
},
```

- **`watches`** (default `true`) doesn't change how the service runs. It records whether a
  restart is needed after a code edit. See
  [After a code edit](../guide/services.md#after-a-code-edit).
- **`null`** is a service with nothing to run: it never starts, and the picker doesn't list it.

### A callback

The service runs for as long as the callback does, and for as long as a command it started
still runs. It receives what the service's
[`beforeStart`](./lifecycle.md#an-application-service) does (`profile`, `service`, `envs`,
`tokens`, `trigger`, `data`, `buildAddress`, `log`), and:

| Field    | What it is                                                                       |
| -------- | -------------------------------------------------------------------------------- |
| `exec`   | `exec(command, args?, opts?)` runs a command as the service.                      |
| `run`    | `run(script, args?, opts?)` runs one of the service's own scripts or targets.     |
| `signal` | An `AbortSignal`, aborted when the service is being stopped.                      |

- **A command runs in the service's directory**, with the environment its dev process gets.
  `opts` takes `cwd`, `env` and `reject`, as a [hook's `exec`](./lifecycle.md#exec) does.
- **Its output is the service's log.**
- **`exec` and `run` resolve** with `{ exitCode, stdout, stderr }` once the command exits, the
  two holding the last 64 KiB of the lines it printed. A non-zero exit rejects with an error
  that has the `exitCode`, unless `reject: false`.
- **The callback returning** is the service exiting by itself. **It throwing**, a command that
  failed included, is the service crashing: the error goes in its log, and a command it still
  runs is ended.
- **A stop or a restart** ends the commands it runs, and it can start no other: a step of your
  own at a stop goes in [`beforeStop` or `afterStop`](#lifecycle). Each start calls the
  callback again.
- **The service's `beforeStart` and the check of its `port` come first**: a port something
  else holds stops the start before the callback is called.
- **It is called for every service that takes it**, whatever scripts the service has. Give a
  service with nothing to run `command: null`.

## `urls`

- **Type:** `Array<string | { label, url } | (ctx) => string> | (ctx) => Array<…>`

Links on the footer's links row.

```ts
web: {
  port: 3000,
  urls: [
    '',
    '/admin',
    { label: 'storybook', url: 'http://localhost:6006' },
  ],
},
```

A path is based on the service's [public origin](./urls.md), and `''` is the origin itself.
See [Links in the footer](./urls.md#links-in-the-footer).

## `autostart`

- **Type:** `boolean`
- **Default:** `true`

Set `false` to leave a selected service stopped when the session starts. Start it with `s` in
the terminal UI, `stackctl service start -s <service>`, or the control API. A service that waits
for it waits until you do.

## `selectable`

- **Type:** `boolean`
- **Default:** `true`

Set `false` to hide a service from the picker. It still runs as another service's dep, or with
`-s` or `-t`.

## `tags`

- **Type:** `string[]`
- **Default:** `[]`

```ts
services: {
  api: { tags: ['backend', 'data'] },
  worker: { tags: ['backend'] },
  web: { tags: ['frontend'] },
}
```

Labels for picking services together with `-t, --tag`. An empty tag is an error, and a repeated
one counts once. Each resolved service carries its tags, so your own code can select by them,
in a script that imports the config and runs from the workspace root:
`Object.values(config.services).filter((s) => s.tags.includes('backend'))`.

## `dir`

- **Type:** `string`
- **Default:** the service's name

The service's directory under its [`rootDir`](#rootdir), where that isn't its name:

```ts
serviceDefaults: { rootDir: 'apps' },
services: {
  api: {}, // apps/api
  admin: { dir: 'tools/admin' }, // apps/tools/admin
},
```

- **It is relative to the `rootDir` that applies**: the service's own, else the one in
  [`serviceDefaults`](#servicedefaults), else the workspace. An absolute `dir` is taken as it
  is.
- **It is required when nothing else places the service**: no `rootDir` of its own, and
  neither `rootDir` nor `dir` in `serviceDefaults`.
- **The directory must end up inside the workspace**, whatever placed it: its `dir`, its
  `rootDir`, or `serviceDefaults`. One outside fails when the config loads.
- **It decides which `.env` files load**: those of every directory from the root down to it.
  See [Which files load](../guide/env.md#which-files-load).

## `rootDir`

- **Type:** `string`
- **Default:** [`serviceDefaults.rootDir`](#servicedefaults)

The directory this service lives under, when that isn't the default's. Relative to the
workspace, or absolute.

```ts
serviceDefaults: { rootDir: 'apps' },
services: {
  api: {}, // apps/api
  jobs: { rootDir: 'workers' }, // workers/jobs
  docs: { rootDir: '.', dir: '.' }, // the workspace root
},
```

## `env`

- **Type:** `{ inherits?, vars?, override?, additionalFiles? } | (ctx) => vars`

`.env` files, variables and overrides for this service alone, on top of the config's
[`env`](./env.md):

```ts
api: {
  env: {
    vars: { LOG_LEVEL: 'debug' },
    override: ['NODE_OPTIONS'],
    additionalFiles: [{ file: '.env.api', after: '.env' }],
  },
},
```

Each option works as its namesake in the config's [`env`](./env.md), for this service only.
`inherits` decides what happens to the config's:

| Option            | `inherits: true` (default)              | `inherits: false` |
| ----------------- | --------------------------------------- | ----------------- |
| `vars`            | Merged over the config's, its own win.  | Its own only.     |
| `override`        | Added to the config's.                  | Its own only.     |
| `additionalFiles` | Loaded after the config's.              | Its own only.     |

- **A callback stands for `vars`**: `env: ({ envs }) => ({ … })`. Its `envs` holds the service's
  `.env` files and the config's `vars` when it inherits, and its `tokens` are the service's.
- **It reaches the service everywhere**: its process, its callbacks (`port`, `urls`, …), and
  [`stackctl exec` and `run`](../guide/commands.md#naming-a-service) on it. A directory
  that is no service gets the config's `env` alone.
- **`decrypt` is the config's**, and applies to every service either way.
- **A file the config's `additionalFiles` lists** is an error here, unless `inherits: false`.
- **It shows in the resolved config**: `stackctl show-config` prints each service's result as
  `envFiles`, `envOverride` and `envVars`, so don't compose a secret in `vars`.

## `tokens`

- **Type:** `Record<string, string>`

Values for this service's callbacks, merged over the top-level `tokens`. See
[Tokens](./config-file.md#tokens).

## `logs`

- **Type:** `{ timestamps?: boolean, formatter?: (line: string) => string }`

Per-service log options. See [Logs](./logs.md).

## `color`

- **Type:** `string`

The color of the service's log label: a name (`'magenta'`), a hex (`'#af87ff'`),
`'rgb(175,135,255)'` or `'ansi256(140)'`. By default each service gets a color from a palette.

## `publicOrigin`

- **Type:** `{ scheme?, subdomain?, domain?, port? } | (ctx) => …`

Overrides parts of the service's public origin, the URL in its `PUBLIC_ORIGIN`. See
[`publicOrigin`](./urls.md#publicorigin).

## `lifecycle`

- **Type:** `{ beforeStart?, afterStart?, afterReady?, beforeStop?, afterStop? }`, each an
  async function

Steps of your own that the session runs around the service's dev process: before it starts,
once it is ready, before it stops.

```ts
api: {
  port: 3001,
  healthcheck: '/health',
  lifecycle: {
    beforeStart: async ({ exec }) => {
      await exec('pnpm', ['generate']);
    },
    afterReady: async ({ buildAddress, log }) => {
      log(`docs at ${buildAddress({ path: '/docs' })}`);
    },
  },
},
```

- **`exec` runs in the service's directory**, with the environment its dev process gets.
- **When each hook runs, what it receives and what a failure does** are on
  [Lifecycle hooks](./lifecycle.md#an-application-service).

## `serviceDefaults`

A top-level block, beside `services`: what every service takes unless it sets the field itself.

```ts
export default defineConfig({
  serviceDefaults: {
    rootDir: 'apps',
    command: ({ profile, run }) =>
      run(profile === 'test' ? 'start' : 'dev'),
  },
  services: {
    api: { port: 3001 },
    docs: { rootDir: '.', dir: '.', command: 'docs:dev' },
  },
});
```

| Option      | What it is                                                                         |
| ----------- | ---------------------------------------------------------------------------------- |
| `rootDir`   | The directory services live under: each is at `<rootDir>/<name>`. A string, or `({ service }) => string`. **Recommended.** |
| `dir`       | `({ rootDir, serviceName, service }) => string`: a service's directory under its `rootDir`, where that isn't its name. |
| `command`   | Every service's [`command`](#command): a script name or a callback, never `null`.   |
| `lifecycle` | Hooks every service runs, as its own [`lifecycle`](#lifecycle) does.                |

A `rootDir` that depends on the service:

```ts
serviceDefaults: {
  rootDir: ({ service }) =>
    service.tags.includes('backend') ? 'backend' : 'frontend',
},
```

- **A service's own value wins**: its `command` (`null` included), its `rootDir`, its `dir`.
- **A hook both set runs twice**: the default's first, then the service's own. A default hook
  that fails keeps the service's own from running.
- **The `rootDir` and `dir` callbacks get `service`**: its `name`, `tags` and `tokens`, as the
  config wrote them.
- **`dir` also gets the `rootDir`** that applies to the service: its own, else the default's,
  else `undefined`.
- **A `command` callback and a hook here** get the service they run for as `service` (its
  `name`, `tags`, `port` and the rest), its `envs`, and the config's top-level `tokens`.

## Service names

A name must not be an integer-like string (`'2'`): JavaScript reorders such keys, which would
change the start order. An application service and an [infra service](./infra.md) can't share
a name.
