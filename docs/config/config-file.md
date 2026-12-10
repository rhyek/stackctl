---
description: stackctl.config.ts - where it lives, every top-level defineConfig option, callbacks, the session's lifecycle hooks, typed tokens, splitting the config across files with the types of every part and hook context, typed service names and the type check before start and run.
---

# The config file

stackctl reads one file, `stackctl.config.ts`, at the root of the workspace. It is ordinary
TypeScript: your editor completes every option and flags a misspelled service name.

```ts
import { defineConfig } from 'stackctl';

export default defineConfig({
  serviceDefaults: { rootDir: 'apps' },
  services: {
    api: { port: 3001, healthcheck: '/health' },
    web: { port: 3000, deps: [{ service: 'api', wait: true }] },
  },
});
```

The **workspace** is the nearest directory, at or above the one you run `stackctl` in, that
holds the config (`.ts`, `.mts`, `.js` or `.mjs`), so every command works from anywhere in the
repo.

## Options

| Option            | What it is                                                                                         |
| ----------------- | -------------------------------------------------------------------------------------------------- |
| `services`        | Your application services, keyed by name. See [Services](./services.md). Without it, the config sets the environment of `exec` and `run` alone. |
| `serviceDefaults` | What every service takes unless it sets it: where it lives (`rootDir: 'apps'` puts each at `apps/<name>`) and how it runs. See [`serviceDefaults`](./services.md#servicedefaults). |
| `env`             | Variables of the config's own, and how `.env` files load. See [Environment](./env.md).              |
| `logs`            | On-screen timestamps. See [Logs](./logs.md).                                                        |
| `infra`           | Databases, caches and other Docker Compose services. See [Infra](./infra.md).                       |
| `session`         | `lifecycle`: the session's own [lifecycle hooks](./lifecycle.md). See [The session's hooks](#the-sessions-hooks). |
| `reverseProxy`    | A dev reverse proxy with a hostname per service. See [Reverse proxy](./reverse-proxy.md).           |
| `webui`           | The session's terminal UI in a browser. See [Web UI](./webui.md).                                   |
| `urls`            | Workspace-wide footer links, not tied to a service. See [URLs and origins](./urls.md#links-in-the-footer). |
| `tokens`          | Values of your own, handed to every callback. See [Tokens](#tokens).                                |
| `apiPort`         | Pins the [control API](../reference/control-api.md)'s port. By default a free one is picked. A pinned port serves one profile's session at a time. |
| `workspaceDir`    | The root that service directories resolve against: relative to the config file's directory, or absolute. Defaults to the config file's directory, and is rarely set. |

## Callbacks

stackctl does no string interpolation: a `$` in a config string is a `$`. A value that depends
on the environment is a plain function of it instead, which your editor type-checks.

```ts
services: {
  api: {
    port: ({ envs }) => Number(envs.API_PORT),
    // a path needs no callback: it is probed on the service's port
    healthcheck: '/health',
    urls: [
      {
        label: 'debug',
        url: ({ port }) => `http://localhost:${port + 1}`,
      },
    ],
  },
},
```

Most options take a literal or a callback. A service's callbacks get one object:

| Key            | What it is                                                                                     |
| -------------- | ---------------------------------------------------------------------------------------------- |
| `envs`         | The environment the service gets: its resolved [`.env` files](../guide/env.md) and the shell's. |
| `tokens`       | The top-level `tokens`, with the service's own merged over them.                               |
| `service`      | `{ name, kind, tags }`, and for `healthcheck` and `urls` also `port`, `route` and `publicOrigin`. |
| `port`         | `healthcheck` and `urls` only: the service's port, as a `number`.                              |
| `buildAddress` | `healthcheck` and `urls` only: builds a URL from the service's origin. See [`buildAddress`](./urls.md#buildaddress). |

Workspace-level callbacks (`env.vars`, `reverseProxy.port`, the top-level `urls`) belong to no
service and get `{ envs, tokens }`.

- **Callbacks are synchronous and run once**, when the config loads. Restart stackctl to pick
  up a changed value.
- **Reading `port` in a callback of a service with no `port`** is an error at load, naming the
  service.
- **Callbacks under `lifecycle` are the exception**: they are async, and run around stackctl's
  own steps (a start, a stop), not at load. See [Lifecycle hooks](./lifecycle.md).

## The session's hooks

`session.lifecycle` takes the session's own [lifecycle hooks](./lifecycle.md): `beforeStart`,
`afterStart`, `afterReady`, `beforeStop` and `afterStop`. `beforeStart` runs once as a session
starts, before its infra and its services. For steps that keep a checkout in shape, such as
removing a directory the repo no longer has, which git leaves behind full of ignored files:

```ts
import fs from 'node:fs';
import path from 'node:path';
import { defineConfig } from 'stackctl';

