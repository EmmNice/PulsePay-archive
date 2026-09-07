/**
 * The staff-ID format, and the required staffing fields.
 * ─────────────────────────────────────────────────────────────────────────────
 * A staff ID is the handle an immutable audit line names an officer by. It is issued once, quoted in
 * compliance correspondence, and never reissued — so the rules about what one may look like are worth
 * more than the code that builds them, and they are asserted here without a database.
 *
 * ## The format changed, and the OLD one still has to be readable
 *
 * Ids were `PP-2026-0001` — a per-year sequence. They are now `PP0234`, drawn at random, because a
 * sequence publishes facts nobody asked it to publish: `0001` says "first admin ever hired", the gap
 * between two ids counts the hires between them, and the embedded year dates every officer on sight.
 *
 * Two legacy ids were issued and are recorded in `admin_audit_logs`, which is append-only and
 * UPDATE-blocked by a trigger. So the tests below assert BOTH halves of that: the legacy shape is
 * still recognised for reading, and refused for minting. Narrowing recognition to the new shape would
 * make two real officers' entire history read as unattributed.
 */
import { describe, it, expect } from "vitest";

import {
  ADMIN_DEPARTMENTS,
  ADMIN_STATUSES,
  ASSIGNABLE_DEPARTMENTS,
  STAFF_ID_DIGITS,
  STAFF_ID_PREFIX,
  STAFF_ID_SPACE,
  formatStaffId,
  generateStaffId,
  isAdminDepartment,
  isAdminStatus,
  isCurrentStaffId,
  isLegacyStaffId,
  isStaffId,
  normaliseStaffId,
  readDepartment,
  readFullName,
} from "../staffId.js";

describe("the format", () => {
  it("is PP followed by four digits", () => {
    expect(formatStaffId(234)).toBe("PP0234");
    expect(formatStaffId(1)).toBe("PP0001");
    expect(formatStaffId(9999)).toBe("PP9999");
  });

  it("pads to a fixed width, because these are sorted as text", () => {
    /*
     * A compliance export lands in a spreadsheet, where `PP10` sorts before `PP9`. Fixed width is
     * what keeps a roll readable wherever it ends up.
     */
    const ids = [formatStaffId(9), formatStaffId(10), formatStaffId(100)];
    expect([...ids].sort()).toEqual(ids);
    for (const id of ids) expect(id.length).toBe(STAFF_ID_PREFIX.length + STAFF_ID_DIGITS);
  });

  it("carries no year field and no separators", () => {
    /*
     * THE reason the format changed. An id must not disclose when somebody joined, nor let two ids be
     * compared to count the hires between them.
     *
     * Asserted as the absence of a year FIELD, not as "the digits do not look like a year" — `PP2060`
     * is a perfectly ordinary draw that happens to read like one, and a test forbidding that would be
     * asserting something untrue about the format.
     */
    expect(formatStaffId(234)).not.toContain("-");
    expect(formatStaffId(234)).toBe("PP0234");
    expect(formatStaffId(234).length).toBe(6);
  });

  it("uses the PulsePay prefix", () => {
    expect(STAFF_ID_PREFIX).toBe("PP");
    expect(formatStaffId(1).startsWith("PP")).toBe(true);
  });

  it("refuses a number outside the width it promises", () => {
    // Widening silently would break the text sort order of every id already issued.
    expect(() => formatStaffId(-1)).toThrow();
    expect(() => formatStaffId(STAFF_ID_SPACE)).toThrow();
    expect(() => formatStaffId(1.5)).toThrow();
  });
});

describe("recognising one", () => {
  it("accepts what it produces", () => {
    for (const n of [0, 1, 234, 9999]) {
      expect(isStaffId(formatStaffId(n)), String(n)).toBe(true);
      expect(isCurrentStaffId(formatStaffId(n)), String(n)).toBe(true);
    }
  });

  it("still recognises a legacy id, because the audit trail contains two of them", () => {
    /*
     * `admin_audit_logs` is UPDATE-blocked, so rows written under `PP-2026-0001` still carry it.
     * Those rows name a real officer, and `isStaffId` is what decides whether a row is attributed.
     */
    expect(isStaffId("PP-2026-0001")).toBe(true);
    expect(isStaffId("PP-2026-0002")).toBe(true);
    expect(isLegacyStaffId("PP-2026-0001")).toBe(true);
  });

  it("keeps the two generations distinguishable", () => {
    // Minting reads `isCurrentStaffId`; attribution reads `isStaffId`. Conflating them loses one job.
    expect(isCurrentStaffId("PP-2026-0001")).toBe(false);
    expect(isLegacyStaffId("PP0234")).toBe(false);
  });

  it("rejects near-misses", () => {
    for (const bad of [
      "ADM0234", // the prefix from the original spec, not ours
      "PP234", // unpadded
      "PP00234", // too wide
      "pp0234", // lower case — normalise, do not accept raw
      " PP0234",
      "PP0234 ",
      "PP-0234",
      "PP023A",
      "PP-1999-0012", // legacy shape, implausible year
      "PP-2026-12", // legacy shape, unpadded
      "",
    ]) {
      expect(isStaffId(bad), JSON.stringify(bad)).toBe(false);
    }
  });

  it("rejects non-strings without throwing", () => {
    for (const bad of [null, undefined, 12, {}, []]) {
      expect(isStaffId(bad), JSON.stringify(bad)).toBe(false);
    }
  });
});

