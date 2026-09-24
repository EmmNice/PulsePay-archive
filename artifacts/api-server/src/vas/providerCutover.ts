import {
  PROVIDER_HOSTS,
  declaredProviderEnvironment,
  resolveProviderHost,
  type ProviderEnvironment,
  type ProviderKey,
} from "../payment/config/providerEnvironment";
import { mayCaptureOpeningPositionAutomatically } from "./providerFloatEvidence";

export type EvidenceEnvironment = "sandbox" | "live" | "unknown";

export function isProductionEvidence(env: string | null | undefined): boolean {
  return env === "live";
}

export interface CutoverPosture {
  provider: string;
  declared: ProviderEnvironment;
  effective: EvidenceEnvironment;
  host: string | null;
  mismatched: boolean;
  productionAuthoritative: boolean;
  reason: string;
}

function isProviderKey(provider: string): provider is ProviderKey {
  return Object.prototype.hasOwnProperty.call(PROVIDER_HOSTS, provider);
}

export function cutoverPosture(
  provider: string,
  env: NodeJS.ProcessEnv = process.env,
): CutoverPosture {
  const key = String(provider ?? "").trim().toLowerCase();
  const declared = declaredProviderEnvironment(env);

  if (!isProviderKey(key)) {
    return {
      provider: key,
      declared,
      effective: "unknown",
      host: null,
      mismatched: false,
      productionAuthoritative: false,
      reason:
        `${key} has no entry in PROVIDER_HOSTS, so this deployment cannot establish which system ` +
        "would answer for it. Its environment is recorded as unknown and it is not production " +
        "evidence.",
    };
  }

  const spec = PROVIDER_HOSTS[key];
  const resolved = resolveProviderHost(key, env);

  const hostRevealsEnvironment = spec.sandbox !== spec.live;
  if (!hostRevealsEnvironment) {
    return {
      provider: key,
      declared,
      effective: "unknown",
      host: resolved.url,
      mismatched: false,
      productionAuthoritative: false,
      reason:
        `${key} serves both environments from ${resolved.url}, so the host cannot establish which one ` +
        "a figure came from. Its environment is recorded as unknown and it is not production evidence.",
    };
  }

  const hostIsLive = normaliseHost(resolved.url) === normaliseHost(spec.live);
  const hostIsSandbox = normaliseHost(resolved.url) === normaliseHost(spec.sandbox);

  if (declared === "live" && hostIsLive) {
    return {
      provider: key,
      declared,
      effective: "live",
      host: resolved.url,
      mismatched: false,
      productionAuthoritative: true,
      reason:
        `PROVIDER_ENV=live and ${key} resolves to ${resolved.url}, the live host. Figures read from ` +
        "it are production evidence.",
    };
  }

  if (declared === "live" && !hostIsLive) {
    return {
      provider: key,
      declared,
      effective: "sandbox",
      host: resolved.url,
      mismatched: true,
      productionAuthoritative: false,
      reason:
        `PROVIDER_ENV=live but ${key} resolves to ${resolved.url}, which is not the live host ` +
        `(${spec.live}). Whatever that host reports describes a test system, so it is recorded as ` +
        `sandbox evidence regardless of the declaration. Fix ${spec.envVar} before capturing any ` +
        "production position.",
    };
  }

  if (hostIsLive) {
    return {
      provider: key,
      declared,
      effective: "unknown",
      host: resolved.url,
      mismatched: false,
      productionAuthoritative: false,
      reason:
        `${key} resolves to the LIVE host ${resolved.url} but PROVIDER_ENV is "${declared}". The ` +
        "figure is real production data from a deployment that has not declared itself, so it is " +
        "recorded as unknown rather than silently promoted to production evidence. Set " +
        "PROVIDER_ENV=live to make the transition explicit.",
    };
  }

  return {
    provider: key,
    declared,
    effective: hostIsSandbox ? "sandbox" : "unknown",
    host: resolved.url,
    mismatched: false,
    productionAuthoritative: false,
    reason: hostIsSandbox
      ? `${key} resolves to the sandbox host ${resolved.url}. Figures read from it are test data and ` +
        "are never production evidence."
      : `${key} resolves to ${resolved.url}, which is neither the documented sandbox nor the live ` +
        "host, so the environment cannot be established. Recorded as unknown.",
  };
}

function normaliseHost(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return String(url ?? "").trim().toLowerCase().replace(/\/+$/, "");
  }
}

export interface OpeningCaptureEligibility {
  eligible: boolean;
  posture: CutoverPosture;
  reason: string;
  blockedBy: "NONE" | "NO_PROVIDER_EVIDENCE" | "NOT_PRODUCTION";
}

export function openingCaptureEligibility(
  provider: string,
  env: NodeJS.ProcessEnv = process.env,
): OpeningCaptureEligibility {
  const posture = cutoverPosture(provider, env);

  const evidence = mayCaptureOpeningPositionAutomatically(provider);
  if (!evidence.allowed) {
    return {
      eligible: false,
      posture,
      reason: evidence.reason,
      blockedBy: "NO_PROVIDER_EVIDENCE",
    };
  }

  if (!posture.productionAuthoritative) {
    return {
      eligible: false,
      posture,
      reason:
        "No production opening position will be captured: " +
        posture.reason +
        " A sandbox or unattributed balance is never used as the production opening position.",
      blockedBy: "NOT_PRODUCTION",
    };
  }

  return {
    eligible: true,
    posture,
    reason: `${provider} reports its own balance and this deployment is unambiguously production. ` + posture.reason,
    blockedBy: "NONE",
  };
}
