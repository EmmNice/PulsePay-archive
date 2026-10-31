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

/** In order. A customer's position is an index into this. */
/**
 * The stages a new customer passes through.
 *
 * Three stages plus the flag that unlocks the dashboard. `PERSONAL` (date of
 * birth, gender) and `ADDRESS` (street, state, LGA) used to be two separate
 * screens for five short fields between them, which made the progress indicator
 * read "5" when only four screens ever accepted input — and `COMPLETE` takes no
 * input at all. They are now one `PROFILE` step.
 */
export const ONBOARDING_STEPS = ["ACCOUNT", "VERIFY", "PROFILE", "COMPLETE"] as const;
export type OnboardingStep = (typeof ONBOARDING_STEPS)[number];

/**
 * Steps that existed before PERSONAL and ADDRESS were merged.
 *
 * A customer part-way through onboarding has one of these written on their row.
 * Without this map `stepIndex` would not recognise the value, return 0, and send
 * someone who had already verified their email and phone all the way back to
 * stage one — losing their place for no reason. The database is backfilled too
 * (see migrateOnboardingSteps), but the code must not depend on that having run.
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
 * The only parts of the API a customer may reach before finishing registration.
 *
 * Reported: "I stopped during registration, left, and could still open the app." Signing in
 * checked only that the email was verified, and nothing on the server looked at
 * `onboardingStep` except account-number creation — so a customer who verified their email
 * and quit at the phone code could sign in and use everything else. Hiding screens in the app
 * is not enough: the server must refuse too.
 *
 * Open: signing in and out and the verification codes (`/api/auth/`), the registration steps
 * themselves (`/api/onboarding/`), help (`/api/support/`), registering this handset for
 * notifications (`/api/push/`). Admin routes carry their own, stricter, authorisation.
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
 * A row with no `onboardingStep` at all is not judged: the column is NOT NULL with a default,
 * so only a hand-built object (a test double) lacks it, and refusing those would block nothing
 * real. Staff accounts are never gated by a customer's registration state.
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
  address: {
    street: string | null;
    city: string | null;
    state: string | null;
    lga: string | null;
    /** Required by the USD card issuer only. Null for everyone who onboarded before it was asked. */
    postalCode: string | null;
  };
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

