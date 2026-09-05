/**
 * An over-the-air update may not depend on native code the installed binary does not have.
 *
 * ## What this is for
 *
 * An OTA update ships JavaScript. It cannot ship native code. So a dependency added to
 * `package.json` after the current APK was built does not exist on any installed device, and
 * code reaching for it cannot work until somebody pays for a new build.
 *
 * This cost the owner a day and two outages, in a sequence worth writing down because every
 * step of it looked reasonable:
 *
 * 1. **#290 added three native modules** — `expo-application`, `expo-crypto`,
 *    `expo-navigation-bar` — to an app whose newest binary, `versionCode 20`, had been built an
 *    hour earlier and contains none of them.
 * 2. **The same commit bumped `versionCode` to 21.** With `runtimeVersion.policy =
 *    "nativeVersion"`, every update published from then on was tagged runtime `1.0.0(21)` — a
 *    runtime no installed device has. The phone silently received *nothing*. No error, no crash;
 *    updates simply stopped arriving. Reverted six minutes later, with nothing having flagged it.
 * 3. **#291 guarded the modules** behind lazy `require`s in `try`/`catch`. The guards are
 *    correct. The app still crashed on launch on every OTA.
 * 4. **`eas update:roll-back-to-embedded` was used**, which does not undo the last update — it
 *    discards *every* update. The phone reverted to the bundle inside the v20 APK, losing every
 *    screen shipped since it was built: bank transfer, Add Money, bills, electricity, support,
 *    dashboard. The owner reported it as "you changed my design", and was right.
 *
 * The lesson is not "guard native modules better". Steps 1 and 2 are both **checkable facts**,
 * and if either had been checked the rest would not have happened. That is what this file does.
 *
 * ## Why the modules were removed rather than left guarded
 *
 * Because a guard still puts the module in the bundle, and the bundle was what was failing. The
 * crash was never diagnosed — see the note in `.kiro/steering/HANDOVER.md` — so the honest
 * response is to remove the suspected class of reference entirely, which makes the OTA path
 * provably free of it instead of hopefully tolerant of it.
 *
 * Removing cost nothing that worked: on the v20 binary those modules are absent, so the code
 * paths already took their fallbacks on every device.
 */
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

/** A dependency with a native side, as opposed to one that ships in the JS bundle. */
const isNativeCapable = (name: string) =>
  name.startsWith("expo") ||
  name.startsWith("react-native") ||
  name.startsWith("@react-native") ||
  name === "jail-monkey";

describe("the versionCode cannot get ahead of the shipped binary", () => {
  it("app.json's versionCode equals the binary customers actually have", () => {
    /*
     * THE #290 TRAP, and the cheapest test in this file.
     *
     * `runtimeVersion.policy` is `nativeVersion`, so the runtime an update is published under is
     * derived from this number. Bump it without building an APK and every subsequent update is
     * published to a runtime that does not exist on any device — the phone stops receiving
     * updates entirely, silently, and looks like the publishing is broken.
     *
     * The two values are separate deliberately: `app.json` is what the NEXT build will be,
     * `SHIPPED_VERSION_CODE` is what the LAST build was. They must agree for an OTA to land, so
     * bumping one means building, and building means updating the other. That is the whole point.
     */
    expect(
      appJson.android.versionCode,
      `app.json versionCode is ${appJson.android.versionCode} but the newest installed binary is ` +
        `${SHIPPED_VERSION_CODE}. If a new APK has been built, update SHIPPED_VERSION_CODE in ` +
        `lib/nativeBinaryContract.ts in the same commit. If not, an OTA published now reaches ` +
        `nobody — see #290.`,
    ).toBe(SHIPPED_VERSION_CODE);
  });

  it("still uses the nativeVersion policy, which is what makes the above load-bearing", () => {
    // If the policy changed, the versionCode would stop determining the runtime and this
    // assertion would be checking nothing.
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
    /*
     * The other direction, so the list stays truthful. A stale entry here would let a genuinely
     * missing module pass the check above by having once been listed.
     */
    const declared = new Set(Object.keys(pkg.dependencies ?? {}));
    const phantom = MODULES_IN_BINARY.filter((m) => !declared.has(m));
    expect(
      phantom,
      `MODULES_IN_BINARY lists packages no longer in package.json: ${phantom.join(", ")}`,
    ).toEqual([]);
  });
});

