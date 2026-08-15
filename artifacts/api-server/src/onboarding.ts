/**
 * Staged onboarding after contact verification.
 *
 * ## Why these steps exist at all
 *
 * Registration used to end at "account created", and the customer landed on the
 * dashboard. But 9PSB `open_wallet` requires a date of birth, a gender and an
 * address, so the first thing a customer tried to do — generate their account —
 * was also the first thing that failed, with a provider error nobody could act
 * on. `provisionPsbWallet` even has a dedicated `GENDER_REQUIRED` error because
 * the field was missing for every single customer.
 *
 * Collecting them before the dashboard is not extra friction; it is moving a
 * guaranteed failure earlier, to the one moment the customer is expecting to fill
 * in a form.
 *
 * ## The ordering is enforced here, not in the browser
 *
 * A client can post these in any order or skip one. Each handler checks the
 * customer's recorded step, so address cannot be submitted before personal
 * details, and neither can be submitted before contacts are verified.
 */
import type { Express } from "express";
import { eq } from "drizzle-orm";
import { users } from "@workspace/db";
import { isNigerianState, isLgaOfState, lgasForState, formatNigerianAddress } from "@workspace/nigeria";
import { db } from "./db.js";
import { toSafeUser } from "./safeUser.js";
import { logSecurityEvent, getClientIp } from "./securityTelemetry.js";
import { normalizeGenderLabel } from "./psb-format.js";
import { phoneVerificationEnforced } from "./contactVerification.js";

/** In order. A customer's position is an index into this. */
export const ONBOARDING_STEPS = ["ACCOUNT", "VERIFY", "PERSONAL", "ADDRESS", "COMPLETE"] as const;
export type OnboardingStep = (typeof ONBOARDING_STEPS)[number];

export function stepIndex(step: string | null | undefined): number {
  const i = ONBOARDING_STEPS.indexOf((step ?? "ACCOUNT") as OnboardingStep);
  return i === -1 ? 0 : i;
}

/** True when the customer has finished onboarding and may use the product. */
export function onboardingComplete(step: string | null | undefined): boolean {
  return step === "COMPLETE";
}

/**
 * A date of birth that is plausibly a living adult's.
 *
 * 9PSB rejects a mismatched DOB against the BVN record, but it will happily
 * accept a well-formed impossible one, so the obvious typos are caught here
 * rather than surfacing as an opaque provider decline. 18 is the floor because
 * the product cannot open an account for a minor.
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
  // Age in whole years, computed from the calendar rather than from a day count,
  // so a birthday later this year is not counted.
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
    /** False when SMS has no provider — the step is shown but not blocking. */
    phoneRequired: boolean;
    maskedPhone: string | null;
  };
  personal: { dateOfBirth: string | null; gender: string | null; source: string | null };
  address: { street: string | null; city: string | null; state: string | null; lga: string | null };
  /**
   * KYC and account provisioning, so one request answers "what do I have to do
   * next" for the whole journey rather than just the signup part.
   */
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

