import { describe, expect, it } from "vitest";

import {
  approvedChangeNotYetVisible,
  type ChangeRequestSummary,
  type CurrentDetails,
} from "../changeRequestLogic";

const CURRENT: CurrentDetails = {
  firstName: "Ada",
  middleName: null,
  lastName: "Obi",
  dateOfBirth: "1990-01-01",
};

function approved(
  changes: ChangeRequestSummary["changes"],
  overrides: Partial<ChangeRequestSummary> = {},
): ChangeRequestSummary {
  return {
    id: 1,
    status: "APPROVED",
    reason: "Deed poll",
    reviewNote: null,
    reviewedAt: "2026-09-01T10:00:00.000Z",
    createdAt: "2026-08-30T10:00:00.000Z",
    changes,
    ...overrides,
  };
}

describe("detects the stale screen", () => {
  it("reports the approval when the new name is not what is displayed", () => {
    const stale = approvedChangeNotYetVisible(
      [approved([{ field: "lastName", label: "Last name", from: "Obi", to: "Okafor" }])],
      CURRENT,
    );
    expect(stale?.id).toBe(1);
  });

  it("reports it when only one of several fields is behind", () => {
    const stale = approvedChangeNotYetVisible(
      [
        approved([
          { field: "firstName", label: "First name", from: "Ada", to: "Ada" },
          { field: "lastName", label: "Last name", from: "Obi", to: "Okafor" },
        ]),
      ],
      CURRENT,
    );
    expect(stale).not.toBeNull();
  });

  it("notices an approved date of birth too", () => {
    const stale = approvedChangeNotYetVisible(
      [approved([{ field: "dateOfBirth", label: "Date of birth", from: "1990-01-01", to: "1991-02-02" }])],
      CURRENT,
    );
    expect(stale).not.toBeNull();
  });
});

describe("does not refresh when there is nothing to pull through", () => {
  it("returns null once the displayed name matches the approved one", () => {
    const stale = approvedChangeNotYetVisible(
      [approved([{ field: "lastName", label: "Last name", from: "Nwosu", to: "Obi" }])],
      CURRENT,
    );
    expect(stale).toBeNull();
  });

  it("treats a cleared middle name and an empty one as the same absence", () => {
    expect(
      approvedChangeNotYetVisible(
        [approved([{ field: "middleName", label: "Middle name", from: "Ngozi", to: "" }])],
        CURRENT,
      ),
    ).toBeNull();
    expect(
      approvedChangeNotYetVisible(
        [approved([{ field: "middleName", label: "Middle name", from: "Ngozi", to: null }])],
        CURRENT,
      ),
    ).toBeNull();
  });

  it("ignores surrounding whitespace rather than calling it a difference", () => {
    expect(
      approvedChangeNotYetVisible(
        [approved([{ field: "lastName", label: "Last name", from: "Nwosu", to: "  Obi  " }])],
        CURRENT,
      ),
    ).toBeNull();
  });

  it("ignores a field this build does not know how to display", () => {
    expect(
      approvedChangeNotYetVisible(
        [approved([{ field: "someFutureField", label: "?", from: "a", to: "b" }])],
        CURRENT,
      ),
    ).toBeNull();
  });

  it("ignores requests that are not approved", () => {
    for (const status of ["PENDING", "REJECTED", "WITHDRAWN"]) {
      expect(
        approvedChangeNotYetVisible(
          [approved([{ field: "lastName", label: "Last name", from: "Obi", to: "Okafor" }], { status })],
          CURRENT,
        ),
      ).toBeNull();
    }
  });

  it("handles no requests and no data at all", () => {
    expect(approvedChangeNotYetVisible([], CURRENT)).toBeNull();
    expect(approvedChangeNotYetVisible(undefined, CURRENT)).toBeNull();
    expect(approvedChangeNotYetVisible([approved([])], CURRENT)).toBeNull();
  });
});

describe("both screens actually act on it", () => {
  it("the mobile name-change screen refreshes the user, once per approval", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const src = fs.readFileSync(
      path.join(__dirname, "..", "..", "app", "name-change.tsx"),
      "utf8",
    );
    expect(src).toContain("approvedChangeNotYetVisible");
    expect(src).toMatch(/refreshUser\(\)/);
    expect(src).toMatch(/refreshedForRequest/);
  });

  it("the web card invalidates the shared auth query, once per approval", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const src = fs.readFileSync(
      path.join(
        __dirname,
        "..", "..", "..",
        "pulsepay-web/src/features/profile/ChangeRequestCard.tsx",
      ),
      "utf8",
    );
    expect(src).toContain("approvedChangeNotYetVisible");
    expect(src).toMatch(/invalidateQueries\(\{\s*queryKey:\s*\["\/api\/auth\/user"\]/);
    expect(src).toMatch(/refreshedForRequest/);
  });
});


describe("returning to the app is enough to see an approved name", () => {
  // The screen-level refresh above only fires on the name-change screen. An approval the customer
  // never went looking for — they just tapped the push notification — has to land too, and `user` was
  // fetched exactly once per cold launch.
  const authContext = async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    return fs.readFileSync(
      path.join(__dirname, "..", "..", "context", "AuthContext.tsx"),
      "utf8",
    );
  };

  it("refetches the profile when the app comes back to the foreground", async () => {
    const src = await authContext();
    const onActive = /next === 'active'\)\s*\{([\s\S]*?)\n\s*\}/.exec(src);
    expect(onActive, "the AppState listener should still handle 'active'").not.toBeNull();
    expect(onActive![1]).toMatch(/refreshUser\(\)/);
  });

  it("declares refreshUser before the listener that depends on it", async () => {
    // Naming `refreshUser` in the dependency array above its own `const` is a
    // use-before-initialisation error on EVERY render, which would take the whole app down rather
    // than fail quietly. Pinned so a tidy-up cannot reintroduce it.
    const src = await authContext();
    expect(src.indexOf("const refreshUser")).toBeGreaterThan(-1);
    expect(src.indexOf("const refreshUser")).toBeLessThan(src.indexOf("AppState.addEventListener"));
  });
});
