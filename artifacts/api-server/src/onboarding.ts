/**
 * Staged onboarding after contact verification.
 *
 * 9PSB `open_wallet` requires date of birth, gender and address, so they are
 * collected before the dashboard rather than failing at account generation.
 *
 * Step order is enforced server-side: each handler checks the customer's recorded
 * step, so a client cannot skip or reorder steps.
 */
import type { Express } from "express";
import { and, eq } from "drizzle-orm";
import { users, virtualAccounts, VIRTUAL_ACCOUNT_PROVIDER_PSB } from "@workspace/db";
import { isNigerianState, isLgaOfState, lgasForState, formatNigerianAddress } from "@workspace/nigeria";
import { validateStreet, checkProvisioningReadiness } from "@workspace/onboarding-profile";
import { db } from "./db.js";
import { toSafeUser } from "./safeUser.js";
import {
  dateOfBirthWritePatch,
  describeDateOfBirthProblem,
  readDateOfBirth,
  resolveDateOfBirth,
} from "./userDateOfBirth.js";
import { logSecurityEvent, getClientIp } from "./securityTelemetry.js";
import { normalizeGenderLabel } from "./psb-format.js";
import { phoneVerificationEnforced } from "./contactVerification.js";
import { internalError } from "./http-errors";
import { welcomeEmailHtml, WELCOME_EMAIL_SUBJECT } from "./email";
import { enqueueEmail } from "./email/outbox.js";
import * as cardKycSync from "./cards/kycSync.js";
import { isValidNigerianPostcode } from "@workspace/kyc-tier2";

/** The onboarding stages in order. A customer's position is an index into this. */
export const ONBOARDING_STEPS = ["ACCOUNT", "VERIFY", "PROFILE", "COMPLETE"] as const;
export type OnboardingStep = (typeof ONBOARDING_STEPS)[number];

/**
 * Maps the old PERSONAL and ADDRESS steps, which may still be stored on a row, to PROFILE.
 * Without this, `stepIndex` would send those customers back to stage one. The database
 * is also backfilled (see migrateOnboardingSteps), but the code does not rely on it.
 */
const LEGACY_STEP_ALIASES: Record<string, OnboardingStep> = {
  PERSONAL: "PROFILE",
  ADDRESS: "PROFILE",
};

/** Normalise any stored step value, current or legacy, to a current one. */
export function normaliseStep(step: string | null | undefined): OnboardingStep {
  const raw = step ?? "ACCOUNT";
  if ((ONBOARDING_STEPS as readonly string[]).includes(raw)) return raw as OnboardingStep;
  return LEGACY_STEP_ALIASES[raw] ?? "ACCOUNT";
}

export function stepIndex(step: string | null | undefined): number {
  return ONBOARDING_STEPS.indexOf(normaliseStep(step));
}

/** True when the customer has finished onboarding and may use the product. */
export function onboardingComplete(step: string | null | undefined): boolean {
  return step === "COMPLETE";
}

/**
 * The only API prefixes a customer may reach before finishing registration.
 *
 * The server enforces this, since hiding screens in the app does not stop API calls.
 * Admin routes carry their own, stricter authorisation.
 */
export const OPEN_BEFORE_ONBOARDING_PREFIXES = [
  "/api/auth/",
  "/api/onboarding/",
  "/api/support/",
  "/api/push/",
  "/api/admin/",
] as const;

export interface OnboardingGateUser {
  onboardingStep?: string | null;
  isAdmin?: boolean | null;
  isSuperAdmin?: boolean | null;
}

/**
 * Whether an authenticated request must be refused because registration is unfinished.
 *
 * A user with no `onboardingStep` is not blocked: the column is NOT NULL with a default,
 * so only test doubles lack it. Staff accounts are never gated.
 */
export function onboardingGateBlocks(user: OnboardingGateUser | null | undefined, path: string): boolean {
  if (!user) return false;
  if (user.isAdmin || user.isSuperAdmin) return false;
  if (typeof user.onboardingStep !== "string") return false;
  if (onboardingComplete(normaliseStep(user.onboardingStep))) return false;
  const bare = String(path ?? "").split("?")[0];
  return !OPEN_BEFORE_ONBOARDING_PREFIXES.some((prefix) => bare.startsWith(prefix));
}

