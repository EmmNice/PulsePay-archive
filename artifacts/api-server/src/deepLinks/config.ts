/**
 * Deep-link association configuration, read from the environment on every access.
 *
 * Getters rather than captured constants, matching email/config.ts and
 * ai/config/AIConfig: tests change process.env between cases, and a module-load
 * snapshot silently ignores them.
 *
 * ## What these files are for
 *
 * app.json claims https://pulsepay.com.ng/app on both platforms — Android through
 * an intent filter with `autoVerify: true`, iOS through `associatedDomains`. Both
 * claims are one half of a handshake. The other half is a document served from the
 * domain, and until it is served the claim does not verify and the link opens a
 * browser instead of the app.
 *
 * ## Why the values are not in the repository
 *
 * Neither can be hardcoded, for different reasons.
 *
 * The Android fingerprint must be the certificate that actually signs the artifact
 * the store hands to devices. With Google Play App Signing that is Play's own
 * certificate, not the upload certificate held by whoever runs the release — so it
 * has to be read out of the Play Console. Using the upload certificate produces the
 * worst kind of bug: a sideloaded build verifies and a store build does not, so it
 * passes every test anyone runs locally.
 *
 * The Apple team id requires the Developer account.
 *
 * ## Why a malformed value counts as unconfigured
 *
 * Android caches a failed verification. Serving a fingerprint that is present but
 * wrong is therefore worse than serving nothing: it burns the cached result and the
 * fix does not take effect until the cache clears. So a value that does not parse
 * is reported as a problem and the document is withheld, rather than being passed
 * through for the verifier to reject.
 */

/**
 * The mobile application id, which is both the Android package name and the iOS
 * bundle identifier.
 *
 * Hardcoded rather than read from the environment because it must match
 * `android.package` and `ios.bundleIdentifier` in
 * artifacts/pulsepay-mobile/app.json exactly. An environment variable here would
 * let the two drift silently, and the symptom of that drift — a link that opens a
 * browser — looks identical to the files not being served at all.
 */
export const MOBILE_APPLICATION_ID = "ng.com.pulsepay.app";

/**
 * The path prefix the app claims, matching `pathPrefix: "/app"` in app.json.
 *
 * Apple's `components` syntax wants a glob, Android's intent filter matches the
 * prefix implicitly, so only iOS needs this spelled out.
 */
export const APPLE_PATH_COMPONENT = "/app/*";

/** Uppercase hex, colon-separated, 32 bytes. What the Play Console prints. */
const SHA256_FINGERPRINT = /^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/;

/** Ten uppercase alphanumerics. */
const APPLE_TEAM_ID = /^[A-Z0-9]{10}$/;

function env(name: string): string | undefined {
  const raw = process.env[name];
  if (raw === undefined) return undefined;
  // Railway values are pasted by hand, and a fingerprint copied out of the Play
  // Console arrives with whitespace around it more often than not.
  const trimmed = raw.trim();
  return trimmed === "" ? undefined : trimmed;
}

interface DeepLinkConfigShape {
  /**
   * Signing certificate fingerprints permitted to handle the claimed links.
   *
   * A list because a release can legitimately have more than one: the upload
   * certificate alongside Play's, or an old and new certificate during a key
   * rotation. Accepts comma, semicolon or whitespace separation.
   */
  readonly androidFingerprints: readonly string[];
  /** Why the Android document cannot be served, or null when it can. */
  readonly androidProblem: string | null;
  readonly androidConfigured: boolean;

  readonly appleTeamId: string | undefined;
  /** Why the Apple document cannot be served, or null when it can. */
  readonly appleProblem: string | null;
  readonly appleConfigured: boolean;
}

export const deepLinkConfig: DeepLinkConfigShape = {
  get androidFingerprints(): readonly string[] {
    const raw = env("ANDROID_APP_CERT_FINGERPRINTS");
    if (!raw) return [];
    return raw
      .split(/[,;\s]+/)
      .map((v) => v.trim().toUpperCase())
      .filter((v) => v !== "");
  },

  get androidProblem(): string | null {
    const values = deepLinkConfig.androidFingerprints;
    if (values.length === 0) {
      return "ANDROID_APP_CERT_FINGERPRINTS is not set";
    }
    const bad = values.filter((v) => !SHA256_FINGERPRINT.test(v));
    if (bad.length > 0) {
      return `ANDROID_APP_CERT_FINGERPRINTS contains ${bad.length} value(s) that are not SHA-256 fingerprints (expected 32 colon-separated hex bytes)`;
    }
    return null;
  },

  get androidConfigured(): boolean {
    return deepLinkConfig.androidProblem === null;
  },

  get appleTeamId(): string | undefined {
    return env("APPLE_APP_TEAM_ID")?.toUpperCase();
  },

  get appleProblem(): string | null {
    const value = deepLinkConfig.appleTeamId;
    if (!value) return "APPLE_APP_TEAM_ID is not set";
    if (!APPLE_TEAM_ID.test(value)) {
      return "APPLE_APP_TEAM_ID is not a Team ID (expected 10 uppercase letters or digits)";
    }
    return null;
  },

  get appleConfigured(): boolean {
    return deepLinkConfig.appleProblem === null;
  },
};

/** The Android Digital Asset Links document. */
export function buildAssetLinks(): unknown {
  return [
    {
      relation: ["delegate_permission/common.handle_all_urls"],
      target: {
        namespace: "android_app",
        package_name: MOBILE_APPLICATION_ID,
        sha256_cert_fingerprints: [...deepLinkConfig.androidFingerprints],
      },
    },
  ];
}

/** The Apple App Site Association document. */
export function buildAppleAppSiteAssociation(): unknown {
  return {
    applinks: {
      details: [
        {
          appIDs: [`${deepLinkConfig.appleTeamId}.${MOBILE_APPLICATION_ID}`],
          components: [{ "/": APPLE_PATH_COMPONENT }],
        },
      ],
    },
  };
}
