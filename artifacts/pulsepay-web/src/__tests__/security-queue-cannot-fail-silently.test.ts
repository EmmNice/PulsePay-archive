/**
 * A security queue that cannot load must say so, not render as an empty queue.
 *
 * ## The failure this closes
 *
 * `SecurityEventLog` destructured `{ data, isLoading, isFetching, refetch }` from its query and
 * never looked at `isError`. On any failed request — an expired admin session, a 500, a dropped
 * connection — `data` is `undefined`, `events` fell back to `[]`, and the component rendered:
 *
 *     "No security events match these filters."
 *
 * So an operator asking "is anything attacking us right now" was answered **no** by a panel that
 * had not managed to ask the question. The panel's own header says "High and critical events are no
 * longer emailed. This is where they are worked" — it is the only place those events surface, and
 * it was capable of reporting silence it had not verified.
 *
 * ## How it was found
 *
 * Hunting a mobile launch crash. A `launch_failed` report was posted to `/api/client-error`,
 * accepted with a 204, and then could not be found in this panel — and there was no way to tell
 * from the screen whether the queue was genuinely empty or the query had failed. The owner tried
 * every filter combination in turn, which is exactly the debugging a silent failure forces.
 *
 * It is the same shape as the two audit checks fixed in the same session: a control that cannot run
 * must fail loudly. Rendering as a pass is the worst available outcome, because it is
 * indistinguishable from good news.
 *
 * ## Why source assertions
 *
 * This app has no `@testing-library/react` — its suite is logic and source assertions. The property
 * is structural (which branch is evaluated first, and that the error branch exists at all), which
 * is checkable without a renderer.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const PANEL = readFileSync(
  join(__dirname, "..", "components", "admin", "SecurityEventLog.tsx"),
  "utf8",
);

describe("the query's failure is observed at all", () => {
  it("destructures isError and error from useQuery", () => {
    /*
     * Asserted against the DESTRUCTURE, not the file. `isError` also appears in the render tree, so
     * a bare `toMatch(/isError/)` stayed green when the binding was removed from `useQuery` — the
     * exact regression this file exists to catch. Found by an injected negative control.
     */
    const destructure = PANEL.slice(
      PANEL.indexOf("const {", PANEL.indexOf("useQuery<SecurityEventPage>") - 400),
      PANEL.indexOf("useQuery<SecurityEventPage>"),
    );
    expect(destructure, "isError is not destructured from the query").toMatch(/\bisError\b/);
    expect(destructure, "error is not destructured from the query").toMatch(/\berror\b/);
  });

  it("reads the error itself, so the operator sees why", () => {
    /*
     * "Something went wrong" sends somebody to the browser console. The message is usually the
     * whole answer — a 401 means the admin session expired, which is a different action entirely
     * from a 500.
     */
    expect(PANEL).toMatch(/error instanceof Error \? error\.message/);
  });
});

describe("a failed load is never presented as an empty queue", () => {
  it("renders a distinct error state", () => {
    expect(PANEL).toMatch(/data-testid="security-events-error"/);
  });

  it("checks isError BEFORE the empty state", () => {
    /*
     * The ordering IS the fix. `!events.length` is true whenever the request failed, so an error
     * branch placed after it is dead code — the component would still claim the queue was empty.
     */
    const errorAt = PANEL.indexOf("isError ?");
    const emptyAt = PANEL.indexOf("!events.length ?");
    expect(errorAt, "no isError branch in the render tree").toBeGreaterThan(-1);
    expect(emptyAt).toBeGreaterThan(-1);
    expect(errorAt, "the isError branch must be evaluated before the empty state").toBeLessThan(
      emptyAt,
    );
  });

  it("says explicitly that this is not the same as there being no events", () => {
    /*
     * The wording matters more than usual here. The reader's prior is "empty means safe", and this
     * is the one screen where that inference must be blocked in words rather than left to a colour.
     */
    expect(PANEL).toMatch(/not<\/strong> the same as there being no events/);
  });

  it("offers a retry, since the common cause is transient", () => {
    const block = PANEL.slice(PANEL.indexOf('data-testid="security-events-error"'));
    expect(block.slice(0, 1400)).toMatch(/refetch\(\)/);
  });

  it("keeps the retry above the 44px touch minimum", () => {
    // design-lint holds tinyTouch at a baseline of zero; an admin console is used on a phone.
    const block = PANEL.slice(PANEL.indexOf('data-testid="security-events-error"'));
    expect(block.slice(0, 1400)).toMatch(/min-h-11/);
  });
});

describe("the empty state still means what it says", () => {
  it("distinguishes 'nothing outstanding' from 'nothing matches'", () => {
    /*
     * Preserved from before the fix, and worth keeping: on the `open` tab an empty result is good
     * news and should read as such, whereas on `all` it means the filters excluded everything.
     * Collapsing the two would make a clean queue look like a filter mistake.
     */
    expect(PANEL).toMatch(/Nothing outstanding\. Every event has been acknowledged\./);
    expect(PANEL).toMatch(/No security events match these filters\./);
  });
});
