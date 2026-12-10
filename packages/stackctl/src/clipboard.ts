/**
 * Best-effort clipboard writes for the TUI's copy action. Two mechanisms, chosen
 * by where the session runs:
 *
 * 1. **A native clipboard command** (`pbcopy`/`clip`/`wl-copy`/`xclip`/`xsel`) —
 *    rock-solid **locally**, and — unlike OSC 52 — it never trips a terminal's
 *    clipboard-access prompt (e.g. iTerm2's "Applications in terminal may access
 *    clipboard"). Useless over SSH, where it would set the *remote* box's
 *    clipboard.
 * 2. **OSC 52** — an escape sequence the terminal itself interprets to set the
 *    system clipboard. It travels over SSH to the user's **local** terminal, so
 *    it's used there; locally it's only a fallback for when no native binary
 *    exists (precisely to avoid the permission prompt when we don't need it).
 */
import { Buffer } from 'node:buffer';
import { runCommand } from './spawn';

const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);

/**
 * Some terminals choke on very large OSC 52 payloads (and there are historical
 * escape-length caps), so skip the OSC 52 path past this many base64 chars and
 * rely on the native command instead.
 */
const OSC52_MAX_BASE64 = 100_000;

/** The OSC 52 clipboard-set sequence for `text`, or null when it's too large to send safely. */
export function osc52(text: string, maxBase64 = OSC52_MAX_BASE64): string | null {
  const base64 = Buffer.from(text, 'utf8').toString('base64');
  if (base64.length > maxBase64) {
    return null;
  }
  return `${ESC}]52;c;${base64}${BEL}`;
}

/** Ordered native clipboard commands to try for the current platform. */
function nativeClipboardCommands(): [string, string[]][] {
  switch (process.platform) {
    case 'darwin':
      return [['pbcopy', []]];
    case 'win32':
      return [['clip', []]];
    default:
      // Linux/BSD: Wayland first, then X11 fallbacks. First one present wins.
      return [
        ['wl-copy', []],
        ['xclip', ['-selection', 'clipboard']],
        ['xsel', ['--clipboard', '--input']],
      ];
  }
}

/**
 * Pipes `text` into the first of `commands` that runs and exits 0; `false` when none does. A
 * program not installed is skipped like one that failed.
 */
export async function copyViaNativeCommand(
  text: string,
  commands: [string, string[]][] = nativeClipboardCommands(),
): Promise<boolean> {
  for (const [cmd, args] of commands) {
    const end = await runCommand(cmd, args, { input: text, collect: false }).done;
    if (end.exitCode === 0) {
      return true;
    }
    // Not installed, or failed: the next candidate.
  }
  return false;
}

/** Whether the session looks like it's over SSH (a native clipboard binary would target the remote host). */
function isRemoteSession(): boolean {
  return !!(process.env.SSH_CONNECTION || process.env.SSH_TTY);
}

/**
 * Copy `text` to the system clipboard, best-effort and non-blocking. Never throws.
 *
 * Locally, uses the native clipboard command only (no OSC 52, so no terminal
 * clipboard-access prompt), falling back to OSC 52 (via `write`, default stdout)
 * only if no native binary is available. Over SSH, uses OSC 52 directly, since
 * that's what reaches the user's local terminal. With `native: false` it always uses OSC 52:
 * for a screen whose terminal is elsewhere (a web UI tab), where this machine's clipboard is the
 * wrong one, and `maxBase64` raises the size it sends (`OSC52_MAX_BASE64` unless given).
 *
 * Returns `false` when it knows nothing was copied: an OSC 52 copy too large to send. A native
 * copy is best-effort and answers `true`.
 */
export function copyToClipboard(
  text: string,
  write: (data: string) => void = (data) => void process.stdout.write(data),
  opts: { native?: boolean; maxBase64?: number } = {},
): boolean {
  if (text.length === 0) {
    return true;
  }
  const writeOsc52 = () => {
    const sequence = osc52(text, opts.maxBase64);
    if (sequence) {
      write(sequence);
    }
    return sequence !== null;
  };
  if (opts.native === false || isRemoteSession()) {
    return writeOsc52();
  }
  void copyViaNativeCommand(text).then((ok) => {
    if (!ok) {
      writeOsc52();
    }
  });
  return true;
}
