/**
 * The path of a request target (`/a?b`, or an absolute `http://host/a`), without its query. Never
 * throws: a target that is no URL, which any client can send, reads as itself, or as `/`.
 */
export function pathnameOf(url: string | undefined): string {
  if (!url) {
    return '/';
  }
  let target = url;
  if (!target.startsWith('/')) {
    try {
      target = new URL(target).pathname;
    } catch {
      return '/';
    }
  }
  const end = target.search(/[?#]/);
  return end === -1 ? target : target.slice(0, end);
}
