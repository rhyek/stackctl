/**
 * The web UI: a browser tab's socket, reached through the dev reverse proxy, drives a headless
 * session's run screen, and can't end the session.
 */
import { expect, test, vi } from 'vitest';
import WebSocket from 'ws';
import { isProcessAlive } from '../src/process-info';
import { CLOSE } from '../src/webui/protocol';
import { PORTS, sessionRecord } from './fixture';
import { CliProcess } from './processes';
import { fixtureWorkspace } from './suite';

const ws = fixtureWorkspace();

/** The session's status, from its control API. */
async function status(): Promise<{ services: Record<string, string> | null }> {
  const record = sessionRecord(ws());
  expect(record).not.toBeNull();
  const response = await fetch(`http://127.0.0.1:${String(record!.port)}/query/status`);
  return (await response.json()) as { services: Record<string, string> | null };
}

test('a browser tab drives the session but cannot quit it', async () => {
  const session = await CliProcess.start(['--headless', '-s', 'api'], {
    cwd: ws(),
    env: { E2E_WEBUI: '1', STACKCTL_WEBUI_PORT: String(PORTS.webui) },
  });
  await session.waitForOutput(/\[api\s*\] api listening on \d+/);

  // As a browser on the proxy's host would open it.
  const host = `stackctl.localhost:${String(PORTS.proxy)}`;
  const socket = new WebSocket(`ws://127.0.0.1:${String(PORTS.proxy)}/socket`, {
    headers: { host },
    origin: `http://${host}`,
  });
  let screen = '';
  socket.on('message', (data) => (screen += Buffer.from(data as Buffer).toString('utf8')));
  const closed = new Promise<number>((resolve) => socket.once('close', (code) => resolve(code)));
  await new Promise<void>((resolve, reject) => {
    socket.once('open', () => resolve());
    socket.once('error', reject);
  });
  const send = (message: unknown) => socket.send(JSON.stringify(message));

  send({ type: 'resize', cols: 100, rows: 30 });
  await vi.waitFor(() => expect(screen).toMatch(/api listening on \d+/), { timeout: 10_000 });

  // `s` stops the focused service, api, as it would in the terminal.
  send({ type: 'input', data: 's' });
  await vi.waitFor(async () => expect((await status()).services).toEqual({ api: 'stopped' }), {
    timeout: 10_000,
  });

  // Ctrl+C, twice: a tab has no quit key, so the session runs on.
  send({ type: 'input', data: '\x03' });
  send({ type: 'input', data: '\x03' });
  await new Promise((resolve) => setTimeout(resolve, 500));
  expect((await status()).services).toEqual({ api: 'stopped' });
  expect(isProcessAlive(session.child.pid!)).toBe(true);

  // The session's own end tells the tab, through the proxy.
  session.child.kill('SIGINT');
  expect(await session.waitForExit()).toEqual({ code: 0, signal: null });
  expect(await closed).toBe(CLOSE.sessionEnded);
});
