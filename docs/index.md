---
layout: home

hero:
  name: stackctl
  text: Run your monorepo's stack in one terminal.
  tagline: A terminal UI and CLI for a monorepo's services, infrastructure, tests and CI during development.
  image:
    src: /logo.svg
    alt: stackctl
  actions:
    - theme: brand
      text: Get started
      link: /guide/getting-started
    - theme: alt
      text: Why stackctl
      link: /guide/why
    - theme: alt
      text: GitHub
      link: https://github.com/rhyek/stackctl

demo:
  src: /casts/demo-1796879208.cast
  alt: stackctl's terminal UI running the example monorepo

config:
  title: One file describes the stack.
  details: Services, what each one needs, how to tell it is ready, and the infrastructure under them, in TypeScript your editor checks. The terminal UI, your tests, CI and coding agents all read the same file.
  linkText: The config file
  link: /config/config-file

cli:
  title: Orchestrate your stack from the CLI.
  details: Reset the infra, start the services a tag picks along with what they need, run a command in their environment, and stop it all. Here, a browser test run in its own profile, beside the dev session you're working in.
  linkText: The CLI
  link: /reference/cli

sdk:
  title: Includes a powerful SDK.
  details: Everything the CLI does, from your own scripts and test suites, typed. The same run, call for call, with results to act on instead of exit codes.
  linkText: The SDK
  link: /reference/sdk

agents:
  title: Your coding agent runs it too.
  details: It works from the config you wrote, so it knows what your stack is made of. It can start, stop and restart your services, check which are healthy, run your tests in a session of their own and read the logs when something breaks.
  linkText: stackctl for coding agents
  link: /ai/overview
  src: /casts/agent-tests-1797960181.cast
  alt: Claude Code runs the backend's tests against a test-profile session, up for as long as they run

features:
  # Each card: the feature's name beside its icon, then what it does. A name that doesn't say it
  # all gets a subtitle, opening `details` as a `.feature-subtitle` (theme/custom.css lays it out).
  - icon: 🧩
    title: Config
    details: "<span class='feature-subtitle'>One typed config</span>Describe every service once in stackctl.config.ts. Pick one and the services it needs come with it, started in order."
    link: /config/config-file
  - icon: 🖥️
    title: Terminal UI
    details: "Every service's output in one log you can filter. Structured logs are made readable: a JSON line from pino or Go's slog shows as its level, its message and its fields, with no pretty-printer in your code."
    link: /guide/terminal-ui
  - icon: 🤖
    title: AI agents
    details: "A headless mode, a localhost control API, an installable skill and llms.txt let an agent run your project the way you do."
    link: /ai/overview
  - icon: 🌐
    title: Web UI
    details: "<span class='feature-subtitle'>Your terminal UI in a browser</span>Open it in a browser tab, or embed it in your own dashboard. Each tab has its own scroll and filter, and none can end the session."
    link: /config/webui
  - icon: 🐳
    title: Infra
    details: "Point it at your docker-compose.yaml. Databases and brokers come up, get healthy and get migrated before your services start."
    link: /config/infra
  - icon: 🌱
    title: Env files
    details: "Layered per workspace, service and profile, injected into each process and reloaded when one changes."
    link: /guide/env
  - icon: 🔀
    title: Reverse proxy
    details: "<span class='feature-subtitle'>A hostname per service</span>Optional: each service gets a host of its own, over TLS too, with a status page while it starts."
    link: /config/reverse-proxy
  - icon: 🪝
    title: Lifecycle hooks
    details: "Run your own steps when things start and stop. Generate code before a service starts, register a webhook once it is ready and remove it before it stops, or migrate the database as soon as it is up."
    link: /config/lifecycle
  - icon: 🛠️
    title: Services
    details: "<span class='feature-subtitle'>In any language</span>A service is a dev script in package.json or a Makefile target, so Node, Go and Rust services run side by side."
    link: /guide/services
---
