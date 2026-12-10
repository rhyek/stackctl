import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Box, Text, type DOMElement, useInput, useStdin, useStdout, useWindowSize } from 'ink';
import { copyToClipboard } from '../clipboard';
import { WARN_COLOR } from '../colors';
import { BottomChrome } from '../components/BottomChrome';
import { LogPane, useDragSelection, useLogViewport } from '../components/LogPane';
import { useToasts } from '../components/ToastStack';
import { MOUSE_DISABLE } from '../mouse';
import type { Session } from '../session/session';
import { type ActionDeps, type ConfirmToasts, guard, logError, runEffects } from './actions';
import { CommandsMenu } from './CommandsMenu';
import { Footer } from './Footer';
import { FooterBoundary, guardedFooterLayout, guardedMenuLayout } from './FooterBoundary';
import { resolveKey } from './keymap';
import { hasBlinkingDot } from './layout';
import { screenTargets } from './screen-targets';
import { hardExit, useShutdown } from './shutdown';
import { filterTerms } from './text-cells';
import { type UiContext, type UiEvent, initialUiState, keyContext, step } from './ui-state';
import { useExpiry } from './use-expiry';
import { useMouse } from './use-mouse';
import { useLogView, useSessionSnapshot } from './use-session';

const MemoFooter = memo(Footer);
const MemoMenu = memo(CommandsMenu);

/** Rows one wheel notch scrolls. */
const WHEEL_ROWS = 3;

/** How long a blinking dot stays lit, then dimmed. */
const BLINK_MS = 500;

/**
 * How often a web UI tab's screen takes the log's changes at most, in ms: changes in between are
 * shown together, in one render. A tab draws no faster than this either (`tab.ts`), so a busy log
 * costs it no frame it wouldn't draw anyway, and saves the renders in between.
 */
export const WEB_UPDATE_MS = 100;

/**
 * The largest copy a web UI tab sends, in base64 characters: xterm.js drops an OSC payload over
 * 10,000,000 characters, the selection type and separator included.
 */
const WEB_OSC52_MAX_BASE64 = 9_999_000;

/**
 * Where a run screen is shown. The terminal owns the session: it starts it, its Ctrl+C quits it,
 * and the process exits when it ends. A web UI tab is one more view of a session the terminal
 * (or headless mode) runs: it never starts or ends it, and copies to the browser's clipboard
 * rather than the machine's.
 */
export type ScreenHost = 'terminal' | 'web';

/**
 * The run screen: the log pane, the toasts and the jump row, the footer and the floating commands
 * menu, over one session. Composition only: the layout is `layout.ts`'s, the keys `keymap.ts`'s,
 * the state `ui-state.ts`'s, the effects `actions.ts`'s, the mouse `use-mouse.ts`'s and the exit
 * `shutdown.ts`'s. The session starts after the first frame, so the footer is up before anything
 * runs.
 */
