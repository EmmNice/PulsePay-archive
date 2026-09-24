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
    const ids = [formatStaffId(9), formatStaffId(10), formatStaffId(100)];
    expect([...ids].sort()).toEqual(ids);
    for (const id of ids) expect(id.length).toBe(STAFF_ID_PREFIX.length + STAFF_ID_DIGITS);
  });

  it("carries no year field and no separators", () => {
    expect(formatStaffId(234)).not.toContain("-");
    expect(formatStaffId(234)).toBe("PP0234");
    expect(formatStaffId(234).length).toBe(6);
  });

  it("uses the PulsePay prefix", () => {
    expect(STAFF_ID_PREFIX).toBe("PP");
    expect(formatStaffId(1).startsWith("PP")).toBe(true);
  });

  it("refuses a number outside the width it promises", () => {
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
    expect(isStaffId("PP-2026-0001")).toBe(true);
    expect(isStaffId("PP-2026-0002")).toBe(true);
    expect(isLegacyStaffId("PP-2026-0001")).toBe(true);
  });

  it("keeps the two generations distinguishable", () => {
    expect(isCurrentStaffId("PP-2026-0001")).toBe(false);
    expect(isLegacyStaffId("PP0234")).toBe(false);
  });

  it("rejects near-misses", () => {
    for (const bad of [
      "ADM0234",
      "PP234",
      "PP00234",
      "pp0234",
      " PP0234",
      "PP0234 ",
      "PP-0234",
      "PP023A",
      "PP-1999-0012",
      "PP-2026-12",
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
    expect(normaliseStaffId(" pp-2026-0001 ")).toBe("PP-2026-0001");
  });

  it("does NOT guess at a shorthand", () => {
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
    const taken = new Set<string>();
    for (let i = 0; i < 500; i += 1) {
      const id = generateStaffId(taken);
      expect(taken.has(id), id).toBe(false);
      taken.add(id);
    }
    expect(taken.size).toBe(500);
  });

  it("avoids retired LEGACY ids too", () => {
    const id = generateStaffId(["PP-2026-0001", "PP-2026-0002"]);
    expect(isCurrentStaffId(id)).toBe(true);
    expect(id).not.toBe("PP-2026-0001");
  });

  it("does not encode the current year", () => {
    const year = String(new Date().getUTCFullYear());
    const sample = Array.from({ length: 100 }, () => generateStaffId([]));
    expect(sample.every((id) => id.includes(year))).toBe(false);
    expect(sample.filter((id) => id.startsWith(`PP${year.slice(0, 2)}`)).length).toBeLessThan(60);
  });

  it("spreads across the space rather than clustering at the start", () => {
    const drawn = new Set<string>();
    for (let i = 0; i < 200; i += 1) drawn.add(generateStaffId([]));
    expect(drawn.size).toBeGreaterThan(100);
  });

  it("tolerates junk in the taken set", () => {
    const id = generateStaffId(["garbage", null, undefined, "", "PP0001"]);
    expect(isCurrentStaffId(id)).toBe(true);
    expect(id).not.toBe("PP0001");
  });

  it("finds the last free id rather than giving up", () => {
    const all: string[] = [];
    for (let n = 0; n < STAFF_ID_SPACE; n += 1) all.push(formatStaffId(n));
    const free = all[4242]!;
    expect(generateStaffId(all.filter((x) => x !== free))).toBe(free);
  });

  it("throws when the space is genuinely exhausted", () => {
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
    expect(isAdminDepartment("COMPLIANCE")).toBe(true);
    expect(isAdminDepartment("Marketing")).toBe(false);
    expect(ADMIN_DEPARTMENTS.length).toBeGreaterThan(3);
  });

  it("does not offer UNASSIGNED for a new admin", () => {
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
    expect(readFullName("Ada Obi")).toEqual({ fullName: "Ada Obi" });
    expect("error" in readFullName("Ada")).toBe(true);
  });

  it("collapses internal whitespace", () => {
    expect(readFullName("  Ada   Obi  ")).toEqual({ fullName: "Ada Obi" });
  });

  it("refuses empty, punctuation-only and over-long values", () => {
    expect("error" in readFullName("")).toBe(true);
    expect("error" in readFullName("   ")).toBe(true);
    expect("error" in readFullName("--- ---")).toBe(true);
    expect("error" in readFullName(`${"a".repeat(200)} b`)).toBe(true);
  });

  it("keeps names with hyphens and apostrophes intact", () => {
    expect(readFullName("Ngozi Obi-Eze")).toEqual({ fullName: "Ngozi Obi-Eze" });
    expect(readFullName("Sean O'Neill")).toEqual({ fullName: "Sean O'Neill" });
  });
});
