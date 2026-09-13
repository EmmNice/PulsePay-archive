/**
 * The security queue must not become unloadable by growing.
 *
 * ## What happened
 *
 * The owner's security event log showed nothing at all. Not "no launch reports" — nothing, of any
 * type, with every filter cleared. A synthetic report posted to `/api/client-error` was accepted
 * with a `204` and also could not be found.
 *
 * Once the panel was taught to distinguish a failed query from an empty one, it said:
 *
 *     Could not load the security queue.  ·  Failed to fetch
 *
 * `Failed to fetch` is the raw rejection from `fetch()` — the request never received a response.
 * The route itself was healthy: unauthenticated it answers `401` in 56ms. What differs once a
 * session exists is the two queries, and only one of them is unbounded.
 *
 * `ORDER BY created_at DESC LIMIT 100` is served by `security_events_created_idx`. An
 * **unfiltered `count(*)`** cannot use any index — it is a full scan of an append-only table with
 * no retention job, so its cost rises forever. Long enough, and the proxy drops the connection.
 *
 * So the queue failed to load *because* it had grown too large to count, and — until the error
 * state landed — reported that as "No security events match these filters". The one screen an
 * operator needs during an incident failed in the way most likely to be read as all-clear.
 *
 * ## Why a bounded count rather than a faster exact one
 *
 * There is no exact `count(*)` that is cheap on a table of unbounded size; `reltuples` is an
 * estimate that drifts and cannot honour the filters. Counting a subquery with `LIMIT cap + 1`
 * costs the same whether the table holds ten thousand rows or ten million, and the exact figure
 * beyond the cap has no reader: nobody pages to row 40,000 of a security log, they filter.
 *
 * The cap is reported as a floor (`totalIsCapped`) so the client renders "10,000+". A capped count
 * presented as exact is how a paginator claims a last page that does not exist.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROUTES = readFileSync(join(__dirname, "..", "routes", "routes.ts"), "utf8");

/** The security-events list handler. */
const HANDLER = (() => {
  const at = ROUTES.indexOf('app.get("/api/admin/security-events", isAdminMiddleware');
  expect(at, "the security-events route could not be located").toBeGreaterThan(-1);
  const end = ROUTES.indexOf("/api/admin/security-events/summary", at);
  return ROUTES.slice(at, end);
})();

describe("the count cannot scan the whole table", () => {
  it("no longer issues a bare count(*) over security_events", () => {
    /*
     * The regression that matters. `count(*)` with no bound is what made the request time out, and
     * it reads as entirely innocuous — which is why it needs a test rather than a comment.
     */
    const bare = /\.select\(\{\s*n:\s*sql<number>`count\(\*\)::int`\s*\}\)\s*\.from\(securityEvents\)/;
    expect(HANDLER).not.toMatch(bare);
  });

  it("counts a subquery bounded by the cap", () => {
    expect(HANDLER).toMatch(/LIMIT \$\{SECURITY_EVENT_TOTAL_CAP \+ 1\}/);
    expect(HANDLER).toMatch(/count\(\*\)::int AS n FROM \(/);
  });

  it("the cap is a named constant, not a literal buried in SQL", () => {
    expect(ROUTES).toMatch(/const SECURITY_EVENT_TOTAL_CAP = 10_000;/);
  });

  it("applies the SAME filters to the count as to the rows", () => {
    /*
     * Otherwise the total describes a different set from the list — the paginator would report
     * thousands of rows while showing a filtered handful, which is exactly the class of bug the
     * route's own docblock records for the double-`.where()` on the dynamic builder.
     */
    expect(HANDLER).toMatch(/\$\{where \? sql`WHERE \$\{where\}` : sql``\}/);
  });
});

describe("a capped total is never presented as exact", () => {
  it("tells the client the number is a floor", () => {
    expect(HANDLER).toMatch(/const totalIsCapped = counted > SECURITY_EVENT_TOTAL_CAP/);
    /*
     * Asserted against the RESPONSE BODY, not the handler. Computing the flag and forgetting to
     * send it leaves the client rendering a capped figure as exact — and an earlier version of this
     * test matched `/totalIsCapped/` anywhere in the handler, so deleting it from `res.json` stayed
     * green because the declaration and `hasMore` still mentioned it. Found by an injected control.
     */
    const body = HANDLER.slice(HANDLER.indexOf("res.json({"), HANDLER.indexOf("});", HANDLER.indexOf("res.json({")));
    /*
     * Matched as its OWN property on its own line. `hasMore: totalIsCapped || …` also sits inside
     * this object, so a plain substring search stayed green with the property deleted — the second
     * vacuous version of this same assertion, and both were caught by re-running the control rather
     * than by reading it.
     */
    expect(body, "totalIsCapped is computed but never sent to the client").toMatch(
      /^\s*totalIsCapped,\s*$/m,
    );
  });

  it("clamps the reported total to the cap", () => {
    // Reporting `cap + 1` would be a number that is both wrong and oddly specific.
    expect(HANDLER).toMatch(/const total = totalIsCapped \? SECURITY_EVENT_TOTAL_CAP : counted/);
  });

  it("keeps paging available when the cap was hit", () => {
    /*
     * With a clamped total, `offset + rows.length < total` goes false at the cap and the UI would
     * present row 10,000 as the end of the log.
     */
    expect(HANDLER).toMatch(/hasMore: totalIsCapped \|\| offset \+ rows\.length < total/);
  });
});

describe("the part that was already right is still right", () => {
  it("still orders by the indexed column, newest first", () => {
    // `security_events_created_idx` is on `created_at DESC`; changing this ordering would take the
    // list query from an index scan to a sort of the whole table and reintroduce the timeout from
    // the other direction.
    expect(HANDLER).toMatch(/orderBy\(desc\(securityEvents\.createdAt\)\)/);
  });

  it("still bounds the page size", () => {
    expect(HANDLER).toMatch(/Math\.min\(Math\.max\(parseInt\(String\(req\.query\.limit/);
  });
});
