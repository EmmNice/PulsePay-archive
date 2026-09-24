import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  DEFERRED_UNTIL_NATIVE_BUILD,
  MODULES_IN_BINARY,
  SHIPPED_IOS_BUILD_NUMBER,
  SHIPPED_VERSION_CODE,
} from "../nativeBinaryContract";

const ROOT = join(__dirname, "..", "..");
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
const appJson = JSON.parse(readFileSync(join(ROOT, "app.json"), "utf8")).expo;

const isNativeCapable = (name: string) =>
  name.startsWith("expo") ||
  name.startsWith("react-native") ||
  name.startsWith("@react-native") ||
  name === "jail-monkey";

describe("the versionCode cannot get ahead of the shipped binary", () => {
  it("app.json's versionCode equals the binary customers actually have", () => {
    expect(
      appJson.android.versionCode,
      `app.json versionCode is ${appJson.android.versionCode} but the newest installed binary is ` +
        `${SHIPPED_VERSION_CODE}. If a new APK has been built, update SHIPPED_VERSION_CODE in ` +
        `lib/nativeBinaryContract.ts in the same commit. If not, an OTA published now reaches ` +
        `nobody — see #290.`,
    ).toBe(SHIPPED_VERSION_CODE);
  });

  it("still uses the nativeVersion policy, which is what makes the above load-bearing", () => {
    expect(appJson.runtimeVersion?.policy).toBe("nativeVersion");
  });
});

describe("no dependency requires a build that has not happened", () => {
  it("every native-capable dependency is present in the shipped binary", () => {
    const declared = Object.keys(pkg.dependencies ?? {}).filter(isNativeCapable);
    const missing = declared.filter((d) => !MODULES_IN_BINARY.includes(d));
    expect(
      missing,
      `these native modules are in package.json but NOT in the v${SHIPPED_VERSION_CODE} binary, ` +
        `so any code touching them cannot run on an installed device:\n  ${missing.join("\n  ")}\n` +
        `Either remove them until a new APK is built, or build one and add them to ` +
        `MODULES_IN_BINARY.`,
    ).toEqual([]);
  });

  it("the contract does not claim modules the app has since dropped", () => {
    const declared = new Set(Object.keys(pkg.dependencies ?? {}));
    const phantom = MODULES_IN_BINARY.filter((m) => !declared.has(m));
    expect(
      phantom,
      `MODULES_IN_BINARY lists packages no longer in package.json: ${phantom.join(", ")}`,
    ).toEqual([]);
  });
});

describe("the OTA bundle does not reference an absent native module", () => {
  const sources: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      if (entry === "node_modules" || entry === "__tests__") continue;
      const abs = join(dir, entry);
      if (statSync(abs).isDirectory()) walk(abs);
      else if (/\.(ts|tsx)$/.test(entry)) sources.push(abs);
    }
  };
  for (const dir of ["app", "components", "hooks", "lib", "context"]) {
    try {
      walk(join(ROOT, dir));
    } catch {
    }
  }

  it("found the app source to scan", () => {
    expect(sources.length).toBeGreaterThan(50);
  });

  it("imports or requires nothing outside the shipped binary", () => {
    const strip = (s: string) =>
      s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

    const offences: string[] = [];
    for (const file of sources) {
      const code = strip(readFileSync(file, "utf8"));
      const specifiers = [
        ...code.matchAll(/(?:from\s+|require\()\s*['"]([^'"]+)['"]/g),
      ].map((m) => m[1]);
      for (const spec of specifiers) {
        if (spec.startsWith(".") || spec.startsWith("@/") || spec.startsWith("@workspace/")) continue;
        const name = spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0];
        if (!isNativeCapable(name)) continue;
        if (!MODULES_IN_BINARY.includes(name)) {
          offences.push(`${file.replace(ROOT + "/", "")} → ${name}`);
        }
      }
    }

    expect(
      offences,
      `these files reference a native module absent from the v${SHIPPED_VERSION_CODE} binary. ` +
        `A lazy require in a try/catch is NOT sufficient — that is what #291 did, and the app ` +
        `still crashed on launch:\n  ${offences.join("\n  ")}`,
    ).toEqual([]);
  });
});

