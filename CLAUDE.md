# stackctl

Monorepo for the published `stackctl` npm package.

- `packages/stackctl/` — the package source.
- `example/` — an example monorepo that uses the package through `link:../packages/stackctl`.
- `docs/` — the documentation: the site, `llms.txt`, and the copy inside the package.
- `maintenance/` — the project's own notes and tooling. See [Maintenance](#maintenance).
- `logo/` — the icon and its renders; see
  [`.claude/rules/project-wording.md`](.claude/rules/project-wording.md#the-icon).

## Git workflow

@~/Dev/synced-utils/docs/git-workflow.md

## Sample data is synthetic

This is a public repository. Example log lines, fixtures, test inputs and doc snippets use
neutral, invented technical content: generic service names (`api`, `web`, `worker`), `SELECT`
queries, `foo`/`bar`. Never a real person's name, a real message, a private project or any other
detail of someone's life. If you're unsure whether a value is personal, use a placeholder.

## Building

```sh
pnpm build
```

It runs tsdown (`packages/stackctl/tsdown.config.ts`), then `pnpm docs:package`,
which builds the docs site and copies its `llms.txt` and pages into `packages/stackctl/docs/`.
CI and `release.yaml` use the same command.

- **tsdown in unbundle mode**: one `dist/*.js` per source file, with its map and `.d.ts`. It
  type-checks while it writes the declarations, so a type error fails the build.
- **Relative imports carry no extension** (`from './config'`); the build writes them out as
  `./config.js`. Node can't run the sources as they are: a script that imports `src/` needs a
  resolve hook, as `scripts/focus-preview.ts` has.
- **An install builds the CLI** (the root `prepare`), so `stackctl` runs in a fresh checkout.
- **`example/` links the package**, so a build reaches it at once: `pnpm build`, then
  `cd example && pnpm dev`. It is an install of its own: `pnpm --dir example install` once in a
  new checkout, before `pnpm lint`, whose type-aware rules read it. Its ports are its own env
  files' and are never moved, so run it in one checkout at a time.

## Testing changes

```sh
pnpm lint         # oxlint, oxfmt --check, and the docs' snippet width
pnpm test         # the unit specs and the type-level tests
pnpm test:types   # the type-level tests alone
pnpm test:e2e     # the real CLI on a pseudo-terminal; about 25 s, needs python3
```

- **Tests that run the compiled CLI** build it themselves (`buildForTests`,
  `src/cli-spec/build.ts`), so they never need `dist/`.
- **`pnpm test:e2e`** (`packages/stackctl/e2e/`) drives the picker, the run screen, quitting and
  the sessions without a TTY, in a temp workspace of three services. `pnpm test` doesn't pick its
  files up (`*.e2e.spec.ts`); CI runs both.
- **Every port the suites bind comes from `src/cli-spec/ports.ts`**, by name: `testPort('e2eApi')`.
  A worktree moves them into a block of its own, so two can run the suites at once. Nothing else
  in a spec writes a port number it binds.
- **Infra, the dev reverse proxy and the `R` reset are checked by hand**: drive them through a
  pseudo-terminal with the `testing-behavior-with-pty` skill, against `example/`.

### Type-level tests assert types, not "some error"

`defineConfig`'s inference is asserted in `packages/stackctl/src/config.test-d.ts` with vitest's
`expectTypeOf`. It is a no-op without the type checker, which is why those assertions live in
`*.test-d.ts`, in a Vitest project of their own (`types`).

- **Prefer `expectTypeOf` to `@ts-expect-error`.** The directive passes when the line errors for
  any reason, which has hidden a bug here. Assert the type:
  `expectTypeOf(ctx.port).toEqualTypeOf<number>()`,
  `expectTypeOf(ctx.tokens).not.toHaveProperty('region')`.
- **Keep `@ts-expect-error` for what must not compile** (an unknown field, a bad name), and
  confirm it fails for the intended reason.
- **A config field lives in two places**: its valibot schema in `config-schema.ts`, which
  validates and holds no docs, and its type in `config.ts`, which carries its JSDoc.
  `config.test-d.ts` compares the two, so the run fails until they agree.
- **Declare each field directly on the object type**, not through `Omit`/`Pick`: TypeScript 7.0's
  editor shows no hover docs for a field reached through a mapped type.

## Documentation

One set of Markdown pages in `docs/`, read three ways:

- **The site, https://stackctl.dev**: VitePress (`docs/.vitepress/config.ts` has the nav and
  sidebar). `pnpm dev` runs it under stackctl itself, the root `stackctl.config.ts`, on the ports
  in `.env.development`; `stackctl --profile development show-config` prints where.
