import { defineConfig } from 'stackctl';

// stackctl runs its own docs site: `pnpm dev` starts VitePress behind the dev reverse proxy, at
// http://docs.localhost:<DEV_REVERSE_PROXY_PORT>. Its ports are in `.env.development`.
//
// With a TLS terminator serving a real domain in front of the proxy (docs/config/reverse-proxy.md,
// "Behind a TLS terminator"), name the domain as ROOT_DOMAIN in `.env.development.local`, and the
// site is at https://docs.<ROOT_DOMAIN> instead. A worktree of this repo gets ports of its own
// (`.env.<profile>.worktree`), and a domain of its own where the terminator serves one. Where it
// doesn't, that file sets STACKCTL_WORKTREE and the site is on localhost, at
// http://docs.localhost:<its DEV_REVERSE_PROXY_PORT>.

export default defineConfig({
  env: {
    additionalFiles: ({ profile }) => [
      { file: `.env.${profile}.worktree`, after: '.env.<profile>.local' },
    ],
  },
  reverseProxy: {
    port: ({ envs }) => Number(envs.DEV_REVERSE_PROXY_PORT),
    publicAddress: ({ envs }) =>
      envs.ROOT_DOMAIN && !envs.STACKCTL_WORKTREE
        ? { domain: envs.ROOT_DOMAIN, scheme: 'https' }
        : {
            domain: 'localhost',
            scheme: 'http',
            port: Number(envs.DEV_REVERSE_PROXY_PORT),
          },
    routes: [{ subdomain: 'docs', service: 'docs' }],
  },
  services: {
    // The site lives at the repo's root, and its dev script is the root's `docs:dev`.
    docs: {
      dir: '.',
      command: 'docs:dev',
      port: ({ envs }) => Number(envs.DOCS_PORT),
      // VitePress compiles the first page it is asked for.
      healthcheck: { url: '/', timeout: 5000 },
      urls: [''],
    },
  },
});
