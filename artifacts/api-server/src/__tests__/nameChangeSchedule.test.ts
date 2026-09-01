/**
 * A name change waits an hour. What that must and must not mean.
 *
 * The delay is easy to state and easy to get subtly wrong, and every mistake here is
 * silent: a name that never lands, a name that lands twice, a cleared middle name that
 * comes back, or a card embossed with the name the customer just stopped using. Each of
 * those has a test below.
 */

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  NAME_CHANGE_DELAY_MS,
  nameDiffers,
  scheduleNamePatch,
  cancelNamePatch,
  scheduledNameOf,
  nameChangeIsDue,
  promoteNamePatch,
  describeNameChangeTime,
} from "../nameChangeSchedule";

const NOW = new Date("2026-09-01T14:00:00.000Z");
const held = { firstName: "Ada", middleName: "Ngozi", lastName: "Obi" };

describe("the delay is one hour", () => {
  it("is exactly 3,600,000ms", () => {
    expect(NAME_CHANGE_DELAY_MS).toBe(60 * 60 * 1000);
  });

  it("schedules for one hour after the request, not the start of the next hour", () => {
    const patch = scheduleNamePatch({ ...held, firstName: "Adaeze" }, held, NOW)!;
    expect((patch.pendingNameEffectiveAt as Date).toISOString()).toBe("2026-09-01T15:00:00.000Z");
  });

  it("the client's copy of the constant agrees with this one", () => {
    /*
     * Both clients state the delay in their own copy of changeRequestLogic.ts so they can
     * describe the wait before the server has told them. Two numbers that must match, in
     * three files, is exactly the drift that produces a screen promising 30 minutes for a
     * change that takes 60.
     */
    const root = join(__dirname, "../../../..");
    for (const rel of [
      "artifacts/pulsepay-mobile/lib/changeRequestLogic.ts",
      "artifacts/pulsepay-web/src/features/profile/changeRequestLogic.ts",
    ]) {
      const source = readFileSync(join(root, rel), "utf8");
      const match = source.match(/export const NAME_CHANGE_DELAY_MS = ([^;]+);/);
      expect(match, `NAME_CHANGE_DELAY_MS missing from ${rel}`).toBeTruthy();
      // eslint-disable-next-line no-eval
      expect(eval(match![1]!), rel).toBe(NAME_CHANGE_DELAY_MS);
    }
  });
});

describe("nothing is scheduled when nothing is changing", () => {
  it("returns null for an identical name", () => {
    /*
     * Load-bearing, not an optimisation. Without it, opening the form and saving it
     * untouched arms a change, tells the customer their name arrives at 15:00, and — on the
     * direct-edit path — burns their one-time grant for nothing.
     */
    expect(scheduleNamePatch({ ...held }, held, NOW)).toBeNull();
  });

  it("ignores differences that storage would normalise away", () => {
    expect(scheduleNamePatch({ firstName: "  Ada ", middleName: "Ngozi", lastName: "Obi" }, held, NOW)).toBeNull();
    expect(scheduleNamePatch({ firstName: "Ada", middleName: "Ngozi", lastName: "Obi  " }, held, NOW)).toBeNull();
    // Internal whitespace is collapsed the same way validateName collapses it.
    expect(scheduleNamePatch({ firstName: "Ada", middleName: "Ngozi", lastName: "Obi" }, { ...held, lastName: "Obi" }, NOW)).toBeNull();
  });

  it("treats null and empty string as the same absent middle name", () => {
    const noMiddle = { firstName: "Ada", middleName: null, lastName: "Obi" };
    expect(scheduleNamePatch({ ...noMiddle, middleName: "" }, noMiddle, NOW)).toBeNull();
    expect(nameDiffers({ ...noMiddle, middleName: "" }, noMiddle)).toBe(false);
  });

  it("but a genuinely cleared middle name IS a change", () => {
    const patch = scheduleNamePatch({ ...held, middleName: null }, held, NOW);
    expect(patch).not.toBeNull();
    expect(patch!.pendingMiddleName).toBeNull();
  });
});