- **`llms.txt`**: an index, the whole site in one file, and a Markdown copy of every page. A
  page's frontmatter `description` is its line in the index, so write it for an agent choosing
  what to read.
- **Inside the npm package**: `pnpm docs:package` copies `llms.txt` and the pages into
  `packages/stackctl/docs/` (generated, gitignored), where the installed agent guidance points.

| Section           | Pages                                                                        |
| ----------------- | ---------------------------------------------------------------------------- |
| `docs/guide/`     | How to do things: services, the terminal UI, environment, commands, logs, tests. |
| `docs/config/`    | One page per part of `stackctl.config.ts`.                                   |
| `docs/recipes/`   | One page per recipe: a whole config for one job, linking to the config pages. |
| `docs/reference/` | The CLI, the control API, the SDK.                                           |
| `docs/ai/`        | How stackctl serves coding agents, and the playbook `llms.txt` sends one to first. |

`README.md` is a short landing page with absolute links; `release.yaml` copies it into the
package. Contributor internals are not part of the site: they live in
`maintenance/docs/architecture/`.

### Keep the docs in lockstep

A change to how stackctl is configured, invoked or driven (`defineConfig` options, CLI flags, the
control API, the SDK) updates the docs in the same change. Grep `docs/`, the README,
`skills/stackctl/SKILL.md` and `assets/agent-rules.md` for the affected names and reconcile every
hit.

- **One home per fact.** A config option is documented on its `docs/config/` page, a command on
  `reference/cli.md`, an endpoint on `reference/control-api.md`. Guide pages, recipes and the
  playbook show the flow and link there.
- **Agents read the same pages.** There is no separate agent guide. Detail only an agent needs
  goes in the page that owns the topic, inside `<llm-only>`.
- **Lead with an example**, then a table of options, then one-line bullets for the rules.
- **Links between pages are relative and end in `.md`**, so they work on the site, on GitHub and
  in the packaged copies. `pnpm docs:build` fails on a dead one.
- **A new page** goes in the sidebar in `docs/.vitepress/config.ts`, with a `description`.
- **A screen of the terminal UI is a recording**, not a hand-drawn block. When the screen it
  shows changes, re-record it: see
  [`maintenance/scripts/demo/CLAUDE.md`](maintenance/scripts/demo/CLAUDE.md). The `/commit` skill
  does it for you.
- **A `ts` snippet stays within 75 columns.** `pnpm format` rewraps one that overflows, and
  `pnpm lint` fails on a line still over. A trailing comment that overflows goes on its own line
  above the code, by hand.
- **Hand-formatted.** Never run a Markdown formatter on the docs or the README.

The rules for what the pages say load when one is read or edited:

| Rule                                                                 | What it covers                                     |
| -------------------------------------------------------------------- | -------------------------------------------------- |
| [`docs-concise.md`](.claude/rules/docs-concise.md)                   | Only what a developer needs, and `<llm-only>`.     |
| [`docs-no-history.md`](.claude/rules/docs-no-history.md)             | The current surface only; history is the changelog's. |
| [`public-docs-audience.md`](.claude/rules/public-docs-audience.md)   | Written for the people who use stackctl, the changelog too. |
| [`project-wording.md`](.claude/rules/project-wording.md)             | One headline and one description, everywhere.      |

### What stackctl installs for agents

Two files in `packages/stackctl/` are what stackctl offers to install in a user's repo
(`src/agent-guidance.ts`). Neither holds documentation: content goes in the docs.

- **`skills/stackctl/SKILL.md`**: a description of what stackctl covers, and a body that tells
  the agent to read `node_modules/stackctl/docs/llms.txt`. Not an `@` reference, which would load
  the whole file on every invocation.
