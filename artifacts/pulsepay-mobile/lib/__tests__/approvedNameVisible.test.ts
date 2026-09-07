/**
 * "user can't even edit they name if they are granted".
 *
 * The request → approve → apply chain was already complete: the customer submits a
 * correction request, an administrator approves it, and the SERVER writes users.firstName.
 * The customer never applies it themselves, deliberately — nobody should be able to type a
 * name nobody approved.
 *
 * What was broken is that the approval happens out of band and neither client was told.
 * Both invalidated only the change-request list, so the cached auth user kept the old name
 * and the profile screen rendered:
 *
 *     Approved — This change has been applied
 *     Full name: <the old name>
 *
 * The change HAD been applied, in the database. The app was showing a stale copy while
 * asserting success directly above the evidence against it — which reads exactly like the
 * feature not working.
 */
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
    /*
     * The load-bearing case. This is what stops the refresh repeating: after the auth user
     * is re-read, the comparison must go quiet. If it did not, the screen would refetch the
     * profile on every render for as long as an approved request existed in the history.
     */
    const stale = approvedChangeNotYetVisible(
      [approved([{ field: "lastName", label: "Last name", from: "Nwosu", to: "Obi" }])],
      CURRENT,
    );
    expect(stale).toBeNull();
  });

  it("treats a cleared middle name and an empty one as the same absence", () => {
    // `null` in the user object versus `""` in the approved change is not a mismatch. This
    // exact pair would otherwise be a permanent, unresolvable refresh loop.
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
    // Guessing an unknown field is stale would refresh for ever with no way to satisfy it.
    expect(
      approvedChangeNotYetVisible(
        [approved([{ field: "someFutureField", label: "?", from: "a", to: "b" }])],
        CURRENT,
      ),
    ).toBeNull();
  });

  it("ignores requests that are not approved", () => {
    // A PENDING request describes a change that has NOT been applied. Refreshing on it
    // would be pointless, and treating its target values as "what should be shown" would be
    // actively wrong.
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
    /*
     * Reads name-change.tsx, which is where this flow now lives. The assertion is unchanged: the
     * pull-through belongs with the screen that shows the approval, and it moved with it.
     */
    const fs = await import("node:fs");
    const path = await import("node:path");
    const src = fs.readFileSync(
      path.join(__dirname, "..", "..", "app", "name-change.tsx"),
      "utf8",
    );
    expect(src).toContain("approvedChangeNotYetVisible");
    expect(src).toMatch(/refreshUser\(\)/);
    // The id guard is what prevents an unsatisfiable mismatch becoming an endless refetch.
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
    /*
     * The shared key, not a local setState: every consumer of ["/api/auth/user"] re-reads
     * together, so the header, the profile fields and this card cannot end up disagreeing.
     */
    expect(src).toMatch(/invalidateQueries\(\{\s*queryKey:\s*\["\/api\/auth\/user"\]/);
    expect(src).toMatch(/refreshedForRequest/);
  });
});
