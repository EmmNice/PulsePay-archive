/**
 * SANDBOX OR PRODUCTION — resolved once, recorded on every financial row.
 * ═════════════════════════════════════════════════════════════════════════════════════
 *
 * Pure. No database, no network, no imports that touch either — so the same function that decides
 * whether a balance may become a production opening position can be exercised exhaustively in a test
 * by passing an env object. The DB half lives in `openingPosition.ts`; keeping them apart is also what
 * stops a cycle with `migrate_vas_prepaid.ts`, which needs this to stamp its rows.
 *
 * ## The question this answers
 *
 * "Is the figure this deployment just read from the provider admissible as PRODUCTION financial
 * evidence?" Not "is it a number", not "did the call succeed" — admissible. A sandbox balance is a
 * perfectly valid number that would be a fabrication if entered as a production opening position, and
 * the two are indistinguishable by the time they are a `bigint` in a row.
 *
 * ## Why BOTH the declaration and the host must agree
 *
 * `PROVIDER_ENV` is what the operator SAYS this deployment is. The resolved host is what it is actually
 * talking to. Either one alone is insufficient:
 *
 *   · declared `live`, sandbox host  → a misconfiguration. `assertProviderUsable` already refuses
 *     calls in this state; here it means the answer came from a test system, so it is `sandbox`
 *     evidence no matter what the declaration claims. The host wins, because the host is what replied.
 *   · declared `sandbox`, live host  → genuinely production data, from a deployment that has NOT
 *     declared itself. Deliberately `unknown` rather than `live`. The transition to production has to
 *     be a stated act, and accepting this case would make it possible to acquire a production opening
 *     position by accident — which is the thing the declaration exists to prevent. The operator sets
 *     `PROVIDER_ENV=live` and the same balance becomes admissible immediately.
 *
 * So `live` requires agreement, and every disagreement degrades to something that cannot anchor
 * production. There is no path where a contradiction resolves in favour of capturing money.
 */
import {
  PROVIDER_HOSTS,
  declaredProviderEnvironment,
  resolveProviderHost,
  type ProviderEnvironment,
  type ProviderKey,
} from "../payment/config/providerEnvironment";
import { mayCaptureOpeningPositionAutomatically } from "./providerFloatEvidence";

/**
 * The environment a stored financial row belongs to.
 *
 * `unknown` is a first-class value, not an error case: rows written before environments were recorded
 * have one, and so does any deployment whose declaration and host disagree. It is never treated as
 * production evidence.
 */
export type EvidenceEnvironment = "sandbox" | "live" | "unknown";

/** Is this environment admissible as production financial evidence? Only one value is. */
export function isProductionEvidence(env: string | null | undefined): boolean {
  return env === "live";
}

export interface CutoverPosture {
  provider: string;
  /** What `PROVIDER_ENV` claims. */
  declared: ProviderEnvironment;
  /** What the host actually is, and therefore what any figure read from it describes. */
  effective: EvidenceEnvironment;
  /** The URL that would answer, so the verdict can be checked against reality. */
  host: string | null;
  /** True when `PROVIDER_ENV=live` is being served by a sandbox host — a refusable misconfiguration. */
  mismatched: boolean;
  /** True only when the declaration and the host agree on `live`. */
  productionAuthoritative: boolean;
  reason: string;
}

function isProviderKey(provider: string): provider is ProviderKey {
  return Object.prototype.hasOwnProperty.call(PROVIDER_HOSTS, provider);
}

/**
 * Resolve the cutover posture for a provider.
 *
 * Never throws and makes no assertion it cannot support. A provider with no host table entry — 9PSB,
 * whose base URL is configured elsewhere — returns `unknown`, because this function has no basis for a
 * verdict and guessing would defeat the point.
 */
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

  /*
   * Whether the HOST reveals the environment at all. Flutterwave serves both from one host and is
   * distinguished by which secret key is presented, so a URL comparison cannot answer for it — the
   * same exclusion `resolveProviderHost` makes for mismatch detection, for the same reason. Excluded
   * explicitly so reading this tells you why, rather than a URL test silently returning `sandbox` for
   * a live Flutterwave account.
   */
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
    /*
     * The declaration says production, the host says otherwise. The host decides what the figure
     * DESCRIBES, so this is sandbox evidence — and it is also a configuration that
     * `assertProviderUsable` refuses outright, which is where the operator will meet it.
     */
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
    /*
     * Real production data from a deployment that has not declared itself live. Refused as an ANCHOR
     * and labelled `unknown` — see the module docblock. The fix is one environment variable, and
     * saying so here is more useful than silently accepting it.
     */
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

/** Compare hosts ignoring scheme case, trailing slashes and a leading `www.`. */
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
  /** The single blocking reason, or the justification when eligible. */
  reason: string;
  /**
   * Which gate refused, so the caller can report a config problem differently from a provider that
   * structurally cannot be reconciled.
   */
  blockedBy: "NONE" | "NO_PROVIDER_EVIDENCE" | "NOT_PRODUCTION";
}

/**
 * May an opening position be captured automatically from this provider, in this deployment, right now?
 *
 * Two independent gates, checked in this order because they fail for different reasons and the first
 * is permanent while the second is a configuration state:
 *
 *   1. Does the provider report its own float balance at all? (`providerFloatEvidence`.) 9PSB and the
 *      card issuer do not, so no environment makes them capturable and the answer never changes with
 *      configuration.
 *   2. Is this deployment unambiguously production? A sandbox balance is a real number and an
 *      inadmissible opening position.
 *
 * The balance call succeeding is the caller's third gate — this function cannot see it.
 */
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
