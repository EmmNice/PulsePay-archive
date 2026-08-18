import http from "http";
import type { AddressInfo } from "net";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import express from "express";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { registerWellKnownRoutes } from "../wellKnownRoute";

// Importing the route pulls in the logger, which reaches for config on load. Other
// suites in this package set the same default for the same reason.
process.env.DATABASE_URL ??=
  "postgres://unused:unused@127.0.0.1:5432/unused";

/** 32 colon-separated hex bytes, the shape the Play Console prints. */
const VALID_FINGERPRINT =
  "AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:" +
  "AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99";
const SECOND_FINGERPRINT =
  "11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:" +
  "11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00";
const VALID_TEAM_ID = "ABCDE12345";

const ANDROID_VAR = "ANDROID_APP_CERT_FINGERPRINTS";
const APPLE_VAR = "APPLE_APP_TEAM_ID";

const SPA_BODY = "<!DOCTYPE html><html><body>spa shell</body></html>";

let server: http.Server;
let origin: string;
const saved: Record<string, string | undefined> = {};

/**
 * A server shaped like the real one: our route, then a pathless catch-all standing
 * in for serveStatic()'s SPA fallback. The catch-all is what made these URLs answer
 * 200-with-HTML, so every assertion below is only meaningful with it present.
 */
