import fs from "fs";
import path from "path";

import { describe, expect, it } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const { validateName } = await import("../profileChangeRequests");

const SRC = path.resolve(__dirname, "..");
const routes = fs.readFileSync(path.join(SRC, "routes/routes.ts"), "utf8");

const handler = (() => {
  const start = routes.indexOf('app.patch("/api/auth/profile"');
  expect(start, "the profile PATCH route moved").toBeGreaterThan(-1);
  const end = routes.indexOf('app.patch("/api/auth/profile/avatar', start);
  return routes.slice(start, end > start ? end : start + 9000);
})();

describe("refusing a name edit says why, and says what to do instead", () => {
  it("returns a specific code rather than falling through to 'no valid fields'", () => {
    expect(handler).toContain("NAME_EDIT_NOT_ALLOWED");
    expect(handler).toContain("STAFF_NAME_LOCKED");
    expect(handler).toMatch(/res\.status\(403\)\.json\(/);
    expect(handler).toMatch(/code: "NAME_EDIT_NOT_ALLOWED"/);
    expect(handler).toMatch(/code: "STAFF_NAME_LOCKED"/);
  });

  it("checks whether names were submitted at all, separately from whether they are allowed", () => {
    expect(handler).toMatch(/nameFieldsSubmitted/);
    const guard = handler.indexOf("if (nameFieldsSubmitted && !nameEditAllowed)");
    expect(guard).toBeGreaterThan(-1);
    const emptyCheck = handler.indexOf(
      'res.status(400).json({ message: "No valid fields to update" })',
    );
    expect(emptyCheck, "the empty-fields check moved").toBeGreaterThan(-1);
    expect(guard).toBeLessThan(emptyCheck);
  });

  it("points the customer at the reviewed route, which is open to everybody", () => {
    const refusal = handler.slice(handler.indexOf("NAME_EDIT_NOT_ALLOWED"), handler.indexOf("NAME_EDIT_NOT_ALLOWED") + 900);
    expect(refusal).toMatch(/correction request|review/i);
    expect(refusal).toMatch(/already/i);
  });

  it("still lets a phone-only update through", () => {
    expect(handler).toMatch(/nameFieldsSubmitted\s*&&\s*!nameEditAllowed/);
  });
});

describe("the unlocked path enforces the same name rules as the reviewed path", () => {
  it("calls the shared validator rather than trimming", () => {
    expect(handler).toMatch(/validateName\(/);
    expect(handler).not.toMatch(/updateData\.firstName = firstName\.trim\(\)/);
    expect(handler).not.toMatch(/updateData\.lastName = lastName\.trim\(\)/);
  });

  it("requires first and last names but lets a middle name be cleared", () => {
    expect(handler).toMatch(/required:\s*field !== "middleName"/);
  });

  it("reports an invalid name with its own code", () => {
    expect(handler).toContain("NAME_INVALID");
  });
});

describe("the shared validator is the one authority", () => {
  it("is exported, so both paths can use it", () => {
    expect(typeof validateName).toBe("function");
  });

  it("enforces the 60 character cap", () => {
    const long = "a".repeat(61);
    const result = validateName("firstName", long, { required: true });
    expect(result.ok).toBe(false);
  });

  it("rejects characters that do not belong in a name", () => {
    for (const bad of ["Ada<script>", "Ada\u0000Obi", "12345", "Ada|Obi"]) {
      expect(validateName("firstName", bad, { required: true }).ok, bad).toBe(false);
    }
  });

  it("accepts the names people actually have", () => {
    for (const good of ["Ada", "Ngozi-Amaka", "O'Brien", "Ada Obi", "José", "Ọlámidé"]) {
      const result = validateName("firstName", good, { required: true });
      expect(result.ok, good).toBe(true);
    }
  });

  it("collapses internal whitespace so two spellings do not become two names", () => {
    const result = validateName("firstName", "  Ada   Ngozi  ", { required: true });
    expect(result).toEqual({ ok: true, value: "Ada Ngozi" });
  });

  it("treats an empty middle name as a legitimate clear, not an error", () => {
    expect(validateName("middleName", "", { required: false })).toEqual({ ok: true, value: null });
  });

  it("refuses to empty a required name", () => {
    expect(validateName("lastName", "   ", { required: true }).ok).toBe(false);
  });
});
