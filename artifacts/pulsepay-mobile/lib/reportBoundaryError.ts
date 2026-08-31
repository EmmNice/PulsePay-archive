/**
 * lib/reportBoundaryError.ts
 * ─────────────────────────────────────────────────────────────────────────────
 * The glue between the error boundary and the fallback screen.
 *
 * ## Why a module here rather than a call inline in _layout.tsx
 *
 * Because two things need the same reference code and they run at different moments:
 *
 *   - `componentDidCatch` reports the crash, and wants a code to attach to the report.
 *   - `ErrorFallback` renders the screen, and wants that same code on it so the customer can
 *     quote it to support.
 *
 * The boundary's `onError` callback has no way to hand a value to the fallback component —
 * they are siblings in the boundary's own lifecycle, not parent and child. So the code is
 * minted once here and read back by the fallback.
 *
 * ## Why the ordering works
 *
 * React runs `getDerivedStateFromError`, re-renders with the fallback, and calls
 * `componentDidCatch` during the commit's layout phase. A `useEffect` in the fallback runs
 * in the passive phase, which is after that — so by the time the effect fires, the reference
 * has been set.
 *
 * The fallback therefore reads it in an effect and not during render. Reading it during
 * render would be a race: on the fallback's first paint the code has not been minted yet, so
 * the screen would show nothing where a reference should be.
 */

import { newErrorRef, reportClientError } from './clientErrorReport';

let lastRef: string | null = null;

/**
 * Report a crash caught by the boundary, and remember its reference.
 *
 * Wired as `<ErrorBoundary onError={reportBoundaryError}>`. The boundary calls it with
 * exactly this signature.
 */
export function reportBoundaryError(error: Error, componentStack: string): void {
  lastRef = newErrorRef();
  // Kept for development, where the console is the fastest route to the cause.
  console.error('[PulsePay ErrorBoundary]', lastRef, error, componentStack);
  reportClientError({ error, componentStack, ref: lastRef });
}

/**
 * The reference for the most recent crash, or null before any has occurred.
 *
 * A read, not a consume: the fallback may render more than once — a theme change, a rotation
 * — and clearing on read would make the reference vanish from the screen underneath the
 * customer while they were writing it down.
 */
export function lastErrorRef(): string | null {
  return lastRef;
}

/** Test seam — module-global state would otherwise leak between test cases. */
export function __resetLastErrorRefForTests(): void {
  lastRef = null;
}