async function start(): Promise<void> {
  const app = express();
  registerWellKnownRoutes(app);
  app.use((_req, res) => {
    res.status(200).type("html").send(SPA_BODY);
  });
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

beforeEach(() => {
  saved[ANDROID_VAR] = process.env[ANDROID_VAR];
  saved[APPLE_VAR] = process.env[APPLE_VAR];
  delete process.env[ANDROID_VAR];
  delete process.env[APPLE_VAR];
});

afterEach(async () => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  if (server?.listening) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

describe("deep-link association documents — unconfigured", () => {
  it("answers 404 with JSON for assetlinks.json, not the SPA shell", async () => {
    await start();
    const res = await fetch(`${origin}/.well-known/assetlinks.json`);

    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toContain("application/json");
    // The specific regression: a success status carrying HTML.
    const body = await res.text();
    expect(body).not.toContain("<!DOCTYPE html");
    expect(JSON.parse(body)).toHaveProperty("message");
  });

  it("answers 404 with JSON for apple-app-site-association", async () => {
    await start();
    const res = await fetch(`${origin}/.well-known/apple-app-site-association`);

    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(await res.text()).not.toContain("<!DOCTYPE html");
  });

  it("treats an empty or whitespace-only variable as unset", async () => {
    process.env[ANDROID_VAR] = "   ";
    process.env[APPLE_VAR] = "";
    await start();

    expect((await fetch(`${origin}/.well-known/assetlinks.json`)).status).toBe(404);
    expect(
      (await fetch(`${origin}/.well-known/apple-app-site-association`)).status,
    ).toBe(404);
  });

  it("withholds the document when a value is present but malformed", async () => {
    // Android caches a failed verification, so serving a wrong fingerprint is worse
    // than serving none.
    process.env[ANDROID_VAR] = "not-a-fingerprint";
    process.env[APPLE_VAR] = "TOOLONG12345";
    await start();

    expect((await fetch(`${origin}/.well-known/assetlinks.json`)).status).toBe(404);
    expect(
      (await fetch(`${origin}/.well-known/apple-app-site-association`)).status,
    ).toBe(404);
  });
});

describe("deep-link association documents — configured", () => {
  it("serves the Android document with the package name and fingerprint", async () => {
    process.env[ANDROID_VAR] = VALID_FINGERPRINT;
    await start();

    const res = await fetch(`${origin}/.well-known/assetlinks.json`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");

    const body = (await res.json()) as Array<{
      relation: string[];
      target: {
        namespace: string;
        package_name: string;
        sha256_cert_fingerprints: string[];
      };
    }>;
    expect(body).toHaveLength(1);
    expect(body[0].relation).toEqual([
      "delegate_permission/common.handle_all_urls",
    ]);
    expect(body[0].target.namespace).toBe("android_app");
    // Must match android.package in artifacts/pulsepay-mobile/app.json.
    expect(body[0].target.package_name).toBe("ng.com.pulsepay.app");
    expect(body[0].target.sha256_cert_fingerprints).toEqual([VALID_FINGERPRINT]);
  });

  it("accepts several fingerprints, for a key rotation or Play re-signing", async () => {
    process.env[ANDROID_VAR] = `${VALID_FINGERPRINT}, ${SECOND_FINGERPRINT}`;
    await start();

    const body = (await (
      await fetch(`${origin}/.well-known/assetlinks.json`)
    ).json()) as Array<{ target: { sha256_cert_fingerprints: string[] } }>;
    expect(body[0].target.sha256_cert_fingerprints).toEqual([
      VALID_FINGERPRINT,
      SECOND_FINGERPRINT,
    ]);
  });

  it("normalises a lowercase fingerprint to uppercase", async () => {
    process.env[ANDROID_VAR] = VALID_FINGERPRINT.toLowerCase();
    await start();

    const body = (await (
      await fetch(`${origin}/.well-known/assetlinks.json`)
    ).json()) as Array<{ target: { sha256_cert_fingerprints: string[] } }>;
    expect(body[0].target.sha256_cert_fingerprints).toEqual([VALID_FINGERPRINT]);
  });

  it("serves the Apple document with the team-prefixed app id and path glob", async () => {
    process.env[APPLE_VAR] = VALID_TEAM_ID;
    await start();

    const res = await fetch(`${origin}/.well-known/apple-app-site-association`);
    expect(res.status).toBe(200);
    // Apple requires application/json on a path with no .json extension.
    expect(res.headers.get("content-type")).toContain("application/json");

    const body = (await res.json()) as {
      applinks: {
        details: Array<{ appIDs: string[]; components: Array<Record<string, string>> }>;
      };
    };
    expect(body.applinks.details[0].appIDs).toEqual([
      `${VALID_TEAM_ID}.ng.com.pulsepay.app`,
    ]);
    // Matches pathPrefix "/app" in app.json's Android intent filter.
    expect(body.applinks.details[0].components).toEqual([{ "/": "/app/*" }]);
  });
});

describe("the two platforms are configured independently", () => {
  it("serves Android while Apple is still unconfigured", async () => {
    process.env[ANDROID_VAR] = VALID_FINGERPRINT;
    await start();

    expect((await fetch(`${origin}/.well-known/assetlinks.json`)).status).toBe(200);
    expect(
      (await fetch(`${origin}/.well-known/apple-app-site-association`)).status,
    ).toBe(404);
  });

  it("serves Apple while Android is still unconfigured", async () => {
    process.env[APPLE_VAR] = VALID_TEAM_ID;
    await start();

    expect(
      (await fetch(`${origin}/.well-known/apple-app-site-association`)).status,
    ).toBe(200);
    expect((await fetch(`${origin}/.well-known/assetlinks.json`)).status).toBe(404);
  });
});

describe("existing behaviour is untouched", () => {
  it("leaves every other path to the SPA catch-all", async () => {
    await start();

    for (const path of ["/", "/dashboard", "/.well-known/other", "/app/transfer"]) {
      const res = await fetch(`${origin}${path}`);
      expect(res.status, path).toBe(200);
      expect(await res.text(), path).toBe(SPA_BODY);
    }
  });

  it("claims only GET, leaving other methods to the catch-all", async () => {
    process.env[ANDROID_VAR] = VALID_FINGERPRINT;
    await start();

    const res = await fetch(`${origin}/.well-known/assetlinks.json`, {
      method: "POST",
    });
    expect(await res.text()).toBe(SPA_BODY);
  });
});

describe("registration order", () => {
  /**
   * The behavioural tests above build their own server, so they cannot notice if
   * app.ts stops calling this before serveStatic. Below serveStatic the route is
   * unreachable and the 200-with-HTML answer returns, silently.
   */
  it("registers the route above serveStatic in app.ts", () => {
    const appSrc = readFileSync(join(__dirname, "..", "..", "app.ts"), "utf8");

    /*
     * Located by line rather than by stripping comments out of the whole file.
     * The usual `replace(/\/\*[\s\S]*?\*\//g, "")` cannot be used here: app.ts
     * contains the line comment "Unmatched /api/* must fail as JSON", and the
     * `/*` inside `/api/*` opens a block comment as far as that regex is
     * concerned, which swallows everything to the next `*​/` — including the
     * serveStatic call this test is looking for.
     */
    const lineOf = (statement: string): number =>
      appSrc
        .split("\n")
        .findIndex((line) => line.trim() === statement);

    const wellKnown = lineOf("registerWellKnownRoutes(app);");
    const staticCall = lineOf("serveStatic(app);");

    expect(wellKnown, "registerWellKnownRoutes(app); not found in app.ts").toBeGreaterThan(-1);
    expect(staticCall, "serveStatic(app); not found in app.ts").toBeGreaterThan(-1);
    expect(wellKnown).toBeLessThan(staticCall);
  });
});