export default defineConfig({
  serviceDefaults: { rootDir: 'apps' },
  services: { api: {}, web: {} },
  session: {
    lifecycle: {
      beforeStart: async ({ workspaceDir, log }) => {
        const old = path.join(workspaceDir, 'apps/legacy');
        if (fs.existsSync(old)) {
          fs.rmSync(old, { recursive: true });
          log('removed apps/legacy');
        }
      },
    },
  },
});
```

- **When each runs, what it receives (`mode` among it) and what a failure does** are on the
  [lifecycle page](./lifecycle.md#the-session).

## Tokens

`tokens` are named values for your callbacks, typed from what you write. A service's own
`tokens` are merged over the top-level ones, and are private to that service:

```ts
export default defineConfig({
  serviceDefaults: { rootDir: 'apps' },
  tokens: { domain: 'example.test' },
  services: {
    api: {
      tokens: { region: 'us-east' },
      // tokens is { domain, region }: tokens.regoin would not compile
      urls: [({ tokens }) => `https://${tokens.region}.${tokens.domain}`],
    },
    web: {}, // tokens is { domain }
  },
});
```

Closing over an ordinary `const` in the config file works just as well.

## Inspecting the result

[`stackctl show-config`](../reference/cli.md#stackctl-show-config) prints the fully resolved
config as JSON, with no session running: callbacks run, defaults applied, every port and URL
filled in.

```bash
stackctl show-config | jq '.services | map_values({ port, publicOrigin })'
stackctl show-config --profile test
```

The config's default export is that same resolved object, so another script can import it:

```ts
import config from './stackctl.config.ts';

config.services.api.port; // number | undefined
```

## Splitting the config across files

A part of the config can live in its own file and still be checked where it is written. Use
`satisfies` with one of these types:

| Type                                           | For                                             |
| ---------------------------------------------- | ----------------------------------------------- |
| `ServiceInput<Names>`                          | one application service                         |
| `DockerComposeServiceInput`                    | one infra service                               |
| `DockerComposeServicesInput`                   | Docker Compose's `services` map                 |
| `ReverseProxyRoute<Names>`                     | one `reverseProxy.routes` entry                 |
| `ReverseProxyInput`, `DockerComposeInfraInput` | a whole `reverseProxy` or provider block        |

```ts
// infra/queue.ts
import type { DockerComposeServiceInput } from 'stackctl';

export const queue = {
  lifecycle: {
    afterReady: async ({ envs, log }) => {
      log(`queue admin on ${envs.QUEUE_ADMIN_PORT}`);
    },
  },
} satisfies DockerComposeServiceInput;
```

```ts
// stackctl.config.ts
import { defineConfig } from 'stackctl';
import { queue } from './infra/queue.ts';

export default defineConfig({
  serviceDefaults: { rootDir: 'apps' },
  services: { api: {}, worker: {} },
  infra: { 'docker-compose': { services: { db: {}, queue } } },
});
```

Node loads the config directly, so its files import each other by their real `.ts` name. Set
`allowImportingTsExtensions` in `tsconfig.json` for the type checker.

`Names` is the union of service names the part may refer to (`'api' | 'web'`). Use
`satisfies`, not a type annotation: an annotation widens the part's names to `string`, and
`defineConfig` can no longer check them.

A `lifecycle` hook written as a function of its own takes its context type, such as
`ServiceStartContext`: each hook's is on the
[lifecycle page](./lifecycle.md#when-each-hook-runs).

"The project" is `infra['docker-compose'].lifecycle`. Each takes the config's `tokens` type as
an argument: `ServiceStartContext<{ domain: string }>`. A function any hook can take, at any
level, takes `LifecycleContext`, what every hook gets.

A function shared by several of an infra service's phases takes `DockerComposeCallbackContext`.

```ts
import type { DockerComposeReadyContext } from 'stackctl';

export async function afterReady({
  exec,
  fresh,
}: DockerComposeReadyContext) {
  await exec('pnpm', ['migrate'], { cwd: 'libs/db' });
  if (fresh) {
    await exec('pnpm', ['seed'], { cwd: 'libs/db' });
  }
}
```

## Typed service names

Optional. To use your service names as a type in other scripts, name the config value and
register it:

```ts
const config = defineConfig({/* … */});
export default config;

declare module 'stackctl' {
  interface Register {
    serviceConfigs: typeof config.services;
    infraServices: typeof config.infra; // leave out without infra
  }
}
```

`ServiceName`, `InfraServiceName` and `ServiceConfig<'api'>`, imported from `stackctl`, are
then your own names and types, and `startStack()`'s `origins` is keyed by them.

## Type checking

`stackctl start` and `stackctl run` type-check `stackctl.config.ts` before anything else, and
exit with code `1`, printing tsc's errors, when it has one:

```text
stackctl: stackctl.config.ts has type errors:

stackctl.config.ts(4,24): error TS2322: Type 'string' is not assignable to type 'number'.
```

- **The check runs the `tsc` of the `typescript` installed beside the config**, in the workspace
  root's `node_modules`. Without one, there is no check.
- **The `tsconfig.json` beside the config sets the compiler options.** The config, and the source
  files it imports, are checked against the declarations they use, never the declaration files
  themselves, so an error inside one in `node_modules` doesn't count. Nothing is written.
  Without a `tsconfig.json`, the check runs with `--strict`, `--module nodenext` and
  `--target esnext`.
- **A JavaScript config (`.js`, `.mjs`) isn't checked**, and no other command checks.

## `--workspace-dir`

The `--workspace-dir <dir>` flag (and `workspaceDir` in the [SDK](../reference/sdk.md))
names the directory holding the config, relative to the current directory or absolute, to run
stackctl against a workspace from outside it.
It is not the config's `workspaceDir` option above.
