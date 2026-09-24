import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROUTES = readFileSync(join(__dirname, "..", "routes", "routes.ts"), "utf8");

const HANDLER = (() => {
  const at = ROUTES.indexOf('app.get("/api/admin/security-events", isAdminMiddleware');
  expect(at, "the security-events route could not be located").toBeGreaterThan(-1);
  const end = ROUTES.indexOf("/api/admin/security-events/summary", at);
  return ROUTES.slice(at, end);
})();

describe("the count cannot scan the whole table", () => {
  it("no longer issues a bare count(*) over security_events", () => {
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
    expect(HANDLER).toMatch(/\$\{where \? sql`WHERE \$\{where\}` : sql``\}/);
  });
});

describe("a capped total is never presented as exact", () => {
  it("tells the client the number is a floor", () => {
    expect(HANDLER).toMatch(/const totalIsCapped = counted > SECURITY_EVENT_TOTAL_CAP/);
    const body = HANDLER.slice(HANDLER.indexOf("res.json({"), HANDLER.indexOf("});", HANDLER.indexOf("res.json({")));
    expect(body, "totalIsCapped is computed but never sent to the client").toMatch(
      /^\s*totalIsCapped,\s*$/m,
    );
  });

  it("clamps the reported total to the cap", () => {
    expect(HANDLER).toMatch(/const total = totalIsCapped \? SECURITY_EVENT_TOTAL_CAP : counted/);
  });

  it("keeps paging available when the cap was hit", () => {
    expect(HANDLER).toMatch(/hasMore: totalIsCapped \|\| offset \+ rows\.length < total/);
  });
});

describe("the part that was already right is still right", () => {
  it("still orders by the indexed column, newest first", () => {
    expect(HANDLER).toMatch(/orderBy\(desc\(securityEvents\.createdAt\)\)/);
  });

  it("still bounds the page size", () => {
    expect(HANDLER).toMatch(/Math\.min\(Math\.max\(parseInt\(String\(req\.query\.limit/);
  });
});
