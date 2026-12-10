import { useCallback, useMemo, useSyncExternalStore } from 'react';
import type { LogView } from '../session/log-view';
import type { Session, SessionSnapshot } from '../session/session';

/**
 * The session's state snapshot, re-rendering when it changes. It subscribes, and never polls: the
 * session notifies at most once per microtask, and its snapshot keeps its identity until something
 * in it changed. The log is subscribed to separately, by `useLogViewport` over the screen's
 * {@link useLogView}, so an appended line re-renders the log pane without a new snapshot.
 */
export function useSessionSnapshot(session: Session): SessionSnapshot {
  const subscribe = useCallback((onChange: () => void) => session.subscribe(onChange), [session]);
  const getSnapshot = useCallback(() => session.getSnapshot(), [session]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/**
 * This screen's own view of the session's log, which its filter and clear act on alone. The
 * store keeps it current while the screen's viewport subscribes, from mount to unmount, so it
 * needs no disposing.
 */
export function useLogView(session: Session, updateEveryMs = 0): LogView {
  return useMemo(() => session.logs.createView({ updateEveryMs }), [session, updateEveryMs]);
}