/** The refusal body. `onboardingStep` lets the app send the customer back to where they stopped. */
export function onboardingIncompleteBody(step: string | null | undefined) {
  return {
    code: "ONBOARDING_INCOMPLETE",
    onboardingStep: normaliseStep(step),
    message: "Finish setting up your account to continue.",
  };
}

/**
 * A date of birth that is plausibly a living adult's.
 *
 * 9PSB accepts a well-formed impossible DOB, so obvious typos are caught here.
 * Customers must be at least 18.
 */
export function validateDateOfBirth(input: unknown): { ok: true; value: string } | { ok: false; message: string } {
  const raw = String(input ?? "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    return { ok: false, message: "Enter your date of birth as YYYY-MM-DD." };
  }
  const date = new Date(`${raw}T00:00:00Z`);
  if (Number.isNaN(date.getTime()) || raw !== date.toISOString().slice(0, 10)) {
    return { ok: false, message: "That date does not exist." };
  }
  const now = new Date();
  // Age in whole calendar years, so a birthday later this year is not counted.
  let age = now.getUTCFullYear() - date.getUTCFullYear();
  const beforeBirthday =
    now.getUTCMonth() < date.getUTCMonth() ||
    (now.getUTCMonth() === date.getUTCMonth() && now.getUTCDate() < date.getUTCDate());
  if (beforeBirthday) age -= 1;

  if (age < 18) return { ok: false, message: "You must be at least 18 to open a PulsePay account." };
  if (age > 120) return { ok: false, message: "Please check your date of birth." };
  return { ok: true, value: raw };
}

export interface OnboardingStatus {
  step: OnboardingStep;
  complete: boolean;
  /** Human-readable list of what is still outstanding, in order. */
  missing: string[];
  contact: {
    emailVerified: boolean;
    phoneVerified: boolean;
    /** False when SMS has no provider; the step is shown but not blocking. */
    phoneRequired: boolean;
    maskedPhone: string | null;
  };
  personal: { dateOfBirth: string | null; gender: string | null; source: string | null };
  address: {
    street: string | null;
    city: string | null;
    state: string | null;
    lga: string | null;
    /** Required by the USD card issuer only. Null for customers who onboarded before it was asked. */
    postalCode: string | null;
  };
  /** KYC and account provisioning state, so one request covers the whole journey. */
  account: {
    kycTier: number;
    bvnVerified: boolean;
    ninVerified: boolean;
    identityStatus: string | null;
    kycStatus: string | null;
    kycRejectionReason: string | null;
    /** True once a 9PSB NUBAN exists. */
    provisioned: boolean;
    provisioningError: string | null;
    /** What the customer should be shown next, as a single verb. */
    nextAction:
      | "COMPLETE_ONBOARDING"
      | "GENERATE_ACCOUNT"
      | "VERIFY_IDENTITY"
      | "RETRY_PROVISIONING"
      | "NOTHING";
  };
}

/**
 * Whether this account was opened by the current provider, judged only by the stored `provider` column.
 *
 * Bank name is not a reliable signal. Accounts left from the retired provider (Monnify, via Wema)
 * were shared collection accounts that this platform no longer collects from, so they are treated
 * as no account and the customer is offered a 9PSB wallet instead.
 */
export function isCurrentProviderAccount(
  account: { provider?: string | null } | null | undefined,
): boolean {
  if (!account) return false;
  return account.provider === VIRTUAL_ACCOUNT_PROVIDER_PSB;
}

