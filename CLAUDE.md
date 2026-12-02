# stackctl

Monorepo for the published `stackctl` npm package.

- `packages/stackctl/` — the package source.
- `example/` — a self-contained example monorepo that consumes the package via
  `stackctl: link:../packages/stackctl` (see `example/package.json`).
- `maintenance/` — the project's own notes and tooling. See [Maintenance](#maintenance).
- `logo/` — the icon, its renders for the site and its files for VS Code's icon themes. The site
  serves its files through symlinks in `docs/public/`; see
  [`.claude/rules/project-wording.md`](.claude/rules/project-wording.md#the-icon).

## No worktrees — work in the main checkout

Never create a git worktree for this repo, and never work in one. Work in the main checkout
(`~/Dev/personal/published/stackctl`), switching branches there. Other projects on this machine
use stackctl through `link:` to this checkout's `packages/stackctl`, so a change is only testable
in them once it is built here; a build in a worktree reaches none of them.

## NEVER commit personal content — hard rule

This is a **public** repository. Do not put any of the user's personal material into the code,
docs, tests, comments, commit messages, or example/fixture data — **ever**. That includes:

- Personal conversations or message content (texts, DMs, chat/dating-app messages), from any
  source or any language.
- Real names of people, contacts, or private projects; personal locations, travel plans, or
  any other private details lifted from the user's life or communications.

When you need sample data — example log lines, fixtures, test inputs, doc snippets — **invent
neutral, obviously-synthetic technical content** (generic service names, `SELECT` queries,
`foo`/`bar`, placeholder users like `web`/`api`). Never reach for something real the user
happened to mention. If you're unsure whether a value is personal, treat it as personal and
use a neutral placeholder instead. When in doubt, ask before committing.

## Documentation

The documentation is one set of Markdown pages in `docs/`, read three ways:

- **The site, https://stackctl.dev.** VitePress over `docs/` (`docs/.vitepress/config.ts` has
  the nav and sidebar). `pnpm dev` runs it under stackctl itself (the root `stackctl.config.ts`),
  at http://docs.localhost:21072, or at `https://docs.<ROOT_DOMAIN>` with that set in
  `.env.development.local`; `pnpm docs:dev` runs VitePress alone on port 21070. `docs.yaml`
  deploys it to GitHub Pages on a push to `main` that touches `docs/`.
- **`llms.txt`.** `vitepress-plugin-llms` writes an index (`llms.txt`), the whole site in one
  file (`llms-full.txt`) and a Markdown copy of every page into the site build. Each page's
  frontmatter `description` is its line in the index, so write it for an agent choosing what
  to read.
- **Inside the npm package.** `pnpm docs:package` (run by `pnpm build`) builds the site and
  copies `llms.txt` and the pages into `packages/stackctl/docs/`
  (`maintenance/scripts/package-docs.ts`), which is generated and gitignored. The installed
  agent guidance points at them in
  `node_modules/stackctl/docs/`, so an agent gets the docs of the installed version. Projects
  that `link:` this package read the same folder: run `pnpm docs:package` after a docs edit.

| Section           | Pages                                                                              |
| ----------------- | ---------------------------------------------------------------------------------- |
| `docs/guide/`     | Getting started, why, services, the terminal UI, environment and profiles, one-off commands, logs, tests and CI. How to do things. |
| `docs/config/`    | One page per part of `stackctl.config.ts`: the file itself, services, lifecycle hooks, environment, logs, infra, reverse proxy, URLs and origins. |
| `docs/recipes/`   | One page per recipe: a whole config for one job, such as running the services from their built images. It shows the flow and links to the config pages. |
| `docs/reference/` | The CLI, the control API (endpoints and payloads), the SDK.                        |
| `docs/ai/`        | `overview.md`: how stackctl serves coding agents. `playbook.md`: recipes written for the agent, the page `llms.txt` sends one to first. |

`docs/index.md` is the site's home page. Contributor internals (how stackctl is built) are not
part of the site: they live in `maintenance/docs/architecture/`.

`README.md` (repo root) is a short landing page: what stackctl is, the demo, install, a quick
start, and links to the site. Its links are absolute, so npm and GitHub render it alike;
`release.yaml` copies it into the package as it is.

Two files in `packages/stackctl/` are what stackctl offers to install for agents
(`src/agent-guidance.ts`), and neither holds documentation. Put content in the docs, not here:

- **`skills/stackctl/SKILL.md`** is the skill: a description of what stackctl covers in a repo,
  and a body that tells the agent to Read `node_modules/stackctl/docs/llms.txt`. It sits where
  `pnpm approve` looks for a dependency's skills, and `src/skill.ts` writes a copy with a banner. The path is
  deliberately **not** an `@` reference: `@` force-loads the whole file on invocation, which
  defeats the progressive disclosure a skill exists to provide.
