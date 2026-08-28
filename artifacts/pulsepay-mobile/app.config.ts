import type { ConfigContext, ExpoConfig } from "expo/config";

/**
 * Dynamic layer over app.json.
 *
 * app.json remains the static base and holds everything that does not vary. This file
 * exists for one value that cannot be static: the iOS `aps-environment` entitlement.
 *
 * ## Why aps-environment cannot live in app.json
 *
 * The `expo-notifications` config plugin writes the entitlement from its `mode` prop
 * and defaults it to `development`. app.json is one file with one value, so a single
 * `mode` there is either wrong for development builds or wrong for store builds. It was
 * left at the default until now, which meant a TestFlight or App Store upload carried
 * `aps-environment: development` — and Apple's upload validation rejects that outright.
 *
 * ## The mapping, and the part that is easy to get wrong
 *
 * Apple derives the effective APNs environment from the PROVISIONING PROFILE, and the
 * profile types split like this:
 *
 *   Development profile  → sandbox APNs  → entitlement must say `development`
 *   Distribution profile → production APNs → entitlement must say `production`
 *
 * The trap is that **ad-hoc is a distribution profile.** So `preview`, which builds
 * ad-hoc for internal testers, needs `production` exactly as the store build does —
 * not `development`, even though it is not a store release. Treating "not production
 * profile" as "development" is the natural reading and it is wrong for two of the four
 * profiles.
 *
 * Only builds signed with a development profile get `development`: the `development`
 * profile itself, and `ios-simulator`, where the value is inert because a simulator is
 * never issued a push token at all.
 *
 * A local `expo run:ios` sets no EAS_BUILD_PROFILE and uses a development provisioning
 * profile, so the unset default is `development`. That is the safe direction: a
 * development entitlement on a distribution build fails loudly at upload, whereas a
 * production entitlement on a local debug build fails quietly at runtime with tokens
 * that no sandbox will accept.
 */

/** Profiles whose builds are signed with a DEVELOPMENT provisioning profile. */
const DEVELOPMENT_PROFILES = new Set(["development", "ios-simulator"]);

export type ApsEnvironment = "development" | "production";

/**
 * The entitlement value for a build profile.
 *
 * Exported and pure so it can be tested against the profile names in eas.json — a
 * profile added there and forgotten here would silently take the default.
 */
export function apsEnvironmentFor(profile: string | undefined): ApsEnvironment {
  if (!profile) return "development";
  return DEVELOPMENT_PROFILES.has(profile) ? "development" : "production";
}

type Plugins = NonNullable<ExpoConfig["plugins"]>;

/**
 * Merge the computed `mode` into the expo-notifications plugin entry.
 *
 * Throws when the plugin is absent rather than appending it or returning the list
 * unchanged. A silent no-op here is the whole failure this file exists to prevent: the
 * build would succeed, the entitlement would quietly stay `development`, and it would
 * only surface as a rejected App Store upload or as push that never arrives.
 */
export function withNotificationMode(
  plugins: ExpoConfig["plugins"],
  mode: ApsEnvironment,
): Plugins {
  if (!plugins) {
    throw new Error(
      "app.json declares no plugins, so expo-notifications cannot be configured. " +
        "aps-environment would silently default to development.",
    );
  }

  let patched = false;

  const next = plugins.map((entry) => {
    const name = Array.isArray(entry) ? entry[0] : entry;
    if (name !== "expo-notifications") return entry;

    patched = true;
    const props =
      Array.isArray(entry) && entry.length > 1 && typeof entry[1] === "object"
        ? (entry[1] as Record<string, unknown>)
        : {};
    // `mode` last so it wins over anything set statically — app.json should not be
    // able to pin an entitlement this file is responsible for.
    return ["expo-notifications", { ...props, mode }] as Plugins[number];
  });

  if (!patched) {
    throw new Error(
      "The expo-notifications plugin is not listed in app.json, so aps-environment " +
        "cannot be set. Add it, or remove this file if push has been dropped.",
    );
  }

  return next as Plugins;
}

export default ({ config }: ConfigContext): ExpoConfig => {
  const profile = process.env.EAS_BUILD_PROFILE;
  const mode = apsEnvironmentFor(profile);

  /*
   * Printed only during an EAS build, which is the one place it is signal rather than
   * noise: a wrong entitlement is otherwise invisible until Apple rejects the upload,
   * by which point the build minutes are already spent. Expo resolves this config
   * several times per command, so logging unconditionally would print five identical
   * lines on every local `expo start`.
   */
  if (profile) {
    console.log(`[app.config] EAS_BUILD_PROFILE=${profile} → aps-environment=${mode}`);
  }

  return {
    ...config,
    // `name` and `slug` are required by the ExpoConfig type but always come from
    // app.json; asserting them keeps the spread type-safe without restating them.
    name: config.name!,
    slug: config.slug!,
    plugins: withNotificationMode(config.plugins, mode),
  };
};
