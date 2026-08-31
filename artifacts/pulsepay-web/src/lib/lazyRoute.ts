/**
 * src/lib/lazyRoute.ts
 * ─────────────────────────────────────────────────────────────────────────────
 * Route-level code splitting that survives a deploy.
 *
 * ## The failure this exists to stop
 *
 * Every screen in the customer app is a `lazy(() => import("@/pages/Something"))`, and
 * Vite gives every built chunk a content-hashed filename. So a deploy replaces the whole
 * set of chunk URLs.
 *
 * A customer who had a tab open across a deploy is still running the previous
 * `index.html`, holding references to chunk filenames that no longer exist on the server.
 * The moment they navigate to a screen they had not already visited, the dynamic import
 * 404s. React has no special handling for that: the rejected import propagates through
 * `Suspense` as a render error, hits the error boundary, and the customer gets
 * "Something went wrong" — on a perfectly healthy deployment, for a reason that has
 * nothing to do with the screen they clicked.
 *
 * It is worse than it sounds for two reasons. It gets *more* likely the more often we
 * deploy, and it hits the customers who use the app most, because they are the ones with
 * a tab left open. And the message is a lie: nothing went wrong with their money, their
 * account, or the screen — their copy of the app is simply out of date.
 *
 * ## What this does about it
 *
 * One retry, then one reload, then give up and let the boundary explain honestly:
 *
 *   1. **Retry once.** A chunk request can fail for entirely transient reasons — a dropped
 *      connection on a mobile network mid-fetch, a captive portal, a proxy hiccup. That
 *      case is fixed by asking again, and asking again costs one request.
 *
 *   2. **Reload once.** If the retry also fails, the chunk is genuinely not there, which
 *      means the document is stale. A full reload fetches the current `index.html` and
 *      with it the current chunk names. This is the fix for the deploy case, and it is
 *      invisible to the customer: they clicked a link and the screen appeared.
 *
 *   3. **Then stop.** If we have already reloaded for this build and the chunk still will
 *      not load, reloading again would produce an infinite refresh loop — a far worse
 *      experience than an error screen, and one the customer cannot escape. So the error
 *      is rethrown and the boundary shows its stale-version screen, which explains the
 *      situation and offers a manual reload.
 *
 * ## Why the guard key includes the build id
 *
 * The flag is written by the build that failed. After the reload the customer is running a
 * *different* build with a different id, so its own guard starts clear and it is allowed
 * its own single reload if it needs one. A single flag with no build id would mean the
 * first stale-chunk reload in a session permanently disabled the mechanism for the rest of
 * that session, including across later deploys.
 */

import { lazy, type ComponentType, type LazyExoticComponent } from "react";
import { BUILD_ID, isChunkLoadError, reportClientError } from "./clientErrorReport";
import { readSession, writeSession } from "./safeStorage";

const RELOAD_GUARD_KEY = `pulsepay_chunk_reload:${BUILD_ID}`;

/**
 * How long to wait before the single retry.
 *
 * Not zero: an immediate retry re-runs into whatever momentary condition just failed —
 * the same dropped connection, the same mid-flight network switch. Not seconds either,
 * because the customer is looking at a loading state the whole time. 400ms is long enough
 * for a network transition to settle and short enough to read as a slow screen.
 */
const RETRY_DELAY_MS = 400;

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Has this build already spent its one reload? */
export function hasAlreadyReloadedForChunk(): boolean {
  return readSession(RELOAD_GUARD_KEY) === "1";
}

/**
 * Mark the reload as spent, and report whether it can be relied upon.
 *
 * The return value matters: if session storage is unavailable — Safari's private mode and
 * Lockdown Mode both do this — then the guard cannot be persisted, and reloading anyway
 * would give that customer an unbreakable refresh loop. So a failed write means "do not
 * reload", trading an automatic recovery we cannot make safe for an honest error screen.
 */
function claimReload(): boolean {
  return writeSession(RELOAD_GUARD_KEY, "1");
}

/**
 * A `React.lazy` route that retries, then reloads, before it is allowed to fail.
 *
 * @param name  The screen's name, used only in the crash report. Passed explicitly
 *              because the bundler rewrites the import path, so the failing chunk cannot
 *              be identified from the error alone — and "which screen" is the first thing
 *              worth knowing.
 * @param factory The ordinary dynamic import.
 */
export function lazyRoute<T extends ComponentType<any>>(
  name: string,
  factory: () => Promise<{ default: T }>,
): LazyExoticComponent<T> {
  return lazy(async () => {
    try {
      return await factory();
    } catch (firstError) {
      /*
       * A non-chunk failure is a real error in the module's own evaluation — a bad import,
       * a throw at module scope. Retrying and reloading would both be pointless, and
       * reloading would hide a genuine bug behind a refresh. Straight through to the
       * boundary.
       */
      if (!isChunkLoadError(firstError)) throw firstError;

      try {
        await wait(RETRY_DELAY_MS);
        return await factory();
      } catch (secondError) {
        /*
         * Still failing. Reported BEFORE the reload, with `keepalive` set on the request,
         * because the reload discards this JS context — without reporting here, the single
         * most common crash in a frequently-deployed SPA would be the one we never hear
         * about.
         */
        reportClientError({
          kind: "chunk_load",
          error: secondError,
          componentStack: `route: ${name} (build ${BUILD_ID})`,
        });

        if (!hasAlreadyReloadedForChunk() && claimReload()) {
          window.location.reload();
          /*
           * Never resolves, on purpose.
           *
           * `reload()` does not stop execution — it schedules a navigation and returns. If
           * this promise rejected instead, React would render the error boundary in the
           * moment before the browser tears the page down, so the customer would see the
           * failure screen flash up during a recovery that was about to succeed. Hanging
           * keeps the Suspense fallback on screen until the new document takes over.
           */
          return new Promise<{ default: T }>(() => {});
        }

        /*
         * Reload already spent (or unavailable). Surface it: the boundary recognises a
         * chunk error and shows the "new version available" screen with a manual reload,
         * which is honest and, crucially, is not a loop.
         */
        throw secondError;
      }
    }
  });
}