- **`assets/agent-rules.md`** is the always-on text, written to `.claude/rules/stackctl.md` and
  to a marked block in `AGENTS.md` (`src/agent-rules.ts`). Every agent session in every repo that
  uses stackctl pays for each line of it.
- **Both name the same scope**, and `llms.txt` opens by sending an agent to the playbook
  (`docs/.vitepress/config.ts`), so each of them points at one file.
- **Measure a change to either**, or to the playbook, with `maintenance/scripts/agent-eval/`
  (its README has the commands).
  [`maintenance/docs/agent-guidance-experiment.md`](maintenance/docs/agent-guidance-experiment.md)
  has the research, the experiment and the decision.

- **Frontmatter must start on line 1.** `renderSkill` stamps the managed banner as a YAML
  comment *inside* the frontmatter for exactly this reason. A banner above the `---` means
  the block is never parsed as frontmatter, and the skill's `description` — the only basis
  on which it is ever invoked — is lost, silently. `skill.spec.ts` guards this; don't move
  the banner.

### Keep the docs in lockstep

Whenever a change affects how stackctl is configured, invoked, or driven — `defineConfig`
options, the service schema, tokens, CLI flags, the control API, the SDK — update the docs
in the same change, not later. Grep `docs/guide`, `docs/config`, `docs/recipes`, `docs/reference`, `docs/ai`,
the README, `skills/stackctl/SKILL.md` and `assets/agent-rules.md` for the affected names and
reconcile every hit.

- **One home per fact.** A config option is documented on its `docs/config/` page, a command
  on `reference/cli.md`, an endpoint on `reference/control-api.md`. Guide pages and the
  playbook show the flow and link there; they don't repeat the details.
- **Agents read the same pages.** There is no separate agent guide. Whatever an agent needs to
  get a call right goes in the page that owns the topic. Detail only an agent needs goes in
  that page inside `<llm-only>`, which keeps it off the site and in the Markdown copies: see
  [`.claude/rules/docs-concise.md`](.claude/rules/docs-concise.md).
- **Short and familiar.** Lead with an example, then a table of options, then one-line bullets
  for the rules. Internals (how a feature is built) belong in `maintenance/docs/architecture/`.