describe("deferred work is recorded, not lost", () => {
  it("names what is waiting, what it needs, and where to put it back", () => {
    expect(DEFERRED_UNTIL_NATIVE_BUILD.length).toBeGreaterThanOrEqual(0);
    for (const item of DEFERRED_UNTIL_NATIVE_BUILD) {
      expect(item.needs.length, "an entry must name the modules it waits on").toBeGreaterThan(0);
      expect(item.what.length).toBeGreaterThan(20);
      expect(item.why.length, "an entry must say what it costs to be without it").toBeGreaterThan(40);
      expect(item.restoreIn, "an entry must say where the code goes back").toMatch(/\.(ts|tsx)/);
    }
  });

  it("everything deferred is genuinely absent from the binary", () => {
    for (const item of DEFERRED_UNTIL_NATIVE_BUILD) {
      for (const mod of item.needs) {
        expect(
          MODULES_IN_BINARY.includes(mod),
          `${mod} is listed as deferred but IS in the binary — restore ${item.restoreIn}`,
        ).toBe(false);
      }
    }
  });
});

describe("iOS is configured to be buildable", () => {
  it("declares the identifiers an App Store build needs", () => {
    expect(appJson.ios?.bundleIdentifier, "ios.bundleIdentifier is required").toBeTruthy();
    expect(appJson.ios?.bundleIdentifier).toMatch(/^[a-z0-9.-]+$/i);
    expect(appJson.ios?.buildNumber, "ios.buildNumber is required").toBeTruthy();
  });

  it("keeps the universal-link domain in step with the API host", () => {
    const links: string[] = appJson.ios?.associatedDomains ?? [];
    expect(links.some((l) => l.startsWith("applinks:"))).toBe(true);
    expect(links.join(" ")).toContain("pulsepay.com.ng");
  });

  it("has an EAS profile that can produce a store build", () => {
    const eas = JSON.parse(readFileSync(join(ROOT, "eas.json"), "utf8"));
    expect(eas.build?.production?.ios, "a production iOS profile is required").toBeTruthy();
    expect(eas.build?.production?.distribution).toBe("store");
    expect(eas.build?.production?.ios?.simulator).not.toBe(true);
  });
});

describe("the iOS OTA contract", () => {
  it("records whether an iOS binary exists at all", () => {
    expect(
      SHIPPED_IOS_BUILD_NUMBER === null || typeof SHIPPED_IOS_BUILD_NUMBER === "string",
    ).toBe(true);
  });

  it("app.json's buildNumber matches the shipped iOS binary once one exists", () => {
    if (SHIPPED_IOS_BUILD_NUMBER === null) return;
    expect(
      String(appJson.ios?.buildNumber),
      `app.json ios.buildNumber (${appJson.ios?.buildNumber}) must equal the shipped iOS ` +
        `binary (${SHIPPED_IOS_BUILD_NUMBER}). A bump ahead of a build orphans every iOS update.`,
    ).toBe(SHIPPED_IOS_BUILD_NUMBER);
  });

  it("shares one module list across both platforms, because EAS compiles one dependency set", () => {
    const source = readFileSync(join(ROOT, "lib", "nativeBinaryContract.ts"), "utf8");
    expect(source).not.toMatch(/MODULES_IN_IOS_BINARY|IOS_MODULES_IN_BINARY/);
  });

  it("does not let the deferred list be satisfied by an Android build alone", () => {
    for (const item of DEFERRED_UNTIL_NATIVE_BUILD) {
      for (const mod of item.needs) {
        expect(MODULES_IN_BINARY).not.toContain(mod);
      }
    }
  });
});
