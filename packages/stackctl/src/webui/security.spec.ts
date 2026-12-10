import { describe, expect, test } from 'vitest';
import { frameAncestors, isAllowedHost, isSameOrigin } from './security';

describe('isAllowedHost', () => {
  const domains = ['example.dev'];

  test.each(['127.0.0.1:4100', 'localhost:4100', 'localhost', '[::1]:4100', 'LOCALHOST:4100'])(
    'takes the loopback name %s',
    (host) => {
      expect(isAllowedHost(host, domains)).toBe(true);
    },
  );

  test.each(['example.dev', 'stackctl.example.dev', 'a.b.example.dev:443'])(
    "takes the proxy's domain and its subdomains: %s",
    (host) => {
      expect(isAllowedHost(host, domains)).toBe(true);
    },
  );

  test.each(['evil.test', 'example.dev.evil.test', 'notexample.dev', '10.0.0.5:4100', ''])(
    'refuses %s',
    (host) => {
      expect(isAllowedHost(host, domains)).toBe(false);
    },
  );

  test('refuses a request with no Host', () => {
    expect(isAllowedHost(undefined, domains)).toBe(false);
  });

  test('takes only the loopback names without a proxy', () => {
    expect(isAllowedHost('localhost:4100', [])).toBe(true);
    expect(isAllowedHost('example.dev', [])).toBe(false);
  });
});

describe('isSameOrigin', () => {
  test('an origin is the page it was served on', () => {
    expect(isSameOrigin('http://localhost:4100', 'localhost:4100')).toBe(true);
    expect(isSameOrigin('https://stackctl.example.dev', 'stackctl.example.dev')).toBe(true);
    expect(isSameOrigin('https://stackctl.example.dev', 'stackctl.example.dev:443')).toBe(true);
  });

  test('another origin is not', () => {
    expect(isSameOrigin('https://console.example.dev', 'stackctl.example.dev')).toBe(false);
    expect(isSameOrigin('http://localhost:4101', 'localhost:4100')).toBe(false);
    expect(isSameOrigin('https://evil.test', 'localhost:4100')).toBe(false);
  });

  test('no origin, a bad one, or no host is not', () => {
    expect(isSameOrigin(undefined, 'localhost:4100')).toBe(false);
    expect(isSameOrigin('null', 'localhost:4100')).toBe(false);
    expect(isSameOrigin('http://localhost:4100', undefined)).toBe(false);
  });
});

describe('frameAncestors', () => {
  test('lets the page frame itself, and the allowed origins', () => {
    expect(frameAncestors([])).toBe("frame-ancestors 'self'");
    expect(frameAncestors(['https://console.example.dev', 'http://localhost:3000'])).toBe(
      "frame-ancestors 'self' https://console.example.dev http://localhost:3000",
    );
  });
});
