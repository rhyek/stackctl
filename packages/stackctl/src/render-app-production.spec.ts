import { afterEach, beforeEach, describe, test, expect, vi } from 'vitest';

const mock = {
  state: { nodeEnvAtLoad: undefined as string | undefined },
  renderApp: vi.fn(),
};

/**
 * The loader, imported afresh over a fresh stub of the heavy Ink/React `App` module. The stub
 * records the ambient NODE_ENV as it is evaluated: the value React reads, as it loads, to pick its
 * development or production build.
 */
async function freshLoader(): Promise<typeof import('./render-app-production')> {
  vi.resetModules();
  vi.doMock('./tui/App', () => {
    mock.state.nodeEnvAtLoad = process.env.NODE_ENV;
    return { renderApp: mock.renderApp };
  });
  return import('./render-app-production');
}

const { importInkInProduction } = await import('./render-app-production');

const OPTIONS = { logFile: 'session.log', configPath: 'stackctl.config.ts' };

/**
 * The Ink TUI must run React in its PRODUCTION build (its dev build leaks User-Timing
 * entries every render — see render-app-production.ts), yet the dev processes stackctl
 * spawns afterwards must inherit whatever NODE_ENV the shell had. These assert both halves:
 * NODE_ENV is `production` exactly while the app (React) loads, and is restored to the
 * original value the instant that's done — so a child spawned later sees the shell's value.
 */
describe('renderAppInProduction', () => {
  const original = process.env.NODE_ENV;
  let renderAppInProduction: (typeof import('./render-app-production'))['renderAppInProduction'];
  beforeEach(async () => {
    ({ renderAppInProduction } = await freshLoader());
  });
  afterEach(() => {
    if (original === undefined) {
      delete process.env.NODE_ENV;
    } else {
      process.env.NODE_ENV = original;
    }
    mock.state.nodeEnvAtLoad = undefined;
    mock.renderApp.mockReset();
  });

  for (const value of ['development', 'test', 'production', undefined] as const) {
    const label = value ?? '(unset)';
    test(`loads the app under NODE_ENV=production, then restores NODE_ENV=${label}`, async () => {
      if (value === undefined) {
        delete process.env.NODE_ENV;
      } else {
        process.env.NODE_ENV = value;
      }

      await renderAppInProduction(OPTIONS);

      // React is evaluated during the App import, so it must see production there...
      expect(mock.renderApp).toHaveBeenCalledExactlyOnceWith(OPTIONS);
      expect(mock.state.nodeEnvAtLoad).toBe('production');
      // ...and the ambient value is put back afterwards, so spawned children inherit the shell's.
      expect(process.env.NODE_ENV).toBe(value);
    });
  }

  test('restores NODE_ENV even when loading/rendering throws', async () => {
    process.env.NODE_ENV = 'test';
    mock.renderApp.mockImplementationOnce(() => {
      throw new Error('boom');
    });

    await expect(renderAppInProduction(OPTIONS)).rejects.toThrow('boom');
    expect(process.env.NODE_ENV).toBe('test');
  });

  test('deletes NODE_ENV (does not leave it as the string "undefined") when it started unset', async () => {
    delete process.env.NODE_ENV;

    await renderAppInProduction(OPTIONS);

    expect('NODE_ENV' in process.env).toBe(false);
  });
});

// The web UI's tabs render the run screen too, from a session that may have no terminal UI to
// have loaded React first: it loads them the same way.
describe('importInkInProduction', () => {
  const original = process.env.NODE_ENV;
  afterEach(() => {
    if (original === undefined) {
      delete process.env.NODE_ENV;
    } else {
      process.env.NODE_ENV = original;
    }
  });

  test('loads under NODE_ENV=production, restores it, and returns what it loaded', async () => {
    process.env.NODE_ENV = 'development';
    let seen: string | undefined;
    const loaded = await importInkInProduction(() => {
      seen = process.env.NODE_ENV;
      return Promise.resolve({ ok: true });
    });
    expect(seen).toBe('production');
    expect(loaded).toEqual({ ok: true });
    expect(process.env.NODE_ENV).toBe('development');
  });

  test('restores NODE_ENV when the load fails', async () => {
    process.env.NODE_ENV = 'development';
    await expect(importInkInProduction(() => Promise.reject(new Error('boom')))).rejects.toThrow(
      'boom',
    );
    expect(process.env.NODE_ENV).toBe('development');
  });
});