export function RunScreen({
  session,
  host,
}: {
  session: Session;
  /** Where the screen is shown: the terminal that owns the session, or a web UI tab. */
  host: ScreenHost;
}): React.ReactElement {
  const { columns, rows } = useWindowSize();
  const { stdin } = useStdin();
  const { stdout } = useStdout();
  const owner = host === 'terminal';
  // First, so its session subscription comes first: the mouse is released before the screen
  // collapses to its shutting-down line (run-screen §9.2.1). A web tab doesn't own the session.
  useShutdown(session, stdout, hardExit, owner);
  // A web tab's copy goes to the browser's clipboard, over its own stream; never this machine's.
  const copy = useCallback(
    (text: string) =>
      copyToClipboard(text, (data) => void stdout.write(data), {
        native: false,
        maxBase64: WEB_OSC52_MAX_BASE64,
      }),
    [stdout],
  );
  const snapshot = useSessionSnapshot(session);
  const { commands } = session;
  const toasts = useToasts();
  const [ui, setUi] = useState(initialUiState);
  const uiRef = useRef(ui);
  const confirmToasts = useRef<ConfirmToasts>({ quit: null, reset: null });
  const jumpRef = useRef<DOMElement>(null);

  // A dot on its way blinks: lit and dimmed every BLINK_MS, the clock running only while one does.
  const blinking = hasBlinkingDot(snapshot);
  const [blinkLit, setBlinkLit] = useState(true);
  useEffect(() => {
    setBlinkLit(true);
    if (!blinking) {
      return;
    }
    const timer = setInterval(() => setBlinkLit((lit) => !lit), BLINK_MS);
    return () => clearInterval(timer);
  }, [blinking]);
  const footer = useMemo(
    () =>
      guardedFooterLayout(session, snapshot, ui, columns, {
        commands,
        blinkLit,
        canQuit: owner,
        canTypeCommand: owner,
      }),
    [session, snapshot, ui, columns, commands, blinkLit, owner],
  );
  const menu = useMemo(
    () =>
      guardedMenuLayout(session, snapshot, ui, columns, {
        commands,
        canQuit: owner,
        canTypeCommand: owner,
        rects: footer.rects,
        maxRows: rows - footer.height,
      }),
    [session, snapshot, ui, columns, commands, owner, footer, rows],
  );

  // The indicator rows above and below the pane, as the last frame had them: the pane's height
  // depends on them and they on the pane, so a change settles in one more render.
  const [chrome, setChrome] = useState({ above: 0, below: 0 });
  const paneHeight = Math.max(0, rows - footer.height - chrome.above - chrome.below);
  const view = useLogView(session, owner ? 0 : WEB_UPDATE_MS);
  const viewport = useLogViewport(view, columns, paneHeight);
  const above = viewport.hiddenAbove > 0 ? 1 : 0;
  const below = viewport.hiddenBelow > 0 ? 1 : 0;
  useEffect(() => {
    if (above !== chrome.above || below !== chrome.below) {
      setChrome({ above, below });
    }
  }, [above, below, chrome]);

  const selection = useDragSelection({
    rows: viewport.rows,
    firstVisibleFlatRow: viewport.firstVisibleFlatRow,
    topHeight: above,
    paneHeight,
    notify: toasts.notify,
    dismiss: toasts.dismiss,
    ...(owner ? {} : { copy }),
  });

  // What handlers read: always this render's, whatever closure they run in.
  const live = useRef({ snapshot, footer, menu, toasts, selection, viewport, rows });
  live.current = { snapshot, footer, menu, toasts, selection, viewport, rows };

  const context = useCallback((): UiContext => {
    const l = live.current;
    return {
      phase: l.snapshot.phase,
      entries: l.footer.entries,
      rects: l.footer.rects,
      commands,
      hasSelection: l.selection.hasSelection(),
      hasStickyToast: l.toasts.toasts.some((t) => t.duration === 'sticky'),
      canQuit: owner,
      canTypeCommand: owner,
    };
  }, [commands, owner]);

  const dispatch = useCallback(
    (event: UiEvent) => {
      guard(session, 'handle input', () => {
        const result = step(uiRef.current, event);
        if (result.state !== uiRef.current) {
          uiRef.current = result.state;
          setUi(result.state);
        }
        const l = live.current;
        const deps: ActionDeps = {
          session,
          view,
          toasts: l.toasts,
          selection: l.selection,
          viewport: l.viewport,
          confirmToasts: confirmToasts.current,
          releaseMouse: () => stdout.write(MOUSE_DISABLE),
          hardExit: owner ? hardExit : () => {},
        };
        runEffects(result.effects, deps);
      });
    },
    [session, view, stdout, owner],
  );

  const expire = useCallback((at: number) => dispatch({ type: 'expire', at }), [dispatch]);
  useExpiry(ui, expire);

  const mouse = useMouse(
    snapshot.phase !== 'stopping',
    { stdin, stdout },
    {
      targets: () => {
        const l = live.current;
        return screenTargets({
          footer: l.footer,
          menu: l.menu,
          rows: l.rows,
          jump: jumpRef.current,
          toasts: l.toasts.targets.current.values(),
          reset: confirmToasts.current.reset,
        });
      },
      onClick: (target) => {
        const at = Date.now();
        if (target?.press) {
          // A toast's own button: the click still disarms, and the button acts in normal mode only.
          dispatch({ type: 'click', action: null, at, ctx: context() });
          if (uiRef.current.mode === 'normal') {
            guard(session, 'press a toast button', target.press);
          }
          return;
        }
        dispatch({ type: 'click', action: target?.action ?? null, at, ctx: context() });
      },
      onWheel: (dir) => live.current.viewport.scrollLines(dir === 'up' ? WHEEL_ROWS : -WHEEL_ROWS),
      onPointer: (report) => live.current.selection.onMouse(report),
      onError: (err) => logError(session, 'handle the mouse', err),
    },
  );

  useInput((input, key) => {
    if (mouse.dropKey()) {
      return;
    }
    guard(session, 'handle a key', () => {
      const ctx = context();
      const action = resolveKey(keyContext(uiRef.current, ctx), input, key);
      if (action) {
        dispatch({ type: 'key', action, at: Date.now(), ctx });
      }
    });
  });

  // A reflow points a selection at other text: a resize, or the timestamp column coming or going.
  const { clear: clearSelection } = selection;
  const reflow = `${String(columns)}x${String(rows)}:${viewport.tsMode}`;
  const lastReflow = useRef(reflow);
  useEffect(() => {
    if (lastReflow.current !== reflow) {
      lastReflow.current = reflow;
      clearSelection();
    }
  }, [reflow, clearSelection]);

  useEffect(() => {
    if (owner) {
      guard(session, 'start the session', () => session.start());
    }
  }, [session, owner]);

  const menuElement = useMemo(() => <MemoMenu menu={menu} />, [menu]);
  const terms = useMemo(() => filterTerms(ui.filter), [ui.filter]);

  if (snapshot.phase === 'stopping') {
    // Not fullscreen: a fullscreen last frame would have Ink clear the screen on unmount.
    return (
      <Text color={WARN_COLOR}>
        {owner ? 'Shutting down… (press Ctrl+C again to force kill)' : 'Session shutting down…'}
      </Text>
    );
  }
  const hidden = viewport.hiddenAbove;
  return (
    <Box flexDirection="column" width="100%" height={rows} overflow="hidden">
      {above > 0 && (
        <Box justifyContent="center" flexShrink={0}>
          <Text dimColor>
            {`↑ ${String(hidden)} older line${hidden === 1 ? '' : 's'} — press Home to jump to oldest`}
          </Text>
        </Box>
      )}
      <LogPane rows={viewport.rows} highlights={selection.highlights} terms={terms} />
      <BottomChrome toasts={toasts} hiddenBelow={viewport.hiddenBelow} jumpToLatestRef={jumpRef}>
        <FooterBoundary session={session} layout={footer}>
          <MemoFooter layout={footer}>{menuElement}</MemoFooter>
        </FooterBoundary>
      </BottomChrome>
    </Box>
  );
}
