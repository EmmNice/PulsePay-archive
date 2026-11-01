import type { ConfigContext, ExpoConfig } from "expo/config";

/**
 * Dynamic layer over app.json, for the iOS `aps-environment` entitlement.
 *
 * expo-notifications writes the entitlement from its `mode` prop (default `development`), and
 * App Store upload rejects `development`. Apple takes the APNs environment from the provisioning
 * profile: development profiles use `development`; distribution profiles, including ad-hoc
 * (`preview`), need `production`. A local `expo run:ios` sets no EAS_BUILD_PROFILE and uses a
 * development profile, so the unset default is `development`.
 */

/** Profiles whose builds are signed with a development provisioning profile. */
const DEVELOPMENT_PROFILES = new Set(["development", "ios-simulator"]);

export type ApsEnvironment = "development" | "production";

/**
 * The entitlement value for a build profile.
 *
 * Pure and exported so it can be tested against the profile names in eas.json.
 */
export function apsEnvironmentFor(profile: string | undefined): ApsEnvironment {
  if (!profile) return "development";
  return DEVELOPMENT_PROFILES.has(profile) ? "development" : "production";
}

type Plugins = NonNullable<ExpoConfig["plugins"]>;

/**
 * Merge the computed `mode` into the expo-notifications plugin entry.
 *
 * Throws when the plugin is absent, since a silent no-op would leave the entitlement at
 * `development` and only show up as a rejected upload or missing push.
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
    // `mode` last so it overrides any value set in app.json.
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
   * Logged only during an EAS build. Expo resolves this config several times per command, so
   * logging always would repeat on every local `expo start`.
   */
  if (profile) {
    console.log(`[app.config] EAS_BUILD_PROFILE=${profile} → aps-environment=${mode}`);
  }

  return {
    ...config,
    // Required by ExpoConfig; always present in app.json.
    name: config.name!,
    slug: config.slug!,
    plugins: withNotificationMode(config.plugins, mode),
  };
};