export function buildOnboardingStatus(
  user: any,
  /**
   * The customer's active virtual-account row, when the caller has it.
   *
   * `undefined` means "not looked up" and falls back to the legacy reference check;
   * `null` means "looked up, and there is none".
   */
  virtualAccount?: { provider?: string | null } | null,
): OnboardingStatus {
  const step = (user.onboardingStep ?? "ACCOUNT") as OnboardingStep;
  const phoneRequired = phoneVerificationEnforced();
  const emailVerified = !!user.isVerified;
  const phoneVerified = !!user.phoneVerified;

  /*
   * A DOB that reads as missing sends the customer to the onboarding form, so log the
   * two failures that are not the customer's fault: `unknown` (the caller's row did not
   * select the DOB columns) and `unreadable` (KYC_ENCRYPTION_KEY changed).
   */
  const dobResolution = resolveDateOfBirth(user);
  const dateOfBirth = dobResolution.status === "resolved" ? dobResolution.value : null;
  if (dobResolution.status === "unknown" || dobResolution.status === "unreadable") {
    logSecurityEvent(
      dobResolution.status === "unknown"
        ? "pii_date_of_birth_not_projected"
        : "pii_date_of_birth_undecryptable",
      {
        userId: user?.id ?? undefined,
        severity: dobResolution.status === "unknown" ? "medium" : "high",
        details: describeDateOfBirthProblem(dobResolution, "buildOnboardingStatus") ?? undefined,
      },
    );
  }

  /*
   * Lists what is required to progress, not everything absent. Customers backfilled to
   * COMPLETE may have no DOB or address and must not be nagged about it. The raw values
   * remain on `personal` and `address`.
   */
  const missing: string[] = [];
  if (!onboardingComplete(step)) {
    if (!emailVerified) missing.push("Verify your email address");
    if (phoneRequired && !phoneVerified) missing.push("Verify your phone number");
    if (!dateOfBirth || !user.gender) missing.push("Add your date of birth and gender");
    if (!user.streetAddress || !user.state || !user.lga) missing.push("Add your residential address");
  }

  /*
   * `wallet_account_reference` is also set for customers of the retired provider, so it
   * does not prove a usable account. Judge on the account row when the caller supplies it;
   * otherwise fall back to the reference so this works without a database read.
   */
  const provisioned =
    virtualAccount !== undefined
      ? isCurrentProviderAccount(virtualAccount)
      : !!user.walletAccountReference;
  const kycTier = user.kycTier ?? 0;

  /*
   * Checks only the PROFILE fields the onboarding form can fix, so the dashboard offers
   * that form instead of a retry that would fail the same way. Absent properties are not
   * treated as missing values, because some callers pass narrowly selected rows. The full
   * check runs at the provisioning boundary.
   */
  const readiness = checkProvisioningReadiness(
    {
      dateOfBirth,
      gender: user.gender,
      address: user.address,
      placeOfBirth: user.placeOfBirth,
    },
    { only: 'fixableInOnboarding' },
  );

  let nextAction: OnboardingStatus["account"]["nextAction"] = "NOTHING";
  if (!onboardingComplete(step)) nextAction = "COMPLETE_ONBOARDING";
  else if (provisioned) nextAction = "NOTHING";
  /*
   * Missing data outranks retry and generate, which cannot succeed without it. The
   * onboarding form is where these fields are edited, even when the step is COMPLETE.
   */
  else if (!readiness.ready && kycTier >= 1) nextAction = "COMPLETE_ONBOARDING";
  else if (user.walletProvisioningError && kycTier >= 1) nextAction = "RETRY_PROVISIONING";
  else if (kycTier >= 1) nextAction = "GENERATE_ACCOUNT";
  else nextAction = "VERIFY_IDENTITY";

  /*
   * For a verified customer who still cannot be provisioned, name the gaps. This is the
   * one case after COMPLETE where they are actionable.
   */
  if (onboardingComplete(step) && !provisioned && kycTier >= 1) {
    for (const gap of readiness.missing) missing.push(gap.customerMessage);
  }

  return {
    step,
    complete: onboardingComplete(step),
    missing,
    contact: {
      emailVerified,
      phoneVerified,
      phoneRequired,
      maskedPhone: user.phone ? String(user.phone).replace(/^(\d{3})\d+(\d{4})$/, "$1•••$2") : null,
    },
    personal: {
      dateOfBirth,
      gender: user.gender ?? null,
      source: user.dateOfBirthSource ?? null,
    },
    address: {
      street: user.streetAddress ?? null,
      city: user.city ?? null,
      state: user.state ?? null,
      lga: user.lga ?? null,
      // Returned so the screen can prefill it and tell "not asked yet" from "blank".
      postalCode: user.postalCode ?? null,
    },
    account: {
      kycTier,
      bvnVerified: !!user.bvnVerified,
      ninVerified: !!user.ninVerified,
      identityStatus: user.identityStatus ?? null,
      kycStatus: user.kycStatus ?? null,
      kycRejectionReason: user.kycRejectionReason ?? null,
      provisioned,
      provisioningError: user.walletProvisioningError ?? null,
      nextAction,
    },
  };
}

