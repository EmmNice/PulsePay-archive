/**
 * Device models: what the server will store, and what it refuses.
 *
 * This accepts a value the client chooses, which `describeSessionDevice` in security.ts
 * had deliberately refused to do — "a client-supplied label would let a stolen session
 * name itself 'iPhone 15 Pro' to blend into the list". The refusal was reversed on
 * purpose, because every Android handset otherwise rendered as the same string on the one
 * screen whose job is "sign out anything you do not recognise". See deviceModel.ts for
 * the full trade.
 *
 * These tests pin the four constraints that keep the original objection answered:
 * sanitised server-side, never replacing the server-derived platform label, pinned once
 * at session creation, and length-capped.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const { MAX_DEVICE_MODEL_LENGTH, deviceModelFromHeaders, sanitiseDeviceModel } = await import(
  "../deviceModel.js"
);

const SRC = join(import.meta.dirname, "..");

describe("sanitiseDeviceModel", () => {
  it("keeps a real model intact", () => {
    for (const model of ["Pixel 8 Pro", "iPhone 15 Pro Max", "SM-A546E", "Redmi Note 12", "moto g84 5G"]) {
      expect(sanitiseDeviceModel(model)).toBe(model);
    }
  });

  it("strips the separator the session row uses to join model and platform", () => {
    /*
     * The row renders "model · platform". A model allowed to contain that separator could
     * present itself as two facts, one of which the server never said — which is exactly
     * the blending the original refusal was worried about.
     */
    expect(sanitiseDeviceModel("Pixel · PulsePay app on Android")).toBe("Pixel PulsePay app on Android");
  });

  it("strips markup and quotes", () => {
    expect(sanitiseDeviceModel('<script>alert(1)</script>')).toBe("scriptalert1script");
    expect(sanitiseDeviceModel('Pixel "8"')).toBe("Pixel 8");
  });

  it("strips newlines, so a model cannot forge a second line of the row", () => {
    expect(sanitiseDeviceModel("Pixel 8\nThis device")).toBe("Pixel 8This device");
  });

  it("collapses whitespace, so spaces cannot fake columns", () => {
    expect(sanitiseDeviceModel("Pixel      8      Pro")).toBe("Pixel 8 Pro");
  });

  it("trims, so one label cannot be padded to read like another", () => {
    expect(sanitiseDeviceModel("   Pixel 8   ")).toBe("Pixel 8");
  });

  it("caps the length and leaves no dangling space behind the cut", () => {
    expect(sanitiseDeviceModel("A".repeat(200))).toHaveLength(MAX_DEVICE_MODEL_LENGTH);
    const cut = sanitiseDeviceModel(`${"A".repeat(MAX_DEVICE_MODEL_LENGTH - 1)} BBBB`);
    expect(cut).toBe("A".repeat(MAX_DEVICE_MODEL_LENGTH - 1));
  });

  it("returns null rather than an empty string", () => {
    // A row whose model is '' would render with no label at all — worse than the generic
    // platform label it was meant to improve on.
    expect(sanitiseDeviceModel("")).toBeNull();
    expect(sanitiseDeviceModel("   ")).toBeNull();
    expect(sanitiseDeviceModel("···")).toBeNull();
  });

  it("refuses anything that is not a string, without throwing", () => {
    for (const junk of [null, undefined, 42, {}, [], true, () => "x"]) {
      expect(() => sanitiseDeviceModel(junk)).not.toThrow();
      expect(sanitiseDeviceModel(junk)).toBeNull();
    }
  });
});

describe("reading the header", () => {
  it("reads X-Device-Model and sanitises it", () => {
    expect(deviceModelFromHeaders({ "x-device-model": "  Pixel   8 Pro " })).toBe("Pixel 8 Pro");
  });

  it("is null when the header is absent — which is every browser request", () => {
    expect(deviceModelFromHeaders({})).toBeNull();
  });

  it("takes the first value when the header arrives repeated", () => {
    expect(deviceModelFromHeaders({ "x-device-model": ["Pixel 8", "Nope"] })).toBe("Pixel 8");
  });

  it("does not trust the client's own sanitisation", () => {
    // The app sanitises too, but this is the copy that decides what is stored.
    expect(deviceModelFromHeaders({ "x-device-model": "Pixel·8<b>" })).toBe("Pixel8b");
  });
});

