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
    for (const raw of ["", "maybe", "2", "enabled", "null"]) {
      expect(parseControlBool(raw), raw).toBeNull();
    }
  });
});

describe("the writer and the reader cannot drift apart again", () => {
  it("every value validation accepts as true is also read as true", () => {
    for (const raw of ["true", "TRUE", "1", "yes", "on", "y", "t", " true "]) {
      const validated = validateControlValue("referral_enabled", raw);
      expect(validated.ok, `validate rejected ${raw}`).toBe(true);
      if (!validated.ok) continue;
      expect(parseControlBool(validated.value), raw).toBe(true);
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
