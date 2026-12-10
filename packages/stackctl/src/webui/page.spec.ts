import { expect, test } from 'vitest';
import { webuiPage } from './page';

// The page runs in a browser; what these check is what it is made of.

test('copies through its own OSC 52 handler, and never reads the clipboard back', () => {
  const page = webuiPage();
  expect(page).toContain('registerOscHandler(52,');
  expect(page).toMatch(/navigator\.clipboard\??\.writeText\(/);
  // A read would type the browser's clipboard into the session as keys.
  expect(page).not.toContain('readText');
  expect(page).not.toContain('addon-clipboard');
});

test('stops retrying, and says why, when the web UI refuses its socket (4403)', () => {
  const page = webuiPage();
  expect(page).toContain('event.code === 4403');
  expect(page).toContain('event.reason');
});

test('says the session ended by its close code (4000), and draws every message it gets', () => {
  const page = webuiPage();
  expect(page).toContain('event.code === 4000');
  expect(page).toContain('onmessage = (event) => term.write(');
});

test('says so in the page when the browser refuses a copy, instead of failing silently', () => {
  const page = webuiPage();
  expect(page).toContain('id="copy-refused"');
  expect(page).not.toContain('.catch(() => {})');
});

test('loads every asset relative to itself', () => {
  const page = webuiPage();
  for (const src of page.matchAll(/(?:href|from) ['"]([^'"]+)['"]/g)) {
    expect(src[1]).toMatch(/^\.\/assets\/|^assets\//);
  }
});
