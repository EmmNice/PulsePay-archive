/**
 * src/lib/globalErrorReporting.ts
 * ─────────────────────────────────────────────────────────────────────────────
 * Catching the failures the error boundary cannot see.
 *
 * ## Why the boundary is not enough
 *
 * A React error boundary only catches throws that happen during render, in a lifecycle
 * method, or in a constructor. It is blind to everything else, and "everything else" is
 * where a great deal of real breakage lives:
 *
 *   - throws inside event handlers — a tap on a button that calls an API that is missing
 *   - rejected promises with no `.catch`
 *   - failures inside `setTimeout` / `requestAnimationFrame` callbacks
 *
 * Those do not show a fallback screen. They show *nothing*: the customer taps, the app
 * does not respond, and the app's own view is that all is well. That is worse than a crash
 * screen for diagnosis, because there is no visible symptom to report at all — the ticket
 * reads "the button doesn't work".
 *
 * ## Why it is quiet
 *
 * This reports and does nothing else. No toast, no screen, no interference: the failure has
 * already happened, and the customer's next action is the best recovery available. Its only
 * job is to stop the class of fault that leaves no trace from continuing to leave no trace.
 *
 * The shared per-page-load cap in `reportClientError` applies here too, which matters more
 * for this listener than for the boundary — a rejected promise inside a polling loop can
 * fire every few seconds indefinitely.
 */

import { reportClientError } from "./clientErrorReport";

let installed = false;

export function installGlobalErrorReporting(): void {
  /*
   * Idempotent. Hot module reloading re-evaluates this module during development, and two
   * copies of the listener would double every report — which would make the per-page cap
   * bite twice as fast and start discarding real reports.
   */
  if (installed || typeof window === "undefined") return;
  installed = true;

  window.addEventListener("unhandledrejection", (event) => {
    reportClientError({ kind: "unhandled", error: event.reason });
  });

  window.addEventListener("error", (event) => {
    /*
     * Resource load failures (a broken <img>, a font that 404s) also arrive on this
     * listener, and they carry no `error` object. They are not application faults and
     * reporting them would bury the ones that are, so they are skipped: `ErrorEvent.error`
     * being present is what distinguishes a script exception from a failed asset.
     */
    if (!event.error) return;
    reportClientError({ kind: "unhandled", error: event.error });
  });
}