/**
 * Was this account opened by the provider we use today?
 *
 * Decided by the stored `provider` column and nothing else.
 *
 * ## Why this is not a bank-name check any more
 *
 * It used to be `/9\s*psb|9\s*payment\s*service/i.test(account.bankName)`, because the
 * table had no provider column. That was a display field standing in for an identity
 * field, and it was wrong in three separate ways:
 *
 *  - it is provider-supplied and environment-decorated ("Wema Bank (Dev)"), so its
 *    format is outside our control;
 *  - several provisioning paths defaulted it to `?? "9PSB"` when the provider omitted
 *    it, which would stamp the approved provider's name onto a record the approved
 *    provider never opened — and the row would then pass this check forever;
 *  - it fails OPEN for any provider name nobody thought to list.
 *
 * The retired provider (Monnify) issued accounts through Wema and used *collection*
 * accounts — shared across customers by design, with the payer identified by a
 * transaction reference rather than by the account number. Those rows outlived the
 * integration's removal on 2026-08-12, so customers were still shown a Wema number as
 * their own funding account and two live customers held the SAME number. Money sent to
 * one reaches an account this platform no longer collects from and cannot attribute.
 *
 * Such a row is therefore treated as no account at all, which leaves the customer in
 * the recoverable state of being offered a real 9PSB wallet. Exported so every read
 * path agrees on what "current" means.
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
   * Resolve the date of birth ONCE, and complain loudly if it could not be read for
   * a reason other than the customer not having supplied one.
   *
   * This function drives the dashboard's single `nextAction`, so a date of birth that
   * reads as missing here is what sends a customer to the onboarding form and refuses
   * to open their account. Both non-`absent` failure modes therefore have to be
   * visible rather than inferred from an outage:
   *
   *   `unknown`    — a caller passed a row that projected neither column. This
   *                  function is documented as accepting whatever shape a caller has,
   *                  which is exactly why this cannot be left silent.
   *   `unreadable` — KYC_ENCRYPTION_KEY changed. The date is intact; every affected
   *                  customer will nonetheless be told to go and add one.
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
    if (!dateOfBirth || !user.gender) missing.push("Add your date of birth and gender");
    if (!user.streetAddress || !user.state || !user.lga) missing.push("Add your residential address");
  }

  /*
   * "Provisioned" must mean a USABLE account, not merely a reference string.
   *
   * This read `!!user.walletAccountReference` alone. That column is the previous
   * provider's reference renamed (`monnify_account_reference` →
   * `wallet_account_reference`, see migrate_provider_rename.ts), so every customer
   * from that era has it set — and therefore reported `provisioned: true` and
   * `nextAction: "NOTHING"` while holding no account this platform can collect on.
   *
   * The effect was a dead end: the dashboard believed an account existed, so it never
   * offered the button that would open a real one, and `GET /api/virtual-account`
   * answered 404. Nothing on screen, nothing to press, and no explanation.
   *
   * When the caller supplies the account row we judge on that. When it does not, fall
   * back to the reference so the function stays usable — and unit-testable — without a
   * database read.
   */
  const provisioned =
    virtualAccount !== undefined
      ? isCurrentProviderAccount(virtualAccount)
      : !!user.walletAccountReference;
  const kycTier = user.kycTier ?? 0;

  /*
   * One next action, resolved in priority order. The dashboard previously had no
   * concept of this: with no account number it rendered an empty spacer, and a
   * customer whose provisioning had failed saw neither the failure nor a retry.
   */
  /*
   * Can this customer actually be provisioned with the data on file?
   *
   * Asked here, not only at the provisioning attempt, because the answer decides what to
   * OFFER them. Offering "Retry" for a missing date of birth is advice that cannot work:
   * the retry fails identically, the customer presses it again, and nothing on screen
   * ever names the field they need to fill in. That is precisely how the gender defect
   * stayed unexplained for weeks.
   *
   * Note this inspects stored VALUES, so it also catches the customers backfilled to step
   * COMPLETE with no date of birth or address on file — the cohort a step-based check
   * structurally cannot see, and the one most likely to be missing something.
   */
  /*
   * Only the PROFILE fields, and only those the onboarding form can actually fix.
   *
   * Deliberately not the full provisioning check. Two reasons, and the second is the one
   * that matters:
   *
   *  1. Routing a customer to the onboarding form to supply an email or a BVN is a dead
   *     end — that form does not contain those fields. It belongs to signup and identity
   *     verification respectively.
   *  2. This function is handed whatever shape of user object a caller happens to have,
   *     and some callers select narrowly. Treating an ABSENT PROPERTY as a missing value
   *     would report every customer as unprovisionable and send all of them to
   *     onboarding — turning a diagnostic improvement into a total outage of the happy
   *     path. Four existing tests caught exactly that when this was first written against
   *     the full field set.
   *
   * The complete check still runs at the provisioning boundary, where the full `users` row
   * has been read and every field is genuinely available.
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
   * Missing data outranks a retry, and outranks "generate". Both of those present a
   * button that cannot succeed. Sending them to the onboarding form is correct even when
   * their step says COMPLETE — that form is where these fields are edited, and for the
   * backfilled cohort it is the only place they can supply them.
   */
  else if (!readiness.ready && kycTier >= 1) nextAction = "COMPLETE_ONBOARDING";
  else if (user.walletProvisioningError && kycTier >= 1) nextAction = "RETRY_PROVISIONING";
  else if (kycTier >= 1) nextAction = "GENERATE_ACCOUNT";
  else nextAction = "VERIFY_IDENTITY";

  /*
   * Name the gaps for a verified customer who cannot be provisioned.
   *
   * The `missing` list above is deliberately empty once the step is COMPLETE, so that a
   * customer who finished onboarding years ago is not nagged about steps that no longer
   * apply. But a customer who is verified and STILL cannot be given an account number is
   * the one case where those facts are actionable — so they are added here rather than by
   * relaxing the rule above, which would restore the nagging for everybody else.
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
      // Read back so the screen can prefill it, and so a client can tell "not asked yet" from "blank".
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
      const userId = getUserId(req);
      const [user] = await db.select().from(users).where(eq(users.id, userId));
      if (!user) { res.status(404).json({ message: "Account not found" }); return; }

      /*
       * The account row is looked up and passed in, so `provisioned` reflects an
       * account that actually exists and was opened by the current provider — rather
       * than the presence of `wallet_account_reference`, which the retired provider
       * also set. See the note on `provisioned` in buildOnboardingStatus: judging by
       * the reference alone reported "you have an account" to customers who had a
       * dead one, and hid the button that would give them a real one.
       */
      const [account] = await db
        .select({ provider: virtualAccounts.provider })
        .from(virtualAccounts)
        .where(and(eq(virtualAccounts.userId, userId), eq(virtualAccounts.isActive, true)));

      res.json(buildOnboardingStatus(user, account ?? null));
    } catch (e: any) {
      internalError(res, e, "Could not load onboarding status");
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
   * POST /api/onboarding/profile — date of birth, gender and residential address.
   *
   * One screen, replacing the separate `/personal` and `/address` steps. Between
   * them they collected five short fields, which did not justify two screens or the
   * extra round trip, and it made the progress indicator claim five stages when only
   * four ever took input.
   *
   * Both legacy paths remain mounted as thin forwarders so a client mid-release does
   * not break; see below.
   *
   * Nigeria is assumed — there is no country field. State and LGA are validated as
   * a PAIR: an LGA that exists but belongs to another state is exactly what a
   * dependent dropdown produces when the state is changed after the LGA is chosen,
   * and three LGA names legitimately repeat across states, so checking the LGA alone
   * would accept the mismatch.
   */
  app.post("/api/onboarding/profile", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const [user] = await db.select().from(users).where(eq(users.id, userId));
      if (!user) { res.status(404).json({ message: "Account not found" }); return; }

      /*
       * Captured BEFORE the write, because the welcome email below fires on the
       * TRANSITION into COMPLETE and not on the state.
       *
       * This endpoint is reachable for the life of the account — it is the profile
       * editor as well as the last onboarding step, and the card flow sends existing
       * customers back here to add a postcode. Reading the step after the update
       * would see "COMPLETE" every time, which is how a customer of several months
       * received "Welcome to PulsePay!" three times in one afternoon.
       */
      const priorStep = normaliseStep(user.onboardingStep);

      // Ordering, enforced server-side: both contacts verified first.
      if (stepIndex(user.onboardingStep) < stepIndex("PROFILE")) {
        res.status(409).json({
          code: "VERIFY_CONTACTS_FIRST",
          message: "Verify your email address and phone number before continuing.",
          onboardingStep: normaliseStep(user.onboardingStep),
        });
        return;
      }

      // ── Personal ────────────────────────────────────────────────────────────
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

      // ── Residential ─────────────────────────────────────────────────────────
      const street = String(req.body?.street ?? req.body?.address ?? "").trim();
      /*
       * City is accepted but no longer required.
       *
       * The specified fields were address, state and LGA. City was a fourth thing
       * being demanded on the slowest screen in the flow, and in Nigeria the LGA
       * already identifies the locality — so requiring it added a keystroke and a
       * failure mode without adding information.
       */
      const city = String(req.body?.city ?? "").trim();
      const state = String(req.body?.state ?? "").trim();
      const lga = String(req.body?.lga ?? "").trim();
      /*
       * Postcode — optional here, and required by the USD card issuer.
       *
       * That split is deliberate. Nobody needs a postcode to open a naira account: 9PSB asks for one
       * in none of its payloads, so making it mandatory on the slowest screen in onboarding would tax
       * every customer for a feature most of them will never use. The card path asks for it instead,
       * at the point it becomes necessary, and sends them back to THIS screen to add it — which is why
       * it is accepted here rather than being collected somewhere new.
       *
       * Not validated against a code table. NIPOST codes exist but are rarely used, `@workspace/nigeria`
       * holds none, and the issuer does not check the value either — so a validator could only reject
       * correct-but-unusual entries from customers who know their own address better than we do.
       *
       * Length-capped because it is stored and forwarded to a provider, and an unbounded string in a
       * field like this is how a payload gets rejected for a reason nobody can see.
       */
      const postalCode = String(req.body?.postalCode ?? req.body?.postal_code ?? "").trim().slice(0, 20);

      /*
       * The message comes from the shared validator, so the server and both clients
       * say the same thing about the same rule.
       *
       * This used to answer any street under five characters with "Enter your street
       * address.", which reads as "you left it blank" to a customer who typed "No 5"
       * — and gave them nothing to change. The shared version names the actual
       * requirement.
       */
      // Same rule as the card screen (/api/cards/postal-code). The card issuer rejects anything else.
      if (postalCode && !isValidNigerianPostcode(postalCode)) {
        res.status(400).json({ code: "POSTAL_CODE_INVALID", message: "A Nigerian postcode is 6 digits, like 100001." });
        return;
      }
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

      /*
       * Do not overwrite a BVN-sourced date of birth with a typed one.
       *
       * A customer can reach this screen again (editing their profile, or resuming
       * after their BVN was already verified). The bank's record is authoritative:
       * letting a self-entered value win would break the BVN match on every later
       * provider call, and nothing would report it.
       */
      const keepVerifiedDob = user.dateOfBirthSource === "BVN" && !!readDateOfBirth(user);

      /*
       * The composed line is what 9PSB takes and what provisionPsbWallet reads.
       * Structured columns are the source of truth; this is the only place they are
       * flattened, so every caller gets the same shape.
       */
      const composed = formatNigerianAddress({ street, city, lga, state });

      // One write for both halves: a customer cannot end up with a date of birth
      // saved and an address lost because the second request never arrived.
      const [updated] = await db.update(users).set({
        // Encrypted, and the legacy plaintext column explicitly nulled — see
        // dateOfBirthWritePatch(). Writing only the ciphertext would leave a stale
        // plaintext date of birth on every row that already had one.
        ...(keepVerifiedDob ? {} : { ...dateOfBirthWritePatch(dob.value), dateOfBirthSource: "SELF" }),
        gender,
        streetAddress: street,
        city: city || null,
        state,
        lga,
        /*
         * Only written when supplied, so a customer returning to this screen for an unrelated edit
         * cannot blank a postcode they gave earlier by submitting the form without it.
         */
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
       * This screen is where a customer supplies the postcode a card issuer requires, so a save here
       * is the most likely moment for a KYC submission that failed on a missing field to become
       * sendable.
       *
       * Without this the customer adds the postcode and the card screen keeps refusing them for up
       * to four hours, because the failed sync is sitting on its backoff. Their fix has landed and
       * nothing looks at it — indistinguishable, from the outside, from the fix not working.
       *
       * Fire-and-forget: rescheduling a background job must not fail the save the customer just
       * made, and `retryCardKycNow` never throws.
       */
      // Queue every tier the customer has reached, then pull any waiting row forward, as the card
      // screen's postcode route does.
      void cardKycSync
        .enqueueAllApprovedTiers(userId, "profile_saved")
        .catch(() => {})
        .finally(() => cardKycSync.retryCardKycNow(userId, "profile saved").catch(() => {}));

      /*
       * Welcome email fires HERE, and only here — the one point where onboarding
       * reaches COMPLETE. Moved out of the email-verify handler, which sent it the
       * moment the email was confirmed and so told customers their account was
       * ready while they were still mid-signup.
       *
       * ── Two guards, covering different windows ───────────────────────────────
       *
       * `priorStep !== "COMPLETE"` is the durable one. The gate at the top of this
       * handler is a FLOOR (`< PROFILE` is refused), so an account that finished
       * onboarding months ago passes it, re-writes `onboardingStep: "COMPLETE"`, and
       * used to re-send the welcome on every single profile save. Anchoring on the
       * transition means the mail belongs to the event that earned it.
       *
       * The dedupe key covers what the transition check cannot: this is read-then-
       * write, so two concurrent submits — a double-tapped Save — can both observe
       * `PROFILE` and both pass. `UNIQUE (dedupe_key)` makes the second one a no-op
       * at the database, which is the only place a race can be settled. It is not a
       * substitute for the transition check, because delivered outbox rows are pruned
       * after 30 days and the key is released with them.
       *
       * Queued rather than sent inline for the reason the outbox exists: the old
       * `void sendEmail(...).catch(() => {})` dropped the welcome silently whenever
       * the mail host was rate-limiting, and left nothing an operator could find.
       * Nothing in this response claims the mail was sent, so queueing costs the
       * customer nothing.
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
   * ── Legacy step endpoints ────────────────────────────────────────────────────
   *
   * `/personal` and `/address` are kept so a browser holding a cached bundle, or
   * the mobile app before its next release, does not hit a 404 mid-onboarding.
   * They answer 409 with the merged endpoint's name rather than silently accepting
   * half a profile, because a partial write is what the merge exists to prevent.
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