- **`assets/agent-rules.md`**: the always-on text, written to `.claude/rules/stackctl.md` and to
  a marked block in `AGENTS.md`. Every agent session in every repo that uses stackctl pays for
  each line of it.
- **The skill's frontmatter must start on line 1.** The managed banner is a YAML comment inside
  it for that reason; above the `---`, the `description` the skill is invoked by is lost.
  `skill.spec.ts` guards this.
- **Before changing either, or the playbook**, read
  [`maintenance/docs/agent-guidance-experiment.md`](maintenance/docs/agent-guidance-experiment.md)
  and measure the change with `maintenance/scripts/agent-eval/` (its README has the commands).

## Changelog and releases

A merged pull request whose `CHANGELOG.md` has a new top `## X.Y.Z` heading **is** a release:
`release.yaml` publishes it on the merge. `main` takes changes only through pull requests.
[RELEASING.md](RELEASING.md) has the flow.

- **Write the entry in the feature branch**, in the same change, for anything a user of stackctl
  would notice: one sentence with a bold summary, grouped as RELEASING.md shows.
- **A released version takes no new entries.** If the top heading is already released, add a new
  heading above it; CI's `node maintenance/scripts/changelog.ts check` fails the pull request
  otherwise. Rewording a released entry is fine.
- **No entry means no release.** A change nobody using stackctl would notice (docs, tests,
  refactors, CI) adds none.
- **After a merge, check what it shipped**, as the guide does for a deploy:
  - **A release** (a new top heading): the merge commit's `release` run
    (`gh run list --workflow release --branch main --limit 1`, then `gh run watch <id>
    --exit-status`), then `npm view stackctl version` names it.
  - **A docs change** (`docs/`, `logo/`, the root `package.json` or `pnpm-lock.yaml`): the
    `docs` run the same way, then the changed page on https://stackctl.dev shows the change.

## Maintenance

`maintenance/` holds what keeps stackctl in shape, shipped with neither the package nor the site.
A note goes in `maintenance/docs/`, a script in `maintenance/scripts/`, and each gets a row here.
A script runs from the repo root, as `node maintenance/scripts/<name>.ts`.

| Path                                            | What it is                                     |
| ----------------------------------------------- | ---------------------------------------------- |
| `maintenance/docs/agent-guidance-experiment.md` | How stackctl tells coding agents about itself: the research, the eval and the decision. |
| `maintenance/docs/architecture/`                | Contributor internals: the terminal UI's rendering, shutdown, the dev reverse proxy. |
| `maintenance/scripts/agent-eval/`               | The agent eval: Claude Code under each guidance setup, graded. |
| `maintenance/scripts/demo/`                     | The docs' terminal recordings and the agent conversations they replay. |
| `maintenance/scripts/package-docs.ts`           | Copies the built site's `llms.txt` and pages into the package. |
| `maintenance/scripts/format-docs-snippets.ts`   | Keeps the docs' `ts` snippets within 75 columns. |
| `maintenance/scripts/changelog.ts`              | Reads the release state out of `CHANGELOG.md`, for CI and `release.yaml`. |
| `maintenance/scripts/check-source-maps.ts`      | Checks that the built source maps point into `src/`, in CI. |
| `maintenance/scripts/icon-themes.ts`            | Writes `logo/icon-themes/` from `logo/logo-small.svg`. |

## Terminal UI internals

The runtime is in `src/session/` (`Session`, over `Supervisor`, `ServiceProcess`, `Readiness`
and `LogStore`), shared by the terminal UI, headless mode and the control API. The screens are in
`src/tui/`, each a pure reducer and a pure layout that feeds both drawing and click hit-testing.

- **Before changing the log viewport, scrolling, the footer, the commands menu, the picker,
  clicks, selection, or how output reaches the screen**, read
  [`maintenance/docs/architecture/rendering.md`](maintenance/docs/architecture/rendering.md).
- **Before changing how a session shuts down**, read
  [`maintenance/docs/architecture/exiting.md`](maintenance/docs/architecture/exiting.md).