describe("the model never replaces the server-derived platform label", () => {
  it("is a separate column from device_info", () => {
    /*
     * The separation IS the security property. `device_info` comes from
     * `describeSessionDevice` and cannot be chosen by the client, so keeping the two apart
     * means a spoofed model can never misrepresent what KIND of session it is.
     */
    const schema = readFileSync(
      join(SRC, "..", "..", "..", "lib", "db", "src", "schema", "schema.ts"),
      "utf8",
    );
    const table = schema.slice(
      schema.indexOf('export const activeSessions = pgTable("active_sessions"'),
      schema.indexOf("export type ActiveSession"),
    );
    expect(table).toContain('deviceInfo: text("device_info")');
    expect(table).toContain('deviceModel: text("device_model")');
  });

  it("still derives device_info from the header rather than from the model", () => {
    const security = readFileSync(join(SRC, "security.ts"), "utf8");
    const fn = security.slice(
      security.indexOf("export function describeSessionDevice"),
      security.indexOf("export function inactivityCheck"),
    );
    expect(fn.length).toBeGreaterThan(0);
    // describeSessionDevice must not have learned about the model.
    expect(fn).not.toContain("x-device-model");
    expect(fn).not.toContain("deviceModel");
  });

  it("returns both fields to the client", () => {
    const routes = readFileSync(join(SRC, "routes", "routes.ts"), "utf8");
    const handler = routes.slice(
      routes.indexOf('app.get("/api/sessions"'),
      routes.indexOf("// DELETE /api/sessions/:id"),
    );
    expect(handler).toContain("deviceInfo: activeSessions.deviceInfo");
    expect(handler).toContain("deviceModel: activeSessions.deviceModel");
  });

  it("still never returns the session token", () => {
    // Pre-existing guarantee, re-checked because this change edits that select list: the
    // token is a live replayable credential and a single XSS would have escalated to
    // account takeover across every device.
    const routes = readFileSync(join(SRC, "routes", "routes.ts"), "utf8");
    const handler = routes.slice(
      routes.indexOf('app.get("/api/sessions"'),
      routes.indexOf("// DELETE /api/sessions/:id"),
    );
    expect(handler).toContain("rows.map(({ sessionToken, ...safe })");
  });
});

describe("the model is pinned once, at session creation", () => {
  /*
   * The whole anti-relabelling argument rests on this. A value re-read from a header on
   * every request is a value its holder can change later, so a live session could rename
   * itself at will — which is the objection in `describeSessionDevice`, and the reason
   * `inactivityCheck` stamps `clientKind` exactly once.
   */
  const localAuth = readFileSync(join(SRC, "localAuth.ts"), "utf8");

  it("is written by every path that creates a session row", () => {
    const inserts = localAuth.split("db.insert(activeSessions).values({").slice(1);
    expect(inserts.length).toBe(3);
    for (const insert of inserts) {
      const body = insert.slice(0, insert.indexOf("});"));
      expect(body).toContain("deviceModel: deviceModelFromHeaders(req.headers)");
    }
  });

  it("is never updated afterwards, anywhere in the server", () => {
    // An `UPDATE ... SET device_model` would silently undo the pinning, so it is banned
    // outright rather than reviewed case by case.
    const files = ["localAuth.ts", "routes/routes.ts", "security.ts", "deviceModel.ts"];
    for (const file of files) {
      const source = readFileSync(join(SRC, file), "utf8");
      expect(source, file).not.toMatch(/\.set\(\{[^}]*deviceModel/s);
      expect(source, file).not.toMatch(/UPDATE\s+active_sessions[^;]*device_model/i);
    }
  });
});

describe("the client and server sanitisers do not drift", () => {
  /*
   * The rule exists in two places: here, and in the app's lib/securityLogic.ts, which
   * needs it to render a model it has not round-tripped through the server yet. Two copies
   * of a validation rule drift, and the direction that matters is the client becoming more
   * permissive than the server — so the shape of both is compared rather than trusted.
   */
  const mobile = readFileSync(
    join(SRC, "..", "..", "pulsepay-mobile", "lib", "securityLogic.ts"),
    "utf8",
  );

  it("agrees on the character class", () => {
    expect(mobile).toContain("[^A-Za-z0-9 \\-+.]");
    const server = readFileSync(join(SRC, "deviceModel.ts"), "utf8");
    expect(server).toContain("[^A-Za-z0-9 \\-+.]");
  });

  it("agrees on the length cap", () => {
    expect(MAX_DEVICE_MODEL_LENGTH).toBe(32);
    expect(mobile).toContain("MAX_DEVICE_MODEL_LENGTH = 32");
  });

  it("agrees on the whole pipeline, step for step", () => {
    const server = readFileSync(join(SRC, "deviceModel.ts"), "utf8");
    for (const step of ['.replace(/\\s+/g, " ")', ".trim()", ".slice(0, MAX_DEVICE_MODEL_LENGTH)"]) {
      expect(server, `server: ${step}`).toContain(step);
      expect(mobile, `mobile: ${step}`).toContain(step.replace(/"/g, "'"));
    }
  });
});