- **Links between pages are relative and end in `.md`** (`../config/infra.md#callbacks`), so
  they work on the site, on GitHub and in the packaged copies. Heading anchors are GitHub's
  (the site's `slugify` matches). `pnpm docs:build` fails on a dead link, and
  `maintenance/scripts/package-docs.ts` on a packaged link that leads nowhere.
- **A new page** goes in the sidebar in `docs/.vitepress/config.ts`, with a `description`.
- **A screen of the terminal UI is a recording**, not a hand-drawn block: a `<TerminalPlayer>`
  the site plays, beside the text copy llms.txt reads. Each is a scene in
  `maintenance/scripts/demo/scenes.ts`, with the files that can change it; when the screen it
  shows changes, re-record it with `./maintenance/scripts/demo/record.sh <scene>`, which the
  `/commit` skill does for you. See
  [`maintenance/scripts/demo/CLAUDE.md`](maintenance/scripts/demo/CLAUDE.md).
- **Only the current surface, no history:** see
  [`.claude/rules/docs-no-history.md`](.claude/rules/docs-no-history.md), which loads whenever
  one of these files is read or edited.
- **Only what a developer needs, where they will look for it:** no fact they'd assume, get from
  an error or never run into, and no "the table above". See
  [`.claude/rules/docs-concise.md`](.claude/rules/docs-concise.md).
- **Written for the people who use stackctl**, any developer on any stack and their agent, never
  for its maintainers; the changelog too: see
  [`.claude/rules/public-docs-audience.md`](.claude/rules/public-docs-audience.md).
- **Hand-formatted.** Never run a Markdown formatter on the docs or the README.
- **A `ts` snippet stays within 75 columns**, which is what the site's code block shows without
  scrolling. `maintenance/scripts/format-docs-snippets.ts` keeps it there: `pnpm format` and
  the pre-commit hook rewrite a fence that overflows as oxfmt formats it at that width, and
  `pnpm lint` fails on a line still over. oxfmt doesn't move comments, so a trailing comment that overflows goes on
  its own line above the code, by hand. Shell, JSON and output blocks are left as written.
- **One description everywhere.** The headline and the one-line description read the same in
  the README, the site, `package.json`, `stackctl --help` and the GitHub repo's settings:
  [`.claude/rules/project-wording.md`](.claude/rules/project-wording.md).

## Building

Build with:

```sh
pnpm build
```

The root `build` script runs `pnpm --filter stackctl build`, which is tsdown
(`packages/stackctl/tsdown.config.ts`), then `pnpm docs:package`, which builds the docs site and copies
its `llms.txt` and pages into `packages/stackctl/docs/`. CI (`.github/workflows/ci.yaml`) and `release.yaml` use this same
command.

- **tsdown in unbundle mode**: one `dist/*.js` (with its map and `.d.ts`) per source file, as
  `tsc` would lay it out. It cleans `dist/`, marks `cli.js` executable, and type-checks while it
  writes the declarations (`dts.typecheck`), so a type error fails the build.
- **Relative imports carry no extension** (`from './config'`); the build writes them out as
  `./config.js`, and the tsconfig resolves them as a bundler does. Node can't run the sources
  as they are: a script that imports `src/` under Node's TypeScript support needs a resolve hook,
  as `scripts/focus-preview.ts` has.
- **Tests that run the compiled CLI** build it with `buildForTests` (`src/cli-spec/build.ts`),
  the same config with no maps or declarations, into a folder of their own.

## Changelog and releases

A merged pull request whose `CHANGELOG.md` has a new top `## X.Y.Z` heading **is** a release:
`release.yaml` publishes it on the merge. `main` takes changes only through pull requests
(`.github/rulesets/main.json`). [RELEASING.md](RELEASING.md) has the flow and the one-time setup.

- **Write the entry in the feature branch**, in the same change, for anything a user of
  stackctl would notice: one sentence with a bold summary, grouped as RELEASING.md shows.
- **A released version takes no new entries.** If the top heading is already released (it has
  a `v<version>` tag), add a new heading above it rather than appending; CI's
  `node maintenance/scripts/changelog.ts check` fails the pull request otherwise. Rewording a
  released entry, or fixing its link, is fine.
- **No entry means no release.** A change nobody using stackctl would notice (docs, tests,
  refactors, CI) adds none, and merging it publishes nothing.

## Maintenance

`maintenance/` holds the project's own notes and tooling: what keeps stackctl in shape, shipped
with neither the package nor the site.

| Path                                          | What it is                                       |
| --------------------------------------------- | ------------------------------------------------ |
| `maintenance/docs/agent-guidance-experiment.md` | How stackctl tells coding agents about itself: the research, the eval and the decision. Read it before changing the skill, the rules file or the playbook. |
| `maintenance/docs/architecture/`              | Contributor internals: the terminal UI's rendering, shutdown, the dev reverse proxy. |
| `maintenance/docs/superpowers/`               | Superpowers' specs (`specs/`) and plans (`plans/`): working notes, gitignored. |
| `maintenance/scripts/agent-eval/`             | The agent eval: Claude Code under each guidance setup, graded. Its README has the commands. |
| `maintenance/scripts/demo/`                   | The docs' terminal recordings and the agent conversations they replay. See its `CLAUDE.md`. |
| `maintenance/scripts/package-docs.ts`         | Copies the built site's `llms.txt` and pages into the package (`pnpm docs:package`). |
| `maintenance/scripts/format-docs-snippets.ts` | Keeps the docs' `ts` snippets within 75 columns (`pnpm format`, `pnpm lint`). |
| `maintenance/scripts/changelog.ts`            | Reads the release state out of `CHANGELOG.md`, for CI and `release.yaml`. |
| `maintenance/scripts/check-source-maps.ts`    | Checks that the built source maps point into `src/`, in CI. |
| `maintenance/scripts/icon-themes.ts`          | Writes `logo/icon-themes/` from `logo/logo-small.svg`. |

- **A note goes in `maintenance/docs/`, a script in `maintenance/scripts/`**, and each gets a
  row here. A script runs from the repo root, as `node maintenance/scripts/<name>.ts`.
- **What a run produces stays out of the repo**: transcripts and reports go in
  `.local/agent-runs/`, since they hold the machine's paths.
- **Superpowers writes to `maintenance/docs/superpowers/`**, not its default `docs/superpowers/`:
  brainstorming's specs go in `specs/YYYY-MM-DD-<topic>-design.md` and writing-plans' plans in
  `plans/YYYY-MM-DD-<feature-name>.md`. The folder is gitignored, so they are never committed.

## Type-level tests — assert types, not "some error"

`defineConfig`'s inference (per-service `tokens`, the service-name union, the callback `port`)
is asserted in `packages/stackctl/src/config.test-d.ts` with vitest's `expectTypeOf`
(`expect-type`, already a vitest dependency — nothing to install):

```sh
pnpm test:types      # vitest run --project types
```

**`expectTypeOf` is a no-op without the type checker** — it compiles and "passes" in a runtime
test, which is why the assertions live in `*.test-d.ts`, in a Vitest project of their own (`types`
in `vitest.config.ts`, which `pnpm test` runs too). That project points `typecheck.tsconfig` at
`packages/stackctl/tsconfig.typecheck.json`,
which is the normal tsconfig minus three spec files that already fail typecheck on main — so a
real type error anywhere else still fails the run rather than being blanket-ignored.

Prefer these over `@ts-expect-error`. A `@ts-expect-error` passes when the line errors for *any*
reason, which has already hidden a bug here: an assertion meant to prove a token typo was
rejected was really only passing because the value was `string | undefined`. Assert the type
instead — `expectTypeOf(ctx.port).toEqualTypeOf<number>()`, or
`expectTypeOf(ctx.tokens).not.toHaveProperty('region')`. Keep `@ts-expect-error` only for
things that are genuinely "this must not compile" (an unknown field, a bad `waitFor` name), and
when you write one, confirm it fails for the intended reason.

A config field lives in two places: its valibot schema in `config-schema.ts`, which validates, and its
type in `config.ts` (`ServiceConfigInput` / `DefineConfigOptions`), which carries its JSDoc. The
schema holds no docs. `config.test-d.ts` compares the two, so `pnpm test:types` fails until a new
or changed field agrees in both. Declare each field directly on those object types, not through
`Omit`/`Pick`: TypeScript 7.0's editor shows no hover docs for a field reached through a mapped
type.

## Testing changes in `./example`

After **any** change to `packages/stackctl`, rebuild so the change is picked up
in the example:

```sh
pnpm build
```

Because `example/` links the package directly (`link:../packages/stackctl`), the
freshly built `dist/` is used immediately — no reinstall needed. Then run the
example:

```sh
cd example && pnpm dev   # runs the `stackctl` bin
```

## Testing changes end to end (`pnpm test:e2e`)

```sh
pnpm test:e2e   # about 25 s; needs python3, nothing else
```

`packages/stackctl/e2e/` runs the real CLI on a pseudo-terminal: `pty_driver.py` (Python's stdlib
`pty`, since Node has none) relays the bytes, and `pty.ts` plays them into a small VT screen
(`screen.ts`), types keys and SGR mouse clicks, and waits for what the screen shows. Each file gets
a temp workspace (`fixture.ts`) with three plain Node services, `api`, `web` (which waits for
`api`) and `worker`, on ports 21080–21089, and its own CLI build under
`node_modules/.cache/cli-e2e`, so it never needs `dist/`. `pnpm test` doesn't pick these files up
(`*.e2e.spec.ts`, `vitest.e2e.config.ts`); CI runs both.

It covers the picker (keys, clicks, a locked dependency's toast, the filter) and the step into the
run screen with its startup footer; footer clicks and the commands menu; the log filter; Ctrl+C
once and twice; a SIGTERM at the first frame; a failed startup; a crash; and, without a TTY, a
headless run, `start --detach` + `stop`, and a `--kill-others` takeover; and `exec` handing its
terminal to the command, or piping it without one and for an agent. Each exit is checked for
its code and for the terminal given back (mouse reporting off, the alternate screen left).

Infra, the dev reverse proxy and the `R` reset stay manual: drive them through the PTY with the
`testing-behavior-with-pty` skill against `example/`.

## Terminal UI rendering (internals)

The interactive TUI is a **fullscreen alternate-screen app**: Ink owns the whole
viewport, a **virtualized `LogPane`** renders only the log rows that fit the
screen (from the session's subscribable `LogStore`), and the footer is pinned to
the bottom by flex layout. The runtime lives in `src/session/` (`Session`, the
façade the TUI, headless mode and the control API share, over `Supervisor`,
`ServiceProcess`, `Readiness`, `LogStore` and `log-layout`); the screens in
`src/tui/` (`App` → `Picker` → `RunScreen`), each a pure reducer (`ui-state.ts`,
`picker-state.ts`) and a pure layout (`layout.ts`, `picker-layout.ts`) that
feeds both drawing and click hit-testing, with every hint generated from a key
table (`keymap.ts`). Mouse-wheel + keyboard scrolling replace the terminal's
native scrollback, everything selectable is clickable (`use-mouse.ts`), and text
selection is **app-managed** (SGR mouse reporting + drag-to-copy) since native
selection can't survive Ink's in-place repaints. Before changing anything about
the log viewport, scrolling, the footer, the commands menu, the picker, clicks,
selection, or how output reaches the screen, read
[`maintenance/docs/architecture/rendering.md`](maintenance/docs/architecture/rendering.md) — it has the
module map, the layouts and hit-testing, the virtualization
(`log-window.ts`/`scroll.ts`), the store subscription, and the
mouse/selection/clipboard handling. Shutdown (the one path in
`Session.shutdown`, the screen's part in `tui/shutdown.ts`, the exit line,
releasing the mouse) is in
[`maintenance/docs/architecture/exiting.md`](maintenance/docs/architecture/exiting.md). (Internal
contributor docs — not part of the site.)
