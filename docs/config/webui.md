---
description: The webui option - the session's terminal UI in a browser, its port, routing it through the reverse proxy, and embedding it in another page.
---

# Web UI

A session can serve its [terminal UI](../guide/terminal-ui.md) to a browser: the same run
screen, with its log, footer, keys and mouse, drawn in the page by a terminal emulator.

```ts
export default defineConfig({
  webui: { port: 4100 }, // http://localhost:4100
  services: {/* … */},
});
```

Each browser tab gets its own view of the session: its own scroll, filter and size. A tab can
do what the terminal can (start, stop and restart services, run their scripts, filter, copy)
but two things: it has no quit key, and its [commands menu](../guide/terminal-ui.md) lists a
service's scripts only, with no custom shell command. A headless session serves it too, so it
is how you watch a session that has no terminal.

> [!WARNING]
> The web UI has no login. Whoever reaches it can stop and restart your services and run
> their scripts. It listens on `127.0.0.1` only; anything that makes it reachable from
> other machines, such as a [reverse proxy](#through-the-reverse-proxy) behind a public
> domain, makes it reachable to them too. Put your own access control in front.

## Options

| Option           | Default      | Env                   | What it is                                    |
| ---------------- | ------------ | --------------------- | --------------------------------------------- |
| `port`           | **required** | `STACKCTL_WEBUI_PORT` | Where it listens, on `127.0.0.1`.             |
| `allowedOrigins` | none         |                       | Other origins that may [embed it](#embedding-it-in-another-page). |

The block's presence enables it: remove it to turn the web UI off, or turn it off in some
profiles with [a callback](#per-profile). `webui: true` is `webui: {}`, for a port from the
environment.

- **The env variable** sets the port when the config doesn't, from your `.env` files or the
  shell. A shell value wins over a file's, so `STACKCTL_WEBUI_PORT=4199 sctl` moves it for
  one run. Give each [profile](../guide/env.md#profiles) its own, in its `.env.<profile>`
  file: a port serves one session at a time.
- **No port, or one that isn't valid,** fails the session at startup, saying where the value
  came from. So does a port a service, the reverse proxy or the control API already has.
  `stackctl exec`, `run` and the other commands don't need it.
- **When the session ends**, an open tab says so and keeps trying: the next session on the
  same port shows up in it.

## Per profile

`webui` can be a callback over `{ profile, envs, tokens }`, the workspace's
[environment](../guide/env.md) for the session's profile. It returns the options, `true`, or
`false` for no web UI in that profile:

```ts
webui: ({ profile, envs }) =>
  profile === 'preview' ? { port: Number(envs.PREVIEW_UI_PORT) } : false,
```

- **A route to the web UI stays valid** in a profile where it is off: the proxy answers it
  with a page saying so.
- **A callback that throws**, or returns anything else, fails the config's load.

## Through the reverse proxy

A [route](./reverse-proxy.md#routes) can name the web UI as `'stackctl:webui'`, once `webui`
is set:

```ts
reverseProxy: {
  port: 4000,
  routes: [
    { subdomain: 'stackctl', service: 'stackctl:webui' },
    { subdomain: 'app', service: 'web' },
  ],
},
```

It is then at `http://stackctl.localhost:4000`. The proxy forwards to it from the start,
before any service is up.

The web UI answers only to `localhost`, `127.0.0.1`, `[::1]` and the proxy's
[`publicAddress`](./reverse-proxy.md#publicaddress) domains. A TLS terminator in front works
as long as its domain is the proxy's `publicAddress`. A route takes a whole host: the web UI
can't be served under a path.

## Embedding it in another page

Another site may show the web UI in an `<iframe>`, a dashboard listing your environments
say, when its origin is in `allowedOrigins`:

```ts
webui: {
  port: 4100,
  allowedOrigins: ['https://console.example.dev'],
},
```

```html
<iframe
  src="https://stackctl.example.dev/"
  allow="clipboard-write"
></iframe>
```

- **Every other site is refused** the frame, so an unrelated page can't show a live session.
- **Keys go to the terminal UI** while the frame has focus, Esc included: give your modal a
  close button of its own.
- **`allow="clipboard-write"`** lets a copy in the frame reach the browser's clipboard.

Copying in the web UI needs a page browsers consider secure: `https://`, or `localhost`.

<llm-only>

## When the web UI misbehaves

- **"The web UI refused this page"**: the socket came from a page at another address than the
  web UI's own, such as a proxy that rewrites the `Host` header. Open the web UI at its own
  address, or frame it with `allowedOrigins`.
- **The page keeps saying "Waiting for the session…"**: no session is serving the web UI on
  that port, or a proxy in front doesn't forward WebSocket upgrades.
- **`421 Misdirected Request`**: the request's `Host` is not `localhost`, `127.0.0.1`, `[::1]`
  or under the proxy's `publicAddress` domains.
- **A frame shows nothing**: the embedding page's origin is missing from `allowedOrigins`.

</llm-only>
