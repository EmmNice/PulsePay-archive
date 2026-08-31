/**
 * server/__tests__/control-bool-parsing.test.ts
 * ─────────────────────────────────────────────────────────────────────────────
 * One definition of "on", for both the writer and the reader.
 *
 * ## The defect this pins
 *
 * `bank_controls` stores booleans as text, and there were two different opinions about what
 * that text may say:
 *
 *   - `validateControlValue`, on the admin PATCH path, accepted `true/1/yes/on` and their
 *     negatives, then normalised to the literal `"true"`.
 *   - `getControlBool`, reading the row back, accepted only `"true"` and `"1"`.
 *
 * Those agree for as long as every write goes through validation. They disagree for every
 * other way a row gets written — a migration seeding `"TRUE"`, an engineer running an UPDATE
 * during an incident, a restored backup from a system that spelled it `"on"`. In all of
 * those the operator wrote a value they plainly meant as true, and the reader silently
 * returned **false**.
 *
 * "Silently false" is the dangerous direction for this key set. `referral_enabled` reading
 * false pauses a live promotion: the customer is shown "referral rewards are paused right
 * now", nothing accrues, and no log line anywhere says why. `transfers_enabled` reading
 * false is an outage. In both cases the operator has every reason to believe the feature is
 * on, because they turned it on.
 */

import { describe, it, expect } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
const { parseControlBool, validateControlValue } = await import("../controls");

describe("parseControlBool", () => {
  it("reads every spelling of true that the admin path accepts", () => {
    for (const raw of ["true", "TRUE", "True", "1", "yes", "YES", "on", "ON", "y", "t"]) {
      expect(parseControlBool(raw), raw).toBe(true);
    }
  });

  it("reads every spelling of false that the admin path accepts", () => {
    for (const raw of ["false", "FALSE", "0", "no", "off", "OFF", "n", "f"]) {
      expect(parseControlBool(raw), raw).toBe(false);
    }
  });

  it("tolerates surrounding whitespace, which a hand-typed UPDATE leaves behind", () => {
    expect(parseControlBool("  true  ")).toBe(true);
    expect(parseControlBool("\tfalse\n")).toBe(false);
  });

  it("returns null for a value that is not a boolean at all", () => {
    /*
     * Null rather than false, so the caller can tell "explicitly off" from "unreadable".
     * That distinction is the whole reason `getControlBool` can fall back to the declared
     * default instead of assuming a feature is disabled.
     */
    for (const raw of ["", "maybe", "2", "enabled", "null"]) {
      expect(parseControlBool(raw), raw).toBeNull();
    }
  });
});

describe("the writer and the reader cannot drift apart again", () => {
  it("every value validation accepts as true is also read as true", () => {
    /*
     * The actual invariant. Testing the two functions separately would let a future change
     * widen one and not the other — which is exactly how the original bug arose.
     */
    for (const raw of ["true", "TRUE", "1", "yes", "on", "y", "t", " true "]) {
      const validated = validateControlValue("referral_enabled", raw);
      expect(validated.ok, `validate rejected ${raw}`).toBe(true);
      if (!validated.ok) continue;
      expect(parseControlBool(validated.value), raw).toBe(true);
      // And the raw form, as a migration or a manual UPDATE would store it.
      expect(parseControlBool(raw), `raw ${raw}`).toBe(true);
    }
  });

  it("every value validation accepts as false is also read as false", () => {
    for (const raw of ["false", "FALSE", "0", "no", "off", "n", "f"]) {
      const validated = validateControlValue("referral_enabled", raw);
      expect(validated.ok, `validate rejected ${raw}`).toBe(true);
      if (!validated.ok) continue;
      expect(parseControlBool(validated.value), raw).toBe(false);
      expect(parseControlBool(raw), `raw ${raw}`).toBe(false);
    }
  });

  it("still refuses a non-boolean on the admin path", () => {
    /*
     * Tolerance on the READ side must not become tolerance on the WRITE side. An
     * administrator who types "enabled" should be told it is wrong, not have it guessed at.
     */
    const result = validateControlValue("referral_enabled", "enabled");
    expect(result.ok).toBe(false);
  });

  it("normalises to the canonical spelling when it stores", () => {
    const yes = validateControlValue("referral_enabled", "ON");
    expect(yes.ok && yes.value).toBe("true");
    const no = validateControlValue("referral_enabled", "Off");
    expect(no.ok && no.value).toBe("false");
  });
});
