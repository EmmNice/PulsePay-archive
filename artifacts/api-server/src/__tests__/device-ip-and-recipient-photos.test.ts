/*
 * (1) Sign-in alerts name the phone, not the app's HTTP library ("okhttp/4.12.0").
 * (2) The address is the visitor's, not the Cloudflare edge ("172.71.182.157") — and cannot be
 *     chosen by sending a header.
 * (3) Recipient photos go only to people who have already paid that recipient.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Server } from "node:http";
import express from "express";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const schema = await import("@workspace/db");
const client = new PGlite();
const testDb = drizzle(client, { schema });
vi.mock("../db", () => ({ get db() { return testDb; }, pool: {} }));
vi.mock("../db.js", () => ({ get db() { return testDb; }, pool: {} }));

const { describeSignInDevice } = await import("../signInDevice.js");
const { cloudflareClientIp, isCloudflareAddress, resolveClientAddress } = await import("../clientAddress.js");
const { getClientIp } = await import("../securityTelemetry.js");
const { photosForSavedRecipients, shareablePhoto } = await import("../transfers/recipientPhotos.js");

describe("sign-in alerts name the device", () => {
  it("the reported case: the Android app's okhttp user agent becomes the phone", () => {
    expect(
      describeSignInDevice({
        "user-agent": "okhttp/4.12.0",
        "x-pulse-client": "mobile-android",
        "x-device-model": "Samsung SM-A155F",
      }),
    ).toBe("Samsung SM-A155F · PulsePay app (Android)");
  });

  it("never shows the library name, even from an old build that sends nothing else", () => {
    const label = describeSignInDevice({ "user-agent": "okhttp/4.12.0" });
    expect(label).toBe("Android phone · PulsePay app");
    expect(label).not.toContain("okhttp");
  });

  it("an iPhone, which does not report its model", () => {
    expect(describeSignInDevice({ "user-agent": "PulsePay/1 CFNetwork/1490 Darwin/23", "x-pulse-client": "mobile-ios" }))
      .toBe("iPhone · PulsePay app");
  });

  it("browsers in words", () => {
    expect(describeSignInDevice({ "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36" }))
      .toBe("Chrome on Windows");
    expect(describeSignInDevice({ "user-agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1" }))
      .toBe("Safari on iPhone");
    expect(describeSignInDevice({})).toBe("Unknown device");
  });

  it("a hostile model header cannot inject markup into the email", () => {
    expect(describeSignInDevice({ "x-pulse-client": "mobile-android", "x-device-model": "<script>x</script>" }))
      .not.toMatch(/[<>]/);
  });

  it("is what the password sign-in alert uses", () => {
    const auth = readFileSync(join(import.meta.dirname, "..", "localAuth.ts"), "utf8");
    expect(auth).toContain("const ua = describeSignInDevice(req.headers).slice(0, 80);");
    expect(auth).not.toContain('((req.headers["user-agent"] as string) || "Unknown device").slice(0, 80)');
  });
});

describe("the visitor's address behind Cloudflare", () => {
  it("knows Cloudflare's edges — including the one in the reported alert", () => {
    expect(isCloudflareAddress("172.71.182.157")).toBe(true);
    expect(isCloudflareAddress("::ffff:172.71.182.157")).toBe(true);
    expect(isCloudflareAddress("2606:4700:3031::ac43:cb3c")).toBe(true);
    expect(isCloudflareAddress("102.89.40.12")).toBe(false);
  });

  it("uses CF-Connecting-IP only when the request really came through Cloudflare", () => {
    expect(resolveClientAddress("172.71.182.157", "102.89.40.12")).toBe("102.89.40.12");
    // Someone calling the origin directly cannot pick their own address with the header.
    expect(resolveClientAddress("41.58.1.1", "8.8.8.8")).toBe("41.58.1.1");
    // A garbage header is ignored.
    expect(resolveClientAddress("172.71.182.157", "not-an-ip")).toBe("172.71.182.157");
  });

  let server: Server;
  let base = "";
  beforeAll(async () => {
    const app = express();
    app.set("trust proxy", 1);
    app.use(cloudflareClientIp);
    app.get("/ip", (req, res) => res.json({ ip: req.ip, telemetry: getClientIp(req) }));
    await new Promise<void>((r) => { server = app.listen(0, "127.0.0.1", () => r()); });
    const a = server.address();
    base = `http://127.0.0.1:${typeof a === "object" && a ? a.port : 0}`;
  });
  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
  });

  it("over HTTP: req.ip and the alert address become the visitor's", async () => {
    const res = await fetch(`${base}/ip`, {
      headers: { "x-forwarded-for": "172.71.182.157", "cf-connecting-ip": "102.89.40.12" },
    });
    expect(await res.json()).toEqual({ ip: "102.89.40.12", telemetry: "102.89.40.12" });
  });

  it("over HTTP: a spoofed header from outside Cloudflare changes nothing", async () => {
    const res = await fetch(`${base}/ip`, {
      headers: { "x-forwarded-for": "1.2.3.4, 41.58.1.1", "cf-connecting-ip": "8.8.8.8" },
    });
    expect(await res.json()).toEqual({ ip: "41.58.1.1", telemetry: "41.58.1.1" });
  });

  it("is mounted right after trust proxy, before anything reads req.ip", () => {
    const app = readFileSync(join(import.meta.dirname, "..", "app.ts"), "utf8");
    const trust = app.indexOf('app.set("trust proxy", 1);');
    expect(app.indexOf("app.use(cloudflareClientIp);")).toBeGreaterThan(trust);
    expect(app.indexOf("app.use(cloudflareClientIp);")).toBeLessThan(app.indexOf("app.use(", trust + 30) + 1);
  });
});

describe("recipient photos", () => {
  const PHOTO = "data:image/jpeg;base64,/9j/4AAQSkZJRg==";

  it("only images and PulsePay avatars are ever handed out", () => {
    expect(shareablePhoto(PHOTO)).toBe(PHOTO);
    expect(shareablePhoto("https://api.dicebear.com/9.x/adventurer/svg?seed=ada")).toBeTruthy();
    for (const bad of ["https://evil.example/x.png", "data:text/html;base64,PHNjcmlwdD4=", "javascript:alert(1)", "", null]) {
      expect(shareablePhoto(bad as never), String(bad)).toBeNull();
    }
    expect(shareablePhoto(`data:image/png;base64,${"A".repeat(1_600_000)}`)).toBeNull();
  });

  beforeAll(async () => {
    const requireFromDb = createRequire(join(import.meta.dirname, "..", "..", "..", "..", "lib", "db", "package.json"));
    const kit = requireFromDb("drizzle-kit/api") as {
      generateDrizzleJson: (s: unknown) => unknown;
      generateMigration: (a: unknown, b: unknown) => Promise<string[]>;
    };
    for (const st of await kit.generateMigration(kit.generateDrizzleJson({}), kit.generateDrizzleJson(schema))) {
      await client.exec(st);
    }
    const { users, virtualAccounts, savedBeneficiaries } = schema;
    const people = [
      ["ada", null, "1100000001", false],
      ["bola", PHOTO, "1100000002", false],
      ["chidi", PHOTO, "1100000003", true],
      ["dayo", "https://evil.example/track.png", "1100000004", false],
    ] as const;
    for (const [id, photo, acct, suspended] of people) {
      await testDb.insert(users).values({ id, email: `${id}@x.co`, firstName: id, profileImageUrl: photo, isSuspended: suspended } as never);
      await testDb.insert(virtualAccounts).values({
        userId: id, accountReference: `r-${id}`, accountName: id, accountNumber: acct, bankName: "9PSB", bankCode: "120001", provider: "psb", isActive: true,
      } as never);
    }
    for (const [acct, type] of [["1100000002", "internal"], ["1100000003", "internal"], ["1100000004", "internal"]] as const) {
      await testDb.insert(savedBeneficiaries).values({ userId: "ada", accountNumber: acct, accountName: "x", bankCode: "pulsepay", bankName: "PulsePay", transferType: type } as never);
    }
    // Ada once paid this same number as an EXTERNAL bank transfer only.
    await testDb.insert(savedBeneficiaries).values({ userId: "eze", accountNumber: "1100000002", accountName: "x", bankCode: "058", bankName: "GTBank", transferType: "external" } as never);
  }, 120_000);

  it("someone who has paid Bola sees Bola's photo; nothing for suspended or non-image values", async () => {
    expect(await photosForSavedRecipients("ada")).toEqual({ "1100000002": PHOTO });
  });

  it("someone who has never paid Bola on PulsePay sees nothing", async () => {
    expect(await photosForSavedRecipients("eze")).toEqual({});
    expect(await photosForSavedRecipients("stranger")).toEqual({});
  });

  it("a removed photo disappears straight away", async () => {
    const { users } = schema;
    const { eq } = await import("drizzle-orm");
    await testDb.update(users).set({ profileImageUrl: null } as never).where(eq(users.id, "bola"));
    expect(await photosForSavedRecipients("ada")).toEqual({});
  });
});
