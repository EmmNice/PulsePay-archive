import { testModeAllowed } from "../../env.js";
import type { FacialProviderName } from "../types/IFacialVerificationProvider.js";

const DEFAULT_MATCH_THRESHOLD = 0.8;

const DEFAULT_MAX_ATTEMPTS = 5;

const DEFAULT_BLOCK_MINUTES = 60;

const DEFAULT_MAX_IMAGE_BYTES = 3 * 1024 * 1024;

function env(name: string): string | undefined {
  const raw = process.env[name];
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  return trimmed === "" ? undefined : trimmed;
}

function envNumber(name: string, fallback: number): number {
  const raw = env(name);
  if (raw === undefined) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export const biometricConfig = {
  get provider(): FacialProviderName {
    const configured = env("FACIAL_VERIFICATION_PROVIDER")?.toLowerCase();
    if (configured === "mock") return "mock";
    if (configured === "9psb" || configured === "psb") return "9psb";
    return "9psb";
  },

  get matchThreshold(): number {
    const value = envNumber("FACIAL_MATCH_THRESHOLD", DEFAULT_MATCH_THRESHOLD);
    if (value <= 0 || value > 1) return DEFAULT_MATCH_THRESHOLD;
    return value;
  },

  get maxAttempts(): number {
    return Math.max(1, Math.floor(envNumber("FACIAL_MAX_ATTEMPTS", DEFAULT_MAX_ATTEMPTS)));
  },

  get blockDurationMs(): number {
    return Math.max(1, Math.floor(envNumber("FACIAL_BLOCK_MINUTES", DEFAULT_BLOCK_MINUTES))) * 60 * 1000;
  },

  get maxImageBytes(): number {
    return Math.max(1024, Math.floor(envNumber("FACIAL_MAX_IMAGE_BYTES", DEFAULT_MAX_IMAGE_BYTES)));
  },

  get storeBaseline(): boolean {
    return env("FACIAL_STORE_BASELINE")?.toLowerCase() !== "false";
  },

  get mockAllowed(): boolean {
    return testModeAllowed;
  },
} as const;