describe("normalising operator input", () => {
  it("fixes case and surrounding space", () => {
    expect(normaliseStaffId("pp0234")).toBe("PP0234");
    expect(normaliseStaffId("  PP0234  ")).toBe("PP0234");
    // A legacy id typed into a filter box has to match too.
    expect(normaliseStaffId(" pp-2026-0001 ")).toBe("PP-2026-0001");
  });

  it("does NOT guess at a shorthand", () => {
    /*
     * `PP234` is not `PP0234` here, deliberately. Padding somebody's shorthand is how a filter
     * silently lands on a different officer than the one they meant — and that risk is HIGHER with
     * random ids than it was with a sequence, because every four-digit number is plausible.
     */
    expect(normaliseStaffId("PP234")).toBeNull();
    expect(normaliseStaffId("0234")).toBeNull();
    expect(normaliseStaffId(null)).toBeNull();
  });
});

describe("drawing a new one", () => {
  it("produces a well-formed id", () => {
    const id = generateStaffId([]);
    expect(isCurrentStaffId(id)).toBe(true);
  });

  it("never returns an id that is already taken", () => {
    /*
     * THE rule. Reissuing an id puts two officers behind one identity in a table that cannot be
     * corrected — which is the single outcome a staff ID exists to prevent.
     *
     * Run over many draws rather than one, because a random generator that is wrong is wrong
     * occasionally, and a single-draw test would pass almost every time.
     */
    const taken = new Set<string>();
    for (let i = 0; i < 500; i += 1) {
      const id = generateStaffId(taken);
      expect(taken.has(id), id).toBe(false);
      taken.add(id);
    }
    expect(taken.size).toBe(500);
  });

  it("avoids retired LEGACY ids too", () => {
    /*
     * Not hypothetical: the two ids retired by this format change are in the audit trail. Handing
     * `PP-2026-0001` to a new colleague would make the original officer's history ambiguous.
     *
     * Asserted by shape — a legacy id can never be drawn, because draws are always current-format —
     * and by the generator accepting them in `taken` without choking.
     */
    const id = generateStaffId(["PP-2026-0001", "PP-2026-0002"]);
    expect(isCurrentStaffId(id)).toBe(true);
    expect(id).not.toBe("PP-2026-0001");
  });

  it("does not encode the current year", () => {
    /*
     * An id that carried the date is exactly what was removed. This cannot be asserted per-id — a
     * single draw of `PP2026` is legitimate — so it is asserted over a sample: if the year were
     * embedded, EVERY id would start with it.
     */
    const year = String(new Date().getUTCFullYear());
    const sample = Array.from({ length: 100 }, () => generateStaffId([]));
    expect(sample.every((id) => id.includes(year))).toBe(false);
    expect(sample.filter((id) => id.startsWith(`PP${year.slice(0, 2)}`)).length).toBeLessThan(60);
  });

  it("spreads across the space rather than clustering at the start", () => {
    /*
     * A generator that always returned `PP0000` would satisfy every test above except the
     * already-taken one. This is what distinguishes "random" from "the first free number".
     */
    const drawn = new Set<string>();
    for (let i = 0; i < 200; i += 1) drawn.add(generateStaffId([]));
    expect(drawn.size).toBeGreaterThan(100);
  });

  it("tolerates junk in the taken set", () => {
    // One hand-edited row must not stop every future admin from being onboarded.
    const id = generateStaffId(["garbage", null, undefined, "", "PP0001"]);
    expect(isCurrentStaffId(id)).toBe(true);
    expect(id).not.toBe("PP0001");
  });

  it("finds the last free id rather than giving up", () => {
    /*
     * With the space one short of full, random draws will keep missing. The generator sweeps
     * exhaustively before throwing — refusing to onboard somebody while an id is genuinely available
     * would be a bug in the generator, not a real limit.
     */
    const all: string[] = [];
    for (let n = 0; n < STAFF_ID_SPACE; n += 1) all.push(formatStaffId(n));
    const free = all[4242]!;
    expect(generateStaffId(all.filter((x) => x !== free))).toBe(free);
  });

  it("throws when the space is genuinely exhausted", () => {
    /*
     * Rather than wrapping — which would hand out an id that already belongs to somebody — or looping
     * for ever, which would hang onboarding. Unreachable in practice with 10,000 ids and a roll in
     * the tens; the point is that the failure is a clear one.
     */
    const all: string[] = [];
    for (let n = 0; n < STAFF_ID_SPACE; n += 1) all.push(formatStaffId(n));
    expect(() => generateStaffId(all)).toThrow(/exhausted/i);
  });
});