describe("the complete name is stored, so a cleared middle name is unambiguous", () => {
  it("records all three fields even when only one changed", () => {
    /*
     * The reason a per-field diff was rejected: `pendingMiddleName = null` would mean both
     * "not touching it" and "delete it". Storing the whole intended name removes the
     * question, so the promotion can write all three verbatim.
     */
    const patch = scheduleNamePatch({ ...held, lastName: "Okafor" }, held, NOW)!;
    expect(patch.pendingFirstName).toBe("Ada");
    expect(patch.pendingMiddleName).toBe("Ngozi");
    expect(patch.pendingLastName).toBe("Okafor");
  });

  it("normalises an empty middle name to null rather than an empty string", () => {
    const patch = scheduleNamePatch(
      { firstName: "Ada", middleName: "   ", lastName: "Okafor" },
      held,
      NOW,
    )!;
    expect(patch.pendingMiddleName).toBeNull();
  });

  it("a promotion applies the cleared middle name instead of leaving the old one", () => {
    const patch = scheduleNamePatch({ ...held, middleName: null }, held, NOW)!;
    const promoted = promoteNamePatch({
      pendingFirstName: patch.pendingFirstName as string,
      pendingMiddleName: patch.pendingMiddleName as string | null,
      pendingLastName: patch.pendingLastName as string,
      pendingNameEffectiveAt: patch.pendingNameEffectiveAt as Date,
    })!;
    expect(promoted.middleName).toBeNull();
    expect(promoted.firstName).toBe("Ada");
  });
});

describe("a change becomes due, and only then", () => {
  const armed = {
    pendingFirstName: "Adaeze",
    pendingMiddleName: null,
    pendingLastName: "Obi",
    pendingNameEffectiveAt: new Date("2026-09-01T15:00:00.000Z"),
  };

  it("is not due a second early", () => {
    expect(nameChangeIsDue(armed, new Date("2026-09-01T14:59:59.999Z"))).toBe(false);
  });

  it("is due exactly on the effective time", () => {
    expect(nameChangeIsDue(armed, new Date("2026-09-01T15:00:00.000Z"))).toBe(true);
  });

  it("stays due afterwards, so a missed sweep still lands", () => {
    // The property that makes this restart-proof: lateness never becomes "never".
    expect(nameChangeIsDue(armed, new Date("2026-09-04T09:00:00.000Z"))).toBe(true);
  });

  it("is never due when nothing is armed", () => {
    expect(
      nameChangeIsDue({
        pendingFirstName: null,
        pendingMiddleName: null,
        pendingLastName: null,
        pendingNameEffectiveAt: null,
      }),
    ).toBe(false);
  });

  it("accepts the string timestamp a driver may hand back instead of a Date", () => {
    expect(
      nameChangeIsDue(
        { ...armed, pendingNameEffectiveAt: "2026-09-01T15:00:00.000Z" },
        new Date("2026-09-01T15:30:00.000Z"),
      ),
    ).toBe(true);
  });
});

describe("a corrupt schedule is refused rather than applied", () => {
  it("reports nothing scheduled when the effective time has no name with it", () => {
    /*
     * The dangerous direction. An effective time with a missing name must never be treated
     * as a change, because promoting it would write an empty first name onto a live
     * account — and a customer with no name breaks the card KYC sync, which hard-refuses
     * an empty name, and every statement header.
     */
    expect(
      scheduledNameOf({
        pendingFirstName: null,
        pendingMiddleName: "Ngozi",
        pendingLastName: "Obi",
        pendingNameEffectiveAt: new Date("2026-09-01T15:00:00.000Z"),
      }),
    ).toBeNull();
    expect(
      scheduledNameOf({
        pendingFirstName: "Ada",
        pendingMiddleName: null,
        pendingLastName: null,
        pendingNameEffectiveAt: new Date("2026-09-01T15:00:00.000Z"),
      }),
    ).toBeNull();
  });

  it("reports nothing scheduled for an unparseable effective time", () => {
    expect(
      scheduledNameOf({
        pendingFirstName: "Ada",
        pendingMiddleName: null,
        pendingLastName: "Obi",
        pendingNameEffectiveAt: "not a date",
      }),
    ).toBeNull();
  });

  it("promoteNamePatch returns null for those rows, so the caller must decide", () => {
    // The promoter clears them instead of applying them; returning a patch would be worse.
    expect(
      promoteNamePatch({
        pendingFirstName: null,
        pendingMiddleName: null,
        pendingLastName: null,
        pendingNameEffectiveAt: new Date("2026-09-01T15:00:00.000Z"),
      }),
    ).toBeNull();
  });
});

