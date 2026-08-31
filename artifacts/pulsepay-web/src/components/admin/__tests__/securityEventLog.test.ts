/**
 * The console had to become a queue before the emails could stop.
 *
 * The Security tab listed the newest hundred events with no filters, no pagination and no
 * way to mark one as dealt with. That is a log viewer, and it is why high-severity alerts
 * were being pushed to a personal email inbox instead: there was no such thing as an
 * outstanding event, so the panel could not tell anybody that anything needed attention.
 *
 * These pin the parts of that queue that are decisions rather than markup.
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

import {
  securityEventsQuery,
  severityStyle,
  SECURITY_STATES,
} from "../SecurityEventLog";

function read(rel: string): string {
  return fs
    .readFileSync(path.join(__dirname, "..", "..", "..", rel), "utf8")
    .replace(/\r\n/g, "\n");
}

/** Comments stripped, so an assertion cannot pass against the prose explaining the fix. */
function codeOnly(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

describe("the request the panel sends", () => {
  const base = { state: "open" as const, severity: "", type: "", offset: 0 };

  it("omits an empty severity rather than sending severity=", () => {
    /*
     * The select's "All severities" option has an empty value. Sending `severity=` would
     * reach the server as a filter on the empty string, which matches no row — so choosing
     * "all" would show nothing, which reads as "no events" rather than as a broken filter.
     */
    const q = securityEventsQuery(base);
    expect(q).not.toContain("severity=");
  });

  it("omits an empty or whitespace-only type filter", () => {
    expect(securityEventsQuery({ ...base, type: "   " })).not.toContain("type=");
  });

  it("trims the type filter, because it is typed by hand", () => {
    const q = securityEventsQuery({ ...base, type: "  fraud_block  " });
    expect(new URLSearchParams(q).get("type")).toBe("fraud_block");
  });

  it("sends the state filter except for 'all'", () => {
    expect(new URLSearchParams(securityEventsQuery(base)).get("state")).toBe("open");
    expect(
      new URLSearchParams(securityEventsQuery({ ...base, state: "acknowledged" })).get("state"),
    ).toBe("acknowledged");
    // `all` means no state predicate at all — sending state=all would have the server
    // filter on a value no row holds.
    expect(securityEventsQuery({ ...base, state: "all" })).not.toContain("state=");
  });

  it("always sends an explicit limit and offset", () => {
    const params = new URLSearchParams(securityEventsQuery({ ...base, offset: 100 }));
    expect(params.get("offset")).toBe("100");
    expect(Number(params.get("limit"))).toBeGreaterThan(0);
  });

  it("defaults to the outstanding view", () => {
    // The set that used to generate email is what should be on screen when the tab opens.
    expect(SECURITY_STATES[0]).toBe("open");
  });

  it("produces a stable string for the same filters, so it can key the query cache", () => {
    expect(securityEventsQuery(base)).toBe(securityEventsQuery({ ...base }));
    expect(securityEventsQuery(base)).not.toBe(securityEventsQuery({ ...base, offset: 50 }));
  });
});

describe("severity styling", () => {
  it("distinguishes all four severities", () => {
    const styles = ["critical", "high", "medium", "low"].map(severityStyle);
    expect(new Set(styles).size).toBe(4);
  });

  it("falls back to muted for an unrecognised severity rather than rendering nothing", () => {
    expect(severityStyle("nonsense")).toContain("muted");
    expect(severityStyle("")).toContain("muted");
  });
});

describe("the panel is wired into the console", () => {
  const admin = codeOnly(read("pages/Admin.tsx"));
  const panel = codeOnly(read("components/admin/SecurityEventLog.tsx"));

  it("Admin.tsx renders the extracted component instead of its own list", () => {
    expect(admin).toContain("<SecurityEventLog active={tab === \"security\"} />");
    // The old inline list read a bare array from the unfiltered query key.
    expect(admin).not.toContain("securityEventsData");
    expect(admin).not.toContain("securityEventsLoading");
  });

  it("the tab badge counts outstanding events", () => {
    expect(admin).toContain("securitySummary?.needsAttention");
  });

  it("the badge query is NOT gated on the security tab being open", () => {
    /*
     * The whole point of a badge is to say "something needs attention" while the operator is
     * looking at a different tab — the job the emails were doing. Every other query in
     * Admin.tsx is gated with `enabled: tab === "..."`, and copying that pattern here would
     * make the count load only once you are already on the page.
     */
    const query = admin.slice(
      admin.indexOf('queryKey: ["/api/admin/security-events/summary"]'),
      admin.indexOf('queryKey: ["/api/admin/security-events/summary"]') + 400,
    );
    expect(query).not.toContain("enabled:");
    expect(query).toContain("refetchInterval");
  });

  it("acknowledging refreshes the badge as well as the list", () => {
    // Two separate query keys, so invalidating only the list would leave the tab claiming
    // work that is already done.
    expect(panel).toContain('queryKey: ["/api/admin/security-events"]');
    expect(panel).toContain('queryKey: ["/api/admin/security-events/summary"]');
  });

  it("resets pagination when a filter changes", () => {
    /*
     * Staying on page 4 of a narrower result set shows an empty list, which is
     * indistinguishable from "there are no such events".
     */
    const applyFilter = panel.slice(panel.indexOf("const applyFilter"), panel.indexOf("return ("));
    expect(applyFilter).toContain("setOffset(0)");
    expect(applyFilter).toContain("setSelected(new Set())");
  });

  it("only offers acknowledgement on events that are not already acknowledged", () => {
    expect(panel).toContain("events.filter((ev) => !ev.acknowledgedAt)");
  });

  it("does not truncate details, which is where the instruction lives", () => {
    /*
     * `details` on the events that matter is a written instruction — "Chase 9PSB, or clear
     * identityStatus via PATCH /api/admin/users/:userId/kyc". The old list clipped it to one
     * line with `truncate`, so the only actionable part of the record was visible in the
     * email and not in the console that was supposed to replace it.
     */
    const detailsLine = panel.slice(panel.indexOf("{ev.details ?? \"No details\"}") - 300);
    expect(detailsLine).toContain("break-words");
    expect(panel).not.toContain("mt-0.5 truncate");
  });
});