export function buildOnboardingStatus(user: any): OnboardingStatus {
  const step = (user.onboardingStep ?? "ACCOUNT") as OnboardingStep;
  const phoneRequired = phoneVerificationEnforced();
  const emailVerified = !!user.isVerified;
  const phoneVerified = !!user.phoneVerified;

  /*
   * What is REQUIRED to progress — not merely what is absent.
   *
   * A customer who predates staged onboarding is COMPLETE by backfill and will
   * genuinely have no date of birth or address on file. Listing those as
   * "missing" is factually true and operationally wrong: nothing is required of
   * them, and a client that renders this list would nag a customer who finished
   * onboarding years ago about steps that no longer apply to them.
   *
   * The raw facts are still available on `personal` and `address` below for
   * anything that needs them — the account-generation path, for instance, which
   * does require an address and refuses with its own message.
   */
  const missing: string[] = [];
  if (!onboardingComplete(step)) {
    if (!emailVerified) missing.push("Verify your email address");
    if (phoneRequired && !phoneVerified) missing.push("Verify your phone number");
    if (!user.dateOfBirth || !user.gender) missing.push("Add your date of birth and gender");
    if (!user.streetAddress || !user.state || !user.lga) missing.push("Add your residential address");
  }

  const provisioned = !!user.walletAccountReference;
  const kycTier = user.kycTier ?? 0;

  /*
   * One next action, resolved in priority order. The dashboard previously had no
   * concept of this: with no account number it rendered an empty spacer, and a
   * customer whose provisioning had failed saw neither the failure nor a retry.
   */
  let nextAction: OnboardingStatus["account"]["nextAction"] = "NOTHING";
  if (!onboardingComplete(step)) nextAction = "COMPLETE_ONBOARDING";
  else if (provisioned) nextAction = "NOTHING";
  else if (user.walletProvisioningError && kycTier >= 1) nextAction = "RETRY_PROVISIONING";
  else if (kycTier >= 1) nextAction = "GENERATE_ACCOUNT";
  else nextAction = "VERIFY_IDENTITY";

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
      dateOfBirth: user.dateOfBirth ?? null,
      gender: user.gender ?? null,
      source: user.dateOfBirthSource ?? null,
    },
    address: {
      street: user.streetAddress ?? null,
      city: user.city ?? null,
      state: user.state ?? null,
      lga: user.lga ?? null,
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
  /**
   * GET /api/onboarding/status — where the customer is, and what is next.
   *
   * Deliberately one endpoint covering signup AND account generation. The client
   * previously had to infer this from `user.kycTier`, `user.bvnVerified`, a
   * separate `/api/kyc/status`, and a `/api/virtual-account` call whose 404 body
   * it discarded — which is why the dashboard could show no account number, no
   * error and no call to action simultaneously.
   */
  app.get("/api/onboarding/status", isAuthenticated, async (req: any, res) => {
    try {
      const [user] = await db.select().from(users).where(eq(users.id, getUserId(req)));
      if (!user) { res.status(404).json({ message: "Account not found" }); return; }
      res.json(buildOnboardingStatus(user));
    } catch (e: any) {
      res.status(500).json({ message: e.message || "Could not load onboarding status" });
    }
  });

  /** GET /api/onboarding/states — the state list and, optionally, one state's LGAs. */
  app.get("/api/onboarding/states", async (req: any, res) => {
    const state = typeof req.query.state === "string" ? req.query.state : null;
    res.json({
      states: (await import("@workspace/nigeria")).NIGERIA_STATES,
      ...(state ? { lgas: lgasForState(state) } : {}),
    });
  });

  /**
   * POST /api/onboarding/personal — date of birth and gender.
   *
   * `dateOfBirthSource` is recorded as SELF. The Tier 1 identity path overwrites
   * both the date and the source with the bank's record, and never the reverse —
   * see the note on that column.
   */
  app.post("/api/onboarding/personal", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const [user] = await db.select().from(users).where(eq(users.id, userId));
      if (!user) { res.status(404).json({ message: "Account not found" }); return; }

      // Ordering, enforced server-side: contacts first.
      if (stepIndex(user.onboardingStep) < stepIndex("PERSONAL")) {
        res.status(409).json({
          code: "VERIFY_CONTACTS_FIRST",
          message: "Verify your email and phone number before continuing.",
          onboardingStep: user.onboardingStep,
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

      /*
       * Do not overwrite a BVN-sourced date of birth with a typed one.
       *
       * A customer can reach this screen again (editing their profile, or resuming
       * after their BVN was already verified). The bank's record is authoritative:
       * letting a self-entered value win would break the BVN match on every later
       * provider call, and nothing would report it.
       */
      const keepVerifiedDob = user.dateOfBirthSource === "BVN" && !!user.dateOfBirth;

      const nextStep = stepIndex(user.onboardingStep) < stepIndex("ADDRESS") ? "ADDRESS" : user.onboardingStep;
      const [updated] = await db.update(users).set({
        ...(keepVerifiedDob ? {} : { dateOfBirth: dob.value, dateOfBirthSource: "SELF" }),
        gender,
        onboardingStep: nextStep,
        updatedAt: new Date(),
      }).where(eq(users.id, userId)).returning();

      logSecurityEvent("onboarding_step_completed", {
        userId, ipAddress: getClientIp(req), endpoint: "/api/onboarding/personal",
        details: keepVerifiedDob ? "Personal details saved; BVN date of birth preserved" : "Personal details saved",
      });

      res.json({
        success: true,
        onboardingStep: nextStep,
        dateOfBirthFromBvn: keepVerifiedDob,
        user: toSafeUser(updated as any),
      });
    } catch (e: any) {
      res.status(500).json({ message: e.message || "Could not save your details" });
    }
  });

  /**
   * POST /api/onboarding/address — residential address.
   *
   * Nigeria is assumed; there is no country field. State and LGA are validated as
   * a PAIR: an LGA that exists but belongs to another state is exactly what a
   * dependent dropdown produces when the state is changed after the LGA is
   * chosen, and three LGA names legitimately repeat across states so checking the
   * LGA alone would accept the mismatch.
   */
  app.post("/api/onboarding/address", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const [user] = await db.select().from(users).where(eq(users.id, userId));
      if (!user) { res.status(404).json({ message: "Account not found" }); return; }

      if (stepIndex(user.onboardingStep) < stepIndex("ADDRESS")) {
        res.status(409).json({
          code: "PERSONAL_DETAILS_FIRST",
          message: "Add your date of birth and gender before continuing.",
          onboardingStep: user.onboardingStep,
        });
        return;
      }

      const street = String(req.body?.street ?? req.body?.address ?? "").trim();
      const city = String(req.body?.city ?? "").trim();
      const state = String(req.body?.state ?? "").trim();
      const lga = String(req.body?.lga ?? "").trim();

      if (street.length < 5) {
        res.status(400).json({ code: "ADDRESS_INVALID", message: "Enter your street address." });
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

      /*
       * The composed line is what 9PSB takes and what provisionPsbWallet reads.
       * Structured columns are the source of truth; this is the only place they
       * are flattened, so every caller gets the same shape.
       */
      const composed = formatNigerianAddress({ street, city, lga, state });

      const [updated] = await db.update(users).set({
        streetAddress: street,
        city: city || null,
        state,
        lga,
        address: composed,
        onboardingStep: "COMPLETE",
        updatedAt: new Date(),
      }).where(eq(users.id, userId)).returning();

      logSecurityEvent("onboarding_step_completed", {
        userId, ipAddress: getClientIp(req), endpoint: "/api/onboarding/address",
        details: "Residential address saved; onboarding complete",
      });

      res.json({ success: true, onboardingStep: "COMPLETE", user: toSafeUser(updated as any) });
    } catch (e: any) {
      res.status(500).json({ message: e.message || "Could not save your address" });
    }
  });
}
