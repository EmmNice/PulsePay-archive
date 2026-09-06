/**
 * The staff-ID format, and the required staffing fields.
 * ─────────────────────────────────────────────────────────────────────────────
 * A staff ID is the handle an immutable audit line names an officer by. It is issued once, quoted in
 * compliance correspondence, and never reissued — so the rules about what one may look like are worth
 * more than the code that builds them, and they are asserted here without a database.
 */
import { describe, it, expect } from "vitest";

import {
  ADMIN_DEPARTMENTS,
  ADMIN_STATUSES,
  ASSIGNABLE_DEPARTMENTS,
  STAFF_ID_MAX_SEQUENCE,
  STAFF_ID_PREFIX,
  formatStaffId,
  isAdminDepartment,
  isAdminStatus,
  isStaffId,
  nextStaffId,
  normaliseStaffId,
  parseStaffId,
  readDepartment,
  readFullName,
} from "../staffId.js";

describe("the format", () => {
  it("is PP, the year, and a four-digit sequence", () => {
    expect(formatStaffId(2026, 12)).toBe("PP-2026-0012");
    expect(formatStaffId(2026, 1)).toBe("PP-2026-0001");
    expect(formatStaffId(2031, 9999)).toBe("PP-2031-9999");
  });

  it("pads the sequence, because these are sorted as text", () => {
    /*
     * A compliance export lands in a spreadsheet, where `PP-2026-10` sorts before `PP-2026-9`.
     * Padding is what makes the roll read in issue order wherever it ends up.
     */
    const ids = [formatStaffId(2026, 9), formatStaffId(2026, 10), formatStaffId(2026, 100)];
    expect([...ids].sort()).toEqual(ids);
  });

  it("uses the PulsePay prefix", () => {
    expect(STAFF_ID_PREFIX).toBe("PP");
    expect(formatStaffId(2026, 1).startsWith("PP-")).toBe(true);
  });

  it("refuses a sequence outside the width it promises", () => {
    // Widening silently would break the sort order of every id already issued.
    expect(() => formatStaffId(2026, 0)).toThrow();
    expect(() => formatStaffId(2026, -1)).toThrow();
    expect(() => formatStaffId(2026, STAFF_ID_MAX_SEQUENCE + 1)).toThrow();
    expect(() => formatStaffId(2026, 1.5)).toThrow();
  });

  it("refuses an implausible year rather than recording it", () => {
    // A staff ID dated 1970 is a bug in whatever produced it, and it would be unfixable once stored.
    expect(() => formatStaffId(1999, 1)).toThrow();
    expect(() => formatStaffId(2100, 1)).toThrow();
  });
});

describe("recognising one", () => {
  it("accepts what it produces", () => {
    for (const [y, n] of [[2026, 1], [2026, 12], [2099, 9999]] as const) {
      expect(isStaffId(formatStaffId(y, n)), `${y}/${n}`).toBe(true);
    }
  });

  it("rejects near-misses", () => {
    for (const bad of [
      "ADM-2026-0012", // the prefix from the original spec, not ours
      "PP-2026-12", // unpadded
      "PP-2026-00012", // too wide
      "PP-26-0012", // short year
      "PP20260012", // no separators
      "pp-2026-0012", // lower case — normalise, do not accept raw
      " PP-2026-0012",
      "PP-2026-0012 ",
      "PP-1999-0012",
      "PP-2026-0012-A",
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

describe("parsing", () => {
  it("round-trips", () => {
    expect(parseStaffId("PP-2026-0012")).toEqual({ year: 2026, sequence: 12 });
    expect(parseStaffId(formatStaffId(2030, 7))).toEqual({ year: 2030, sequence: 7 });
  });

  it("returns null for anything malformed, rather than throwing", () => {
    // The common caller is a filter over stored rows, where a bad value is a finding, not a crash.
    for (const bad of ["PP-2026-12", "nonsense", null, undefined, 5]) {
      expect(parseStaffId(bad), JSON.stringify(bad)).toBeNull();
    }
  });
});

describe("normalising operator input", () => {
  it("fixes case and surrounding space", () => {
    expect(normaliseStaffId("pp-2026-0012")).toBe("PP-2026-0012");
    expect(normaliseStaffId("  PP-2026-0012  ")).toBe("PP-2026-0012");
  });

  it("does NOT guess at a shorthand", () => {
    /*
     * `PP-2026-12` is not `PP-2026-0012` here, deliberately. Padding somebody's shorthand is how a
     * filter silently lands on a different officer than the one they meant.
     */
    expect(normaliseStaffId("PP-2026-12")).toBeNull();
    expect(normaliseStaffId("2026-0012")).toBeNull();
    expect(normaliseStaffId(null)).toBeNull();
  });
});

describe("allocating the next one", () => {
  it("starts at 0001 for a year with none", () => {
    expect(nextStaffId(2026, [])).toBe("PP-2026-0001");
  });

  it("continues from the highest issued, not from the count", () => {
    /*
     * THE rule. If it counted, then deleting a record would make the next allocation reuse a number
     * that is still sitting in an immutable audit row — and two officers would share an identity in
     * the trail, permanently and unfixably.
     */
    expect(nextStaffId(2026, ["PP-2026-0001", "PP-2026-0007"])).toBe("PP-2026-0008");
    // Same set with the middle removed still advances past the maximum.
    expect(nextStaffId(2026, ["PP-2026-0007"])).toBe("PP-2026-0008");
  });

  it("ignores other years", () => {
    expect(nextStaffId(2027, ["PP-2026-0099"])).toBe("PP-2027-0001");
    expect(nextStaffId(2026, ["PP-2025-0500", "PP-2026-0002"])).toBe("PP-2026-0003");
  });

  it("ignores malformed rows rather than stalling", () => {
    // One hand-edited row must not be able to stop every future admin from being onboarded.
    expect(nextStaffId(2026, ["garbage", null, undefined, "", "PP-2026-0004"])).toBe("PP-2026-0005");
  });

  it("refuses to wrap when a year is exhausted", () => {
    /*
     * Wrapping would hand out an id that already belongs to somebody. Throwing forces a deliberate
     * decision, which is correct: widening the width changes the sort order of every stored id.
     */
    expect(() => nextStaffId(2026, [formatStaffId(2026, STAFF_ID_MAX_SEQUENCE)])).toThrow(/exhausted/i);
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