describe("status", () => {
  it("is exactly ACTIVE or SUSPENDED", () => {
    expect([...ADMIN_STATUSES]).toEqual(["ACTIVE", "SUSPENDED"]);
    expect(isAdminStatus("ACTIVE")).toBe(true);
    expect(isAdminStatus("SUSPENDED")).toBe(true);
    expect(isAdminStatus("active")).toBe(false);
    expect(isAdminStatus("DELETED")).toBe(false);
    expect(isAdminStatus(null)).toBe(false);
  });
});

describe("department", () => {
  it("is a closed list", () => {
    /*
     * Free text produces "Compliance", "compliance", "Compliance Dept" and "Comp." in the same column
     * inside a month, and a compliance export grouped by department then under-reports every one.
     */
    expect(isAdminDepartment("COMPLIANCE")).toBe(true);
    expect(isAdminDepartment("Marketing")).toBe(false);
    expect(ADMIN_DEPARTMENTS.length).toBeGreaterThan(3);
  });

  it("does not offer UNASSIGNED for a new admin", () => {
    /*
     * `UNASSIGNED` exists so the column can be NOT NULL while backfilling admins who predate it.
     * Offering it as a choice would make the requirement optional in practice.
     */
    expect(ADMIN_DEPARTMENTS).toContain("UNASSIGNED");
    expect(ASSIGNABLE_DEPARTMENTS).not.toContain("UNASSIGNED");
  });

  it("reads a form value tolerantly but refuses an unknown one", () => {
    expect(readDepartment("compliance")).toEqual({ department: "COMPLIANCE" });
    expect(readDepartment("customer support")).toEqual({ department: "CUSTOMER_SUPPORT" });
    expect(readDepartment("  Risk ")).toEqual({ department: "RISK" });
    expect("error" in readDepartment("Marketing")).toBe(true);
    expect("error" in readDepartment("")).toBe(true);
    expect("error" in readDepartment(null)).toBe(true);
  });

  it("refuses UNASSIGNED explicitly, with a message that says why", () => {
    const result = readDepartment("UNASSIGNED");
    expect("error" in result).toBe(true);
    expect((result as { error: string }).error).toMatch(/pre-existing/i);
  });
});

describe("full name", () => {
  it("requires two parts, so the trail identifies one person", () => {
    /*
     * A single word is almost always a half-filled form, and an audit record naming "Ada" names
     * nobody — there will be another Ada.
     */
    expect(readFullName("Ada Obi")).toEqual({ fullName: "Ada Obi" });
    expect("error" in readFullName("Ada")).toBe(true);
  });

  it("collapses internal whitespace", () => {
    // Otherwise "Ada   Obi" and "Ada Obi" are two records that look identical in a list.
    expect(readFullName("  Ada   Obi  ")).toEqual({ fullName: "Ada Obi" });
  });

  it("refuses empty, punctuation-only and over-long values", () => {
    expect("error" in readFullName("")).toBe(true);
    expect("error" in readFullName("   ")).toBe(true);
    expect("error" in readFullName("--- ---")).toBe(true);
    expect("error" in readFullName(`${"a".repeat(200)} b`)).toBe(true);
  });

  it("keeps names with hyphens and apostrophes intact", () => {
    // Real names. Rejecting them would be a bug that only shows up for specific people.
    expect(readFullName("Ngozi Obi-Eze")).toEqual({ fullName: "Ngozi Obi-Eze" });
    expect(readFullName("Sean O'Neill")).toEqual({ fullName: "Sean O'Neill" });
  });
});