describe("applying and clearing happen in one patch", () => {
  const armed = {
    pendingFirstName: "Adaeze",
    pendingMiddleName: "Ngozi",
    pendingLastName: "Okafor",
    pendingNameEffectiveAt: new Date("2026-09-01T15:00:00.000Z"),
  };

  it("writes the name and wipes the schedule together", () => {
    /*
     * Two statements would leave a window in which the name is applied and still armed, so
     * the next sweep two minutes later would apply it again — sending a second "your name
     * has been updated" notification and a second card re-sync, every two minutes, for
     * ever. Harmless to the data; not harmless to the customer.
     */
    const patch = promoteNamePatch(armed)!;
    expect(patch.firstName).toBe("Adaeze");
    expect(patch.middleName).toBe("Ngozi");
    expect(patch.lastName).toBe("Okafor");
    expect(patch.pendingFirstName).toBeNull();
    expect(patch.pendingMiddleName).toBeNull();
    expect(patch.pendingLastName).toBeNull();
    expect(patch.pendingNameEffectiveAt).toBeNull();
  });

  it("the promoted row is no longer due, which is what stops the loop", () => {
    const patch = promoteNamePatch(armed)!;
    expect(
      nameChangeIsDue(patch as any, new Date("2026-09-01T16:00:00.000Z")),
    ).toBe(false);
  });

  it("cancelNamePatch clears all four columns", () => {
    const patch = cancelNamePatch();
    expect(Object.values(patch).every((v) => v === null)).toBe(true);
    expect(Object.keys(patch).sort()).toEqual([
      "pendingFirstName",
      "pendingLastName",
      "pendingMiddleName",
      "pendingNameEffectiveAt",
    ]);
  });
});

describe("the copy says when, in a form that is still true later", () => {
  it("gives a clock time for the same day", () => {
    const text = describeNameChangeTime(
      new Date("2026-09-01T15:32:00.000Z"),
      new Date("2026-09-01T14:32:00.000Z"),
    );
    expect(text).toMatch(/^at \d/);
    expect(text).not.toMatch(/tomorrow/);
  });

  it("says tomorrow when it crosses midnight, so 12:30 is not mistaken for today", () => {
    const text = describeNameChangeTime(
      new Date("2026-09-02T00:30:00.000Z"),
      new Date("2026-09-01T23:30:00.000Z"),
    );
    expect(text).toMatch(/tomorrow$/);
  });
});

describe("the migration exists, because a column only in schema.ts is not a column", () => {
  const MIGRATION = readFileSync(join(__dirname, "../migrate_security.ts"), "utf8");

  it("adds all four columns idempotently", () => {
    for (const col of [
      "pending_first_name",
      "pending_middle_name",
      "pending_last_name",
      "pending_name_effective_at",
    ]) {
      expect(MIGRATION).toContain(`ADD COLUMN IF NOT EXISTS ${col}`);
    }
  });

  it("indexes the due lookup partially, so the sweep is not a full scan of users", () => {
    // 720 sweeps a day over every customer row is the version of this that gets reverted.
    expect(MIGRATION).toContain("users_pending_name_due_idx");
    expect(MIGRATION).toMatch(/WHERE pending_name_effective_at IS NOT NULL/);
  });
});

describe("the sweep is registered, because logic nothing calls is not a feature", () => {
  const APP = readFileSync(join(__dirname, "../app.ts"), "utf8");

  it("runs on an interval", () => {
    expect(APP).toContain('scheduleCronJob("name-change-promote"');
  });

  it("runs often enough that the delay is about an hour, not an hour and five minutes", () => {
    const match = APP.match(/scheduleCronJob\("name-change-promote", ([^,]+),/);
    expect(match).toBeTruthy();
    // eslint-disable-next-line no-eval
    expect(eval(match![1]!)).toBeLessThanOrEqual(2 * 60_000);
  });

  it("enqueues the card re-sync from HERE, after the write, not from the approval", () => {
    /*
     * The whole reason the enqueue moved. A worker reads the users row later; if it is
     * queued before the name is written it pushes the old name and never retries.
     */
    expect(APP).toContain("enqueueCardKycSync");
    expect(APP).toContain("profile_name_change_applied");
  });
});


describe("the schedule reaches the client", () => {
  it("survives toSafeUser, or no screen can say when the name arrives", async () => {
    /*
     * Both clients read the schedule off the auth user's `pendingName*` fields. `toSafeUser`
     * spreads the row and deletes a denylist, so this works today by default — which is
     * exactly why it needs pinning: adding these to `SECRET_USER_FIELDS` would silently
     * remove the "Name change in progress" card and leave the customer looking at their old
     * name with no explanation at all.
     */
    const { toSafeUser } = await import("../safeUser");
    const safe = toSafeUser({
      id: "u1",
      firstName: "Ada",
      lastName: "Obi",
      transferPinHash: "secret",
      pendingFirstName: "Adaeze",
      pendingMiddleName: null,
      pendingLastName: "Okafor",
      pendingNameEffectiveAt: new Date("2026-09-01T15:00:00.000Z"),
    } as any);

    expect(safe.pendingFirstName).toBe("Adaeze");
    expect(safe.pendingLastName).toBe("Okafor");
    expect(safe.pendingNameEffectiveAt).toBeInstanceOf(Date);
    // And the sanitiser is still doing its actual job.
    expect(safe.transferPinHash).toBeUndefined();
  });
});
