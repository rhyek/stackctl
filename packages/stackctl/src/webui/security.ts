// What the web UI accepts a request from. It has no login: whoever reaches it controls the
// session. These checks keep a page the user didn't open from reaching it through their browser.

/** The names the web UI always answers to: its own loopback address. */
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

/** The hostname of a `Host` header: lowercased, any `:port` dropped, or `null` when absent. */
function hostnameOf(hostHeader: string | undefined): string | null {
  const host = hostHeader?.trim().toLowerCase();
  if (!host) {
    return null;
  }
  if (host.startsWith('[')) {
    const end = host.indexOf(']');
    return end === -1 ? null : host.slice(0, end + 1);
  }
  const colon = host.lastIndexOf(':');
  return colon === -1 ? host : host.slice(0, colon);
}

/**
 * Whether a request's `Host` is one the web UI serves: a loopback name, or the reverse proxy's
 * domains and their subdomains. Anything else is a page that pointed its own name at this
 * machine (DNS rebinding), and is turned away.
 */
export function isAllowedHost(hostHeader: string | undefined, domains: readonly string[]): boolean {
  const host = hostnameOf(hostHeader);
  if (host === null) {
    return false;
  }
  return (
    LOOPBACK.has(host) || domains.some((domain) => host === domain || host.endsWith(`.${domain}`))
  );
}

/**
 * Whether a socket's `Origin` is the page it was served on: the same scheme's host and port as
 * the request's `Host`. Only the web UI's own page opens its socket.
 */
export function isSameOrigin(origin: string | undefined, hostHeader: string | undefined): boolean {
  if (!origin || !hostHeader) {
    return false;
  }
  try {
    const from = new URL(origin);
    return new URL(`${from.protocol}//${hostHeader}`).host === from.host;
  } catch {
    return false;
  }
}

/** The page's CSP: it may be framed by itself and by `allowedOrigins`, by nothing else. */
export function frameAncestors(allowedOrigins: readonly string[]): string {
  return ["frame-ancestors 'self'", ...allowedOrigins].join(' ');
}
