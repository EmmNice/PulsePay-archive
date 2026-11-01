import { describe, expect, it, beforeAll } from "vitest";
import fs from "node:fs";
import path from "node:path";

/*
 * Web new-device detection binds to a signed HttpOnly cookie, not just headers the attacker can copy.
 */

beforeAll(() => {
  process.env.SESSION_SECRET = "test-secret-at-least-32-characters-long!!";
});

const { DEVICE_COOKIE, ensureDeviceCookie, readDeviceCookie, recognitionDeviceId, isAppClient } = await import("../deviceCookie");
const { computeDeviceHash } = await import("../deviceFingerprint");

function fakeRes() {
  const set: Record<string, { value: string; opts: any }> = {};
  return { set, cookie: (k: string, v: string, o: any) => { set[k] = { value: v, opts: o }; } };
}
const UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36";

describe("device cookie", () => {
  it("is issued HttpOnly, SameSite=Lax, scoped to /api/auth, and verifies on the next request", () => {
    const res = fakeRes();
    const id = ensureDeviceCookie({ headers: {} }, res);
    expect(id).toBeTruthy();
    const c = res.set[DEVICE_COOKIE];
    expect(c.opts).toMatchObject({ httpOnly: true, sameSite: "lax", path: "/api/auth" });
    expect(readDeviceCookie({ headers: { cookie: `${DEVICE_COOKIE}=${c.value}` } })).toBe(id);
  });

  it("rejects a forged or altered cookie", () => {
    const res = fakeRes();
    ensureDeviceCookie({ headers: {} }, res);
    const [id] = res.set[DEVICE_COOKIE].value.split(".");
    expect(readDeviceCookie({ headers: { cookie: `${DEVICE_COOKIE}=${id}.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA` } })).toBeNull();
    expect(readDeviceCookie({ headers: { cookie: `${DEVICE_COOKIE}=attacker-chosen-id-1234567890.x` } })).toBeNull();
  });

  it("copying the User-Agent and the page's device id is no longer enough on the web", () => {
    const victimRes = fakeRes();
    const victimReq: any = { headers: { "user-agent": UA } };
    const victimHash = computeDeviceHash({ deviceId: recognitionDeviceId(victimReq, victimRes, "dev-123"), userAgent: UA });
    // The attacker has the password, the UA and even the localStorage device id, but not the cookie.
    const attackerReq: any = { headers: { "user-agent": UA } };
    const attackerHash = computeDeviceHash({ deviceId: recognitionDeviceId(attackerReq, fakeRes(), "dev-123"), userAgent: UA });
    expect(attackerHash).not.toBe(victimHash);
    // The victim's own browser, sending its cookie back, is still recognised.
    const back: any = { headers: { "user-agent": UA, cookie: `${DEVICE_COOKIE}=${victimRes.set[DEVICE_COOKIE].value}` } };
    expect(computeDeviceHash({ deviceId: recognitionDeviceId(back, fakeRes(), "dev-123"), userAgent: UA })).toBe(victimHash);
  });

  it("the app is unchanged: its own device id, no cookie, so no customer is challenged by this deploy", () => {
    const req: any = { headers: { "x-pulse-client": "mobile-android" } };
    expect(isAppClient(req)).toBe(true);
    const res = fakeRes();
    expect(recognitionDeviceId(req, res, "app-device-uuid")).toBe("app-device-uuid");
    expect(res.set[DEVICE_COOKIE]).toBeUndefined();
  });

  it("is used by both places that compute and remember the device hash", () => {
    const src = fs.readFileSync(path.resolve(__dirname, "../localAuth.ts"), "utf8");
    expect(src.match(/recognitionDeviceId\(req, res, deviceId\)/g)?.length).toBe(2);
  });
});

describe("staff permissions on sensitive console routes", () => {
  const routes = fs.readFileSync(path.resolve(__dirname, "../routes/routes.ts"), "utf8");
  const cases: Array<[string, string, string]> = [
    ["post", "/api/admin/users/:userId/unlock-login", "customers.update"],
    ["post", "/api/admin/users/:userId/clear-device", "customers.update"],
    ["post", "/api/admin/users/:userId/unblock", "accounts.unrestrict"],
    ["post", "/api/admin/users/:userId/trigger-pin-reset", "accounts.unrestrict"],
    ["patch", "/api/admin/users/:userId/permissions", "accounts.restrict"],
    ["post", "/api/admin/notifications/send", "email.campaigns.send"],
    ["delete", "/api/admin/notifications/:id", "email.campaigns.send"],
    ["post", "/api/admin/security-events/acknowledge", "fraud.review"],
    ["patch", "/api/admin/disputes/:id", "transactions.review"],
    ["patch", "/api/admin/cards/merchants/:merchantKey", "cards.manage"],
    ["patch", "/api/admin/billers/brands/:billerId", "bills.catalogue.manage"],
  ];
  it.each(cases)("%s %s needs %s", (m, p, perm) => {
    expect(routes).toContain(`app.${m}("${p}", isAdminMiddleware, requirePermission("${perm}"),`);
  });

  it("permissions come from the staff roles, so operations/risk/auditor are not silently refused", () => {
    expect(routes).toMatch(/ROLE_PERMISSIONS as Record<string, readonly string\[\]>\)\[r\]\?\.includes\(permission\)/);
  });
});
