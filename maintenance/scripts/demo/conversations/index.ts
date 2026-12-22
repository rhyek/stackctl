// The coding-agent conversations agent-chat.ts replays: real runs of Claude Code with what
// stackctl offers to install (the rules file and the skill), in a copy of the
// example workspace (see README.md), up to the agent's answer. Left out: what the recording's own
// setup caused. Each tool's output is
// its first lines, as Claude Code shows them, and `more` counts the rest. A Read's `Read N lines` and a background command's
// `Running in the background` are Claude Code's own display of the result, as it draws them.

/** A tool call: what Claude Code shows as `● Tool(input)` and, under it, `⎿ output`. */
export interface ToolStep {
  tool: string;
  input: string;
  output: string[];
  /** How many more lines the output had, folded away. */
  more?: number;
  /** How long the agent works before the call, and how long the call runs, in ms. */
  think?: number;
  run?: number;
}

/** What the agent says: paragraphs, `- ` list items, `**bold**` and `` `code` ``. */
export interface SayStep {
  say: string;
  think?: number;
  pause?: number;
}

export interface Conversation {
  prompt: string;
  steps: (ToolStep | SayStep)[];
}

/**
 * What both runs read first: the docs' index, as the rules file says, then the playbook it names,
 * each at its length when the run was captured.
 */
const readDocs = (playbookLines: number, indexLines: number): ToolStep[] => [
  { tool: 'Read', input: 'node_modules/stackctl/docs/llms.txt', output: [`Read ${String(indexLines)} lines`], think: 1600 }, // oxfmt-ignore
  { tool: 'Read', input: 'node_modules/stackctl/docs/ai/playbook.md', output: [`Read ${String(playbookLines)} lines`] }, // oxfmt-ignore
];

export const conversations: Record<string, Conversation> = {
  // "The app is down": `stackctl infra restart -s db` from another terminal took the backend down,
  // whose pg pool has no error handler; the event log says who restarted the database.
  restart: {
    prompt: "the app isn't loading, can you check what's going on?",
    steps: [
      ...readDocs(245, 47),
      {
        tool: 'Bash',
        input: 'pnpm stackctl --profile development status',
        output: [
          'development session: running since today 11:14:34 (pid 68544, control port 14096), started by a person',
          'services  backend   running, not ready',
          '          frontend  running, not ready',
          '          worker    running, ready',
        ],
        more: 9,
        run: 1200,
        think: 1400,
      },
      {
        tool: 'Bash',
        input:
          "pnpm stackctl --profile development logs | grep -iE 'error|exception|fail|refused' | tail -30; pnpm stackctl --profile development events -n 30",
        output: [
          "2026-11-12 11:14:41 [backend   ]     throw er; // Unhandled 'error' event",
          '2026-11-12 11:14:41 [backend   ] error: terminating connection due to administrator command',
          '2026-11-12 11:14:41 [backend   ]     at parseErrorMessage (node_modules/.pnpm/pg-protocol@1.16.1/node_modules/pg-protocol/dist/parser.js:306:11)',
          "2026-11-12 11:14:41 [backend   ] Emitted 'error' event on BoundPool instance at:",
        ],
        more: 19,
        run: 1400,
        think: 2200,
      },
      {
        tool: 'Bash',
        input:
          'pnpm stackctl --profile development service restart -s backend && pnpm stackctl --profile development status',
        output: [
          'restarting backend',
          'stackctl: waiting for backend to be healthy',
          'stackctl: everything is healthy',
          'development session: running since today 11:14:34 (pid 68544, control port 14096), started by a person',
        ],
        more: 13,
        run: 2600,
        think: 1800,
      },
      {
        say: "The app is loading again: I restarted the backend and all three services now report healthy.\n\n**Cause:** the database was restarted at 11:14:40 (`infra restart -s db`, run from the CLI by a person). That cut the backend's Postgres connection with `terminating connection due to administrator command`. The backend crashed on an unhandled pg error. Its watch-mode dev script stayed alive waiting for a file change, so the service showed `running, not ready`. The frontend went not-ready because it depends on the backend.\n\n**Fix:** `stackctl --profile development service restart -s backend`. Backend, frontend and worker are now `running, ready`, and the db and mail infra are up.\n\n**Underlying bug:** the backend has no error handler on its pg pool, so any future database restart will crash it the same way. Adding a `pool.on('error', …)` handler, or reconnect logic, in the backend would fix that. I haven't changed any code. Want me to look at it?",
        think: 2600,
      },
    ],
  },

  // "Run the tests": one command, which has a test-profile session of the backend up for the suite
  // and stops it after.
  tests: {
    prompt: "run the backend's tests",
    steps: [
      { tool: 'Skill', input: 'stackctl', output: ['Successfully loaded skill'], think: 1600 },
      ...readDocs(292, 53),
      {
        tool: 'Bash',
        input:
          "ls -a && cat stackctl.config.ts && pnpm stackctl --profile test show-config | jq '.services | map_values({tags, port, command})'", // oxfmt-ignore
        output: ['.', '..', '.claude', '.env'],
        more: 178,
        run: 1600,
        think: 1400,
      },
      {
        tool: 'Bash',
        input:
          'cat apps/backend/package.json apps/worker/package.json apps/worker/Makefile .env.test; ls -R apps/backend apps/worker | grep -v node_modules; grep -rnE "startStack|localhost|BACKEND_PORT|DATABASE" apps/backend --include=*.ts --exclude-dir=node_modules', // oxfmt-ignore
        output: ['{', '  "name": "@example/backend",', '  "private": true,', '  "type": "module",'],
        more: 80,
        run: 800,
        think: 1400,
      },
      {
        say: "Running the `backend` service's tests in the `test` profile, so they don't touch your development database.",
        think: 1600,
        pause: 500,
      },
      {
        tool: 'Bash',
        input: 'pnpm stackctl --profile test run --needs backend backend test',
        output: [
          'stackctl: finding or starting a session: backend',
          'stackctl: session up (pid 5373, control port 14059)',
          'stackctl: waiting for backend to be healthy',
          'stackctl: everything is healthy',
          '✔ lists the todos (67.830333ms)',
        ],
        more: 10,
        run: 4000,
      },
      {
        say: 'The backend\'s tests pass: 3 of 3, with no failures or skips.\n\nI ran them with `pnpm stackctl --profile test run --needs backend backend test`. This uses the `test` profile, with its own database and ports, and waited for `backend` to be healthy first.\n\nI took "the backend" to mean the `backend` service. The `worker` service (Go) is also tagged `backend`, but I didn\'t run any tests for it.',
        think: 2000,
      },
    ],
  },
};