export function registerOnboardingRoutes(app: Express, isAuthenticated: any, getUserId: (req: any) => string) {
  /** GET /api/onboarding/status: where the customer is and what is next, covering signup and account generation. */
  app.get("/api/onboarding/status", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const [user] = await db.select().from(users).where(eq(users.id, userId));
      if (!user) { res.status(404).json({ message: "Account not found" }); return; }

      // Pass the account row so `provisioned` reflects a current-provider account, not just the reference.
      const [account] = await db
        .select({ provider: virtualAccounts.provider })
        .from(virtualAccounts)
        .where(and(eq(virtualAccounts.userId, userId), eq(virtualAccounts.isActive, true)));

      res.json(buildOnboardingStatus(user, account ?? null));
    } catch (e: any) {
      internalError(res, e, "Could not load onboarding status");
    }
  });

  /** GET /api/onboarding/states: the state list and, optionally, one state's LGAs. */
  app.get("/api/onboarding/states", async (req: any, res) => {
    const state = typeof req.query.state === "string" ? req.query.state : null;
    res.json({
      states: (await import("@workspace/nigeria")).NIGERIA_STATES,
      ...(state ? { lgas: lgasForState(state) } : {}),
    });
  });

  /**
   * POST /api/onboarding/profile: date of birth, gender and residential address.
   *
   * Replaces the separate `/personal` and `/address` steps, which remain as forwarders below.
   * Nigeria is assumed. State and LGA are validated as a pair, because some LGA names repeat
   * across states and a dependent dropdown can leave a stale LGA.
   */
  app.post("/api/onboarding/profile", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const [user] = await db.select().from(users).where(eq(users.id, userId));
      if (!user) { res.status(404).json({ message: "Account not found" }); return; }

      /*
       * Read before the write, because the welcome email fires on the transition into
       * COMPLETE. This endpoint is also the profile editor, so the step after the update
       * is always COMPLETE.
       */
      const priorStep = normaliseStep(user.onboardingStep);

      // Both contacts must be verified first.
      if (stepIndex(user.onboardingStep) < stepIndex("PROFILE")) {
        res.status(409).json({
          code: "VERIFY_CONTACTS_FIRST",
          message: "Verify your email address and phone number before continuing.",
          onboardingStep: normaliseStep(user.onboardingStep),
        });
        return;
      }

      const dob = validateDateOfBirth(req.body?.dateOfBirth);
      if (!dob.ok) { res.status(400).json({ code: "DOB_INVALID", message: dob.message }); return; }

      const gender = normalizeGenderLabel(req.body?.gender);
      if (!gender) {
        res.status(400).json({
          code: "GENDER_INVALID",
          message: "Select your gender as it appears on your BVN record.",
        });
        return;
      }

      const street = String(req.body?.street ?? req.body?.address ?? "").trim();
      // City is optional; the LGA already identifies the locality.
      const city = String(req.body?.city ?? "").trim();
      const state = String(req.body?.state ?? "").trim();
      const lga = String(req.body?.lga ?? "").trim();
      /*
       * Postcode is optional here. 9PSB does not need it; the USD card issuer does, and the
       * card flow sends customers back to this screen to add it. Length-capped because it is
       * stored and forwarded to a provider.
       */
      const postalCode = String(req.body?.postalCode ?? req.body?.postal_code ?? "").trim().slice(0, 20);

      // Same rule as the card screen (/api/cards/postal-code). The card issuer rejects anything else.
      if (postalCode && !isValidNigerianPostcode(postalCode)) {
        res.status(400).json({ code: "POSTAL_CODE_INVALID", message: "A Nigerian postcode is 6 digits, like 100001." });
        return;
      }
      // Street message comes from the shared validator so server and clients agree.
      const streetProblem = validateStreet(street);
      if (streetProblem) {
        res.status(400).json({ code: "ADDRESS_INVALID", message: streetProblem });
        return;
      }
      if (!isNigerianState(state)) {
        res.status(400).json({ code: "STATE_INVALID", message: "Select a valid state." });
        return;
      }
      if (!isLgaOfState(state, lga)) {
        res.status(400).json({
          code: "LGA_INVALID",
          message: `Select a Local Government Area in ${state}.`,
        });
        return;
      }

      // A BVN-sourced DOB is authoritative; a typed one would break later BVN matches.
      const keepVerifiedDob = user.dateOfBirthSource === "BVN" && !!readDateOfBirth(user);

      // The composed line is what 9PSB takes and what provisionPsbWallet reads. Structured columns are the source of truth.
      const composed = formatNigerianAddress({ street, city, lga, state });

      // One write for both halves, so DOB and address cannot be saved separately.
      const [updated] = await db.update(users).set({
        // Encrypted, with the legacy plaintext column nulled (see dateOfBirthWritePatch).
        ...(keepVerifiedDob ? {} : { ...dateOfBirthWritePatch(dob.value), dateOfBirthSource: "SELF" }),
        gender,
        streetAddress: street,
        city: city || null,
        state,
        lga,
        // Only written when supplied, so an unrelated edit cannot blank an earlier postcode.
        ...(postalCode ? { postalCode, postalCodeSource: "USER_ENTERED" } : {}),
        address: composed,
        onboardingStep: "COMPLETE",
        updatedAt: new Date(),
      }).where(eq(users.id, userId)).returning();

      logSecurityEvent("onboarding_step_completed", {
        userId, ipAddress: getClientIp(req), endpoint: "/api/onboarding/profile",
        details: keepVerifiedDob
          ? "Profile saved; onboarding complete; BVN date of birth preserved"
          : "Profile saved; onboarding complete",
      });

      /*
       * A save here may supply the postcode a failed card KYC sync was waiting for, so queue every
       * approved tier and pull any waiting retry forward instead of leaving it on backoff.
       * Fire-and-forget so it cannot fail the save.
       */
      void cardKycSync
        .enqueueAllApprovedTiers(userId, "profile_saved")
        .catch(() => {})
        .finally(() => cardKycSync.retryCardKycNow(userId, "profile saved").catch(() => {}));

      /*
       * The welcome email is sent only on the transition into COMPLETE. The dedupe key covers
       * concurrent submits that both read PROFILE; it does not replace the transition check,
       * because delivered outbox rows are pruned after 30 days.
       */
      if (updated?.email && priorStep !== "COMPLETE") {
        enqueueEmail({
          dedupeKey: `welcome:${userId}`,
          category: "welcome",
          userId,
          to: updated.email,
          subject: WELCOME_EMAIL_SUBJECT,
          html: welcomeEmailHtml(updated.firstName || "there"),
        });
      }

      res.json({
        success: true,
        onboardingStep: "COMPLETE",
        dateOfBirthFromBvn: keepVerifiedDob,
        user: toSafeUser(updated as any),
      });
    } catch (e: any) {
      internalError(res, e, "Could not save your details");
    }
  });

  /*
   * Legacy `/personal` and `/address` endpoints, kept so cached clients do not get a 404.
   * They answer 409 rather than accept half a profile.
   */
  for (const legacy of ["personal", "address"] as const) {
    app.post(`/api/onboarding/${legacy}`, isAuthenticated, async (_req: any, res) => {
      res.status(409).json({
        code: "ONBOARDING_STEPS_MERGED",
        message:
          "Personal and residential details are now saved together. Please reload the app and try again.",
        endpoint: "/api/onboarding/profile",
      });
    });
  }
}