describe("the OTA bundle does not reference an absent native module", () => {
  /** Every source file that ends up in the bundle. */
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
      /* A directory that does not exist is not a failure. */
    }
  }

  it("found the app source to scan", () => {
    // Otherwise every assertion below passes by scanning nothing.
    expect(sources.length).toBeGreaterThan(50);
  });

  it("imports or requires nothing outside the shipped binary", () => {
    /*
     * Comments are stripped first. `nativeBinaryContract.ts` and the notes left where the
     * removed code used to be both NAME the deferred modules on purpose — a scan that could not
     * tell a name in prose from a live reference would forbid explaining the problem.
     */
    const strip = (s: string) =>
      s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

    const offences: string[] = [];
    for (const file of sources) {
      const code = strip(readFileSync(file, "utf8"));
      const specifiers = [
        ...code.matchAll(/(?:from\s+|require\()\s*['"]([^'"]+)['"]/g),
      ].map((m) => m[1]);
      for (const spec of specifiers) {
        // Relative and alias paths are our own code, not a package.
        if (spec.startsWith(".") || spec.startsWith("@/") || spec.startsWith("@workspace/")) continue;
        // Take the package name: `expo-router/build/x` → `expo-router`, `@scope/pkg/x` → `@scope/pkg`.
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
    /*
     * The list is allowed to be EMPTY — and is, as of v22, because both entries that lived
     * here (the hardware device id and the Android nav-bar colour) were satisfied by that
     * build. What must hold is that any entry which IS present is fully described, so a
     * future deferral cannot be recorded as a bare "TODO" that nobody can action. When the
     * list is empty this loop simply asserts nothing, which is correct: there is nothing
     * waiting.
     */
    expect(DEFERRED_UNTIL_NATIVE_BUILD.length).toBeGreaterThanOrEqual(0);
    for (const item of DEFERRED_UNTIL_NATIVE_BUILD) {
      expect(item.needs.length, "an entry must name the modules it waits on").toBeGreaterThan(0);
      expect(item.what.length).toBeGreaterThan(20);
      expect(item.why.length, "an entry must say what it costs to be without it").toBeGreaterThan(40);
      expect(item.restoreIn, "an entry must say where the code goes back").toMatch(/\.(ts|tsx)/);
    }
  });

  it("everything deferred is genuinely absent from the binary", () => {
    /*
     * If a deferred module turns out to BE in the binary, the entry is stale and the feature
     * should be restored rather than left waiting for a build that already happened.
     */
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


/* ────────────────────────────────────────────────────────────────────────────
 * iOS
 *
 * Everything above this point is about Android, because Android is all that has ever
 * shipped. `runtimeVersion.policy = "nativeVersion"` resolves PER PLATFORM, though — from
 * `android.versionCode` on Android and `ios.buildNumber` on iOS — so an iOS binary gets its
 * own runtime and its own way to be orphaned. The dependency list is shared and correctly so;
 * the version is not.
 * ──────────────────────────────────────────────────────────────────────────── */

describe("iOS is configured to be buildable", () => {
  it("declares the identifiers an App Store build needs", () => {
    /*
     * Asserted because these cannot be filled in later by whoever runs the build: a bundle
     * identifier chosen at build time is a different app from the one whose associated domain
     * is registered, and universal links then silently stop resolving.
     */
    expect(appJson.ios?.bundleIdentifier, "ios.bundleIdentifier is required").toBeTruthy();
    expect(appJson.ios?.bundleIdentifier).toMatch(/^[a-z0-9.-]+$/i);
    expect(appJson.ios?.buildNumber, "ios.buildNumber is required").toBeTruthy();
  });

  it("keeps the universal-link domain in step with the API host", () => {
    // An `applinks:` entry for a host we do not serve is a link that opens Safari instead
    // of the app, which is indistinguishable from the feature being broken.
    const links: string[] = appJson.ios?.associatedDomains ?? [];
    expect(links.some((l) => l.startsWith("applinks:"))).toBe(true);
    expect(links.join(" ")).toContain("pulsepay.com.ng");
  });

  it("has an EAS profile that can produce a store build", () => {
    const eas = JSON.parse(readFileSync(join(ROOT, "eas.json"), "utf8"));
    expect(eas.build?.production?.ios, "a production iOS profile is required").toBeTruthy();
    expect(eas.build?.production?.distribution).toBe("store");
    // A simulator build cannot be submitted; the production profile must not be one.
    expect(eas.build?.production?.ios?.simulator).not.toBe(true);
  });
});

describe("the iOS OTA contract", () => {
  it("records whether an iOS binary exists at all", () => {
    /*
     * `null` is a real answer, not a placeholder: while no iOS build exists there is no
     * device to orphan, so `ios.buildNumber` is a statement about the FIRST build rather
     * than a claim about an installed one.
     */
    expect(
      SHIPPED_IOS_BUILD_NUMBER === null || typeof SHIPPED_IOS_BUILD_NUMBER === "string",
    ).toBe(true);
  });

  it("app.json's buildNumber matches the shipped iOS binary once one exists", () => {
    /*
     * The iOS half of the check that `#290` failed on Android. Skipped while no iOS build
     * exists, and load-bearing from the first one: with the nativeVersion policy, a
     * buildNumber that gets ahead of a build makes every published update's runtime one that
     * no installed device has — no error, no crash, the phone simply never sees it.
     */
    if (SHIPPED_IOS_BUILD_NUMBER === null) return;
    expect(
      String(appJson.ios?.buildNumber),
      `app.json ios.buildNumber (${appJson.ios?.buildNumber}) must equal the shipped iOS ` +
        `binary (${SHIPPED_IOS_BUILD_NUMBER}). A bump ahead of a build orphans every iOS update.`,
    ).toBe(SHIPPED_IOS_BUILD_NUMBER);
  });

  it("shares one module list across both platforms, because EAS compiles one dependency set", () => {
    /*
     * Guards against the tempting wrong fix — a second, iOS-specific module list. `eas build`
     * compiles the same `package.json` for both platforms, so two lists could only ever
     * disagree by mistake, and the OTA bundle is shared anyway.
     */
    const source = readFileSync(join(ROOT, "lib", "nativeBinaryContract.ts"), "utf8");
    expect(source).not.toMatch(/MODULES_IN_IOS_BINARY|IOS_MODULES_IN_BINARY/);
  });

  it("does not let the deferred list be satisfied by an Android build alone", () => {
    /*
     * Once iOS ships, a module compiled into the Android binary but not the iOS one would
     * make a deferred entry look resolved while still crashing on iPhone. The single shared
     * list is what prevents that — this asserts the invariant the list relies on, namely
     * that a deferred module is absent from it entirely rather than per-platform.
     */
    for (const item of DEFERRED_UNTIL_NATIVE_BUILD) {
      for (const mod of item.needs) {
        expect(MODULES_IN_BINARY).not.toContain(mod);
      }
    }
  });
});
