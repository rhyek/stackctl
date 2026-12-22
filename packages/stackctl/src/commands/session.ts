import path from 'node:path';
import { getLoadedConfig } from '../config';
import { type DETACHED_FOR_USERS, currentProfile } from '../env-base';
import { errorMessage } from '../errors';
import { type FoundSession, unresponsiveMessage } from '../find-session';
import { findConfigPath } from '../load-config';
import { renderAppInProduction } from '../render-app-production';
import { sessionId } from '../running';
import {
  type ClaimRights,
  type SessionPlace,
  SessionRunningError,
  alreadyRunning,
  claimStart,
  settledSession,
} from '../session-claim';
import { sessionLogPath } from '../session-files';
import { runHeadless } from '../session/headless';
import { buildSessionPlan } from '../session/plan';
import { Session, servicesToWaitOn, tellParent } from '../session/session';
import { preflightTakeover } from '../takeover';
import { type StartOptions, resolveSelectedNamesOrExit } from './default';

// A dev session: `--headless`, streaming to stdout, or the TUI.

/** What a caller of `startStack()` can do about a running session. */
const QUIT_ADVICE = 'quit it, or start with killOthers to have it quit first';

/** Exits a start that may not go on, saying why. */
function refuse(message: string): never {
  console.error(message);
  process.exit(1);
}

/**
 * Tells `startStack()` which session runs already, for it to attach to, with what `names` needs
 * of it and how this config resolves that; exits once told.
 */
async function handOver(
  found: Extract<FoundSession, { kind: 'running' }>,
  names: string[],
  root: string,
): Promise<never> {
  const config = getLoadedConfig()!;
  const { picked, sortedPackages } = buildSessionPlan(names);
  await tellParent(process, {
    type: 'existing',
    pid: found.status.pid,
    port: found.client.port,
    sessionId: found.status.sessionId,
    picked: servicesToWaitOn([...picked]).filter((name) => picked.has(name)),
    services: servicesToWaitOn([...picked]),
    workspaceDir: root,
    expected: {
      services: Object.fromEntries(sortedPackages.map((service) => [service.name, config.services[service.name]])), // oxfmt-ignore
      infra: config.infra,
      reverseProxy: config.reverseProxy,
    },
  });
  process.exit(0);
}

/**
 * Starts the session the options ask for. It ends by exiting the process. `detached`: this is the
 * session `start --detach` (`true`) or `startStack({ detached: true })` (`users`) forked.
 */
export async function runDevSession(
  opts: StartOptions,
  { detached }: { detached: boolean | typeof DETACHED_FOR_USERS },
): Promise<void> {
  const root = process.cwd();
  const profile = currentProfile();
  const logFile = sessionLogPath(root, profile, sessionId());
  const configPath = findConfigPath(root) ?? path.join(root, 'stackctl.config.ts');
  const place: SessionPlace = {
    root,
    profile,
    configPath,
    apiPort: getLoadedConfig()?.apiPort,
  };

  // Resolved before the preflight below, so a `--headless` invocation that can't name its
  // packages fails with that usage error instead of first asking whether to quit a session
  // it was never going to start.
  const plainNames = opts.headless ? resolveSelectedNamesOrExit(opts, '--headless') : null;

  // Settle what happens to a session already running for this project *before* anything
  // starts. Acquisition frees the dev ports by killing whatever in this workspace holds
  // them, so once it begins the other session is gone either way — declining has to mean
  // exiting here. Shared by both the --headless and TUI paths, and deliberately ahead of the
  // TUI's alternate screen, so the prompt is an ordinary terminal prompt.
  const found = await settledSession(place).catch((err: unknown) => refuse(`stackctl: ${errorMessage(err)}`)); // oxfmt-ignore
  // Forked by `startStack()` or `start --detach`: it reports to its parent over the channel, and
  // never quits a session unasked, whoever started it.
  const forked = process.channel !== undefined;
  if (forked && !opts.killOthers) {
    if (found.kind === 'running' && opts.attachExisting) {
      await handOver(found, plainNames ?? [], root);
    }
    if (found.kind === 'running') {
      refuse(`stackctl: ${alreadyRunning(found.status)}; ${QUIT_ADVICE}`); // oxfmt-ignore
    }
    if (found.kind === 'unresponsive') {
      refuse(`stackctl: ${unresponsiveMessage(found, profile)}; stop it, or start with killOthers to have it killed`); // oxfmt-ignore
    }
  }
  // Not for a forked session, which may quit none: one that came up since is found by the claim.
  const takeover =
    forked && !opts.killOthers
      ? { ok: true as const }
      : await preflightTakeover({
          configPath,
          killOthers: opts.killOthers,
          apiPortOverride: place.apiPort,
        });
  if (!takeover.ok) {
    refuse(takeover.message);
  }
  const rights: ClaimRights = { killOthers: opts.killOthers, replaces: takeover.replaces };

  if (opts.headless) {
    // Claimed before the session is made, so a start that loses to another leaves no log of its own.
    const lock = await claimStart(place, rights).catch(async (err: unknown) => {
      if (opts.attachExisting && err instanceof SessionRunningError && err.running) {
        return handOver(err.running, plainNames ?? [], root);
      }
      const advice = forked && err instanceof SessionRunningError ? `; ${QUIT_ADVICE}` : '';
      return refuse(`stackctl: ${errorMessage(err)}${advice}`);
    });
    // Never saved: only the picker saves the selection.
    const session = new Session({
      plan: buildSessionPlan(plainNames ?? []),
      configPath,
      logFile,
      forked,
      detached: detached !== false,
      endsUnused: forked && detached !== true,
      claim: () => Promise.resolve(lock),
    });
    // A forked session's output is in its log; its parent has no screen to stream it to.
    await runHeadless(session, { echo: !forked, webui: getLoadedConfig()?.webui !== undefined });
    return;
  }

  // --ui (default): App (`tui/App.tsx`) shows the picker, unless `-s` or `--last-answers` already
  // name the services, then the run screen, whose session starts the control server and the
  // rest. Only the picker saves the selection. Loaded via renderAppInProduction so React (and
  // thus all of Ink) runs in its production build — its development build leaks User-Timing
  // entries on every render (see render-app-production.ts). Child dev processes still inherit
  // the shell's NODE_ENV.
  await renderAppInProduction({
    packages: opts.service,
    lastAnswers: opts.lastAnswers,
    logFile,
    configPath,
    // Another session may have started while the picker was up: claimed as this one starts.
    claim: (signal) => claimStart(place, rights, signal),
  });
}
