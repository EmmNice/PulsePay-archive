import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const PANEL = readFileSync(
  join(__dirname, "..", "components", "admin", "SecurityEventLog.tsx"),
  "utf8",
);

describe("the query's failure is observed at all", () => {
  it("destructures isError and error from useQuery", () => {
    const destructure = PANEL.slice(
      PANEL.indexOf("const {", PANEL.indexOf("useQuery<SecurityEventPage>") - 400),
      PANEL.indexOf("useQuery<SecurityEventPage>"),
    );
    expect(destructure, "isError is not destructured from the query").toMatch(/\bisError\b/);
    expect(destructure, "error is not destructured from the query").toMatch(/\berror\b/);
  });

  it("reads the error itself, so the operator sees why", () => {
    expect(PANEL).toMatch(/error instanceof Error \? error\.message/);
  });
});

describe("a failed load is never presented as an empty queue", () => {
  it("renders a distinct error state", () => {
    expect(PANEL).toMatch(/data-testid="security-events-error"/);
  });

  it("checks isError BEFORE the empty state", () => {
    const errorAt = PANEL.indexOf("isError ?");
    const emptyAt = PANEL.indexOf("!events.length ?");
    expect(errorAt, "no isError branch in the render tree").toBeGreaterThan(-1);
    expect(emptyAt).toBeGreaterThan(-1);
    expect(errorAt, "the isError branch must be evaluated before the empty state").toBeLessThan(
      emptyAt,
    );
  });

  it("says explicitly that this is not the same as there being no events", () => {
    expect(PANEL).toMatch(/not<\/strong> the same as there being no events/);
  });

  it("offers a retry, since the common cause is transient", () => {
    const block = PANEL.slice(PANEL.indexOf('data-testid="security-events-error"'));
    expect(block.slice(0, 1400)).toMatch(/refetch\(\)/);
  });

  it("keeps the retry above the 44px touch minimum", () => {
    const block = PANEL.slice(PANEL.indexOf('data-testid="security-events-error"'));
    expect(block.slice(0, 1400)).toMatch(/min-h-11/);
  });
});

describe("the empty state still means what it says", () => {
  it("distinguishes 'nothing outstanding' from 'nothing matches'", () => {
    expect(PANEL).toMatch(/Nothing outstanding\. Every event has been acknowledged\./);
    expect(PANEL).toMatch(/No security events match these filters\./);
  });
});
