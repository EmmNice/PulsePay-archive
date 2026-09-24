export const MOBILE_APPLICATION_ID = "ng.com.pulsepay.app";

export const APPLE_PATH_COMPONENT = "/app/*";

const SHA256_FINGERPRINT = /^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/;

const APPLE_TEAM_ID = /^[A-Z0-9]{10}$/;

function env(name: string): string | undefined {
  const raw = process.env[name];
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  return trimmed === "" ? undefined : trimmed;
}

interface DeepLinkConfigShape {
  readonly androidFingerprints: readonly string[];
  readonly androidProblem: string | null;
  readonly androidConfigured: boolean;

  readonly appleTeamId: string | undefined;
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
