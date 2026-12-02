---
description: Recipe - run every service from its built Docker image in one profile and from its dev script in the others, with a command callback and a beforeStart hook in serviceDefaults.
---

# Run services from built images

In a profile of its own, each service runs from its built image, through Docker Compose, where
the other profiles run its `dev` script. One [`command`](../config/services.md#command)
callback and one hook in [`serviceDefaults`](../config/services.md#servicedefaults) do it for
every service:

```ts
import { defineConfig } from 'stackctl';

export default defineConfig({
  serviceDefaults: {
    rootDir: 'apps',
    command: async ({ profile, service, run, exec }) => {
      if (profile !== 'images') {
        return run('dev');
      }
      const { name } = service;
      await exec('docker', [
        'compose',
        'run',
        '--rm',
        '--service-ports',
        '--name',
        name,
        name,
      ]);
    },
    lifecycle: {
      beforeStart: async ({ profile, service, exec }) => {
        if (profile === 'images') {
          await exec('docker', ['rm', '-f', service.name], {
            reject: false,
          });
        }
      },
    },
  },
  services: {
    api: { port: 3001, healthcheck: '/health' },
    web: { port: 3000, deps: [{ service: 'api', wait: true }] },
  },
});
```

```sh
stackctl --profile images
```

- **The [profile](../guide/env.md#profiles) picks the branch.** Every other profile runs each
  service's `dev` script.
- **`docker compose run` is the service** while it runs: its output is the service's log, and a
  stop or a restart of the service ends it.
- **The `beforeStart` hook** clears a container an earlier run left behind under the same
  name, which would still hold the service's port. It runs before stackctl checks that the port
  is free. `reject: false` keeps it from failing when there is none.
- **`port`, `healthcheck` and `deps` work as they do for a dev script**: stackctl probes the
  port the container publishes.
- **A service that shouldn't run this way** sets its own `command`: a script name, or `null`
  for one with nothing to run.
