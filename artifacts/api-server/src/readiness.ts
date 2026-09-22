/**
 * Configuration readiness reporting.
 *
 * WHY THIS EXISTS
 * ─────────────────────────────────────────────────────────────────────────────
 * Several missing environment variables fail SILENTLY:
 *   - no TERMII_API_KEY   → sendSms() returns early; OTPs never send, no error
 *   - no email credentials for the provider EMAIL_PROVIDER names → sendEmail()
 *     returns early; same. Reported by capability, not by vendor, so this stays
 *     true after a provider switch.
 *   - no EXPO_ACCESS_TOKEN → push still sends, unauthenticated, so anyone who learns
 *     a device token could send to it too
 *   - no PSB_VAS_DEBIT_ACCOUNT → VAS keys authenticate fine, then every airtime/
 *     data/electricity/cable vend throws at purchase time
 *
 * Each of those was previously discoverable only by tripping over it in
 * production. This module turns "is my environment complete?" into one answer.
 *
 * Kept as pure functions over an injected env so the whole matrix is testable
 * without booting Express or touching a database.
 */

/** Captured once at module load, so it reflects this process, not the request. */
const PROCESS_STARTED_AT = new Date().toISOString();

import {
  isTestModeAllowed,
  isTestModeRefused,
  mockCardsAllowedIn,
  mockCardsRefusedIn,
  providerUrlWarnings,
  PROVIDER_URL_FALLBACKS,
} from "./env";
import { providerEnvironmentReport } from "./payment/config/providerEnvironment";
import { recentProviderFailures } from "./providerDiag";

/**
 * The bills routing snapshot, INJECTED rather than imported.
 *
 * `import { billsRoutingSnapshot } from "./bills"` is the obvious thing to write and it broke two
 * unrelated test suites immediately: `bills.ts` reaches `db` at module scope, so importing it here
 * made every module that touches readiness require a live DATABASE_URL. `logBillChain`'s own docblock
 * warns about exactly this — reading a bill provider's state pulls in the whole provider graph.
 *
 * So the boot registers a getter instead. Readiness stays importable with no database, and the one
 * place that already owns the provider modules is the place that supplies the value.
 */
type BillsRouting = {
  chain: string[];
  configured: string[];
  health: Record<
    string,
    { healthy: boolean; consecutiveFailures: number; shunnedForMs: number | null; lastFailure?: string }
  >;
  wouldRouteTo: string | null;
};

let billsRoutingProvider: (() => BillsRouting) | null = null;

export function setBillsRoutingProvider(fn: () => BillsRouting): void {
  billsRoutingProvider = fn;
}

function readBillsRouting(): BillsRouting {
  /*
   * Never throws. A readiness endpoint that 500s because one diagnostic field could not be assembled
   * is worse than one reporting that field as unknown — this is the endpoint used to find out why
   * things are broken.
   */
  try {
    return (
      billsRoutingProvider?.() ?? {
        chain: [],
        configured: [],
        health: {},
        wouldRouteTo: null,
      }
    );
  } catch {
    return { chain: [], configured: [], health: {}, wouldRouteTo: null };
  }
}

export type ReadinessCheck =
  | "database"
  | "psbWaas"
  | "psbVas"
  | "psbVasDebitAccount"
  /** VTpass — the airtime/data fallback. Non-blocking on its own; see `features.bills`. */
  | "vtpass"
  /** The gift-card fulfilment house behind PulseGifts. Non-blocking: the product ships disabled. */
  | "suregifts"
  /**
   * Whether inbound gift-card webhooks can be VERIFIED — a separate secret from the API keys above.
   *
   * Its own check rather than folded into `suregifts` because the two fail differently: without the
   * API keys nothing can be bought at all, whereas without this secret purchases work and only the
   * push notification of completion is unusable. Orders then resolve on the polling sweep instead,
   * which is slower but correct — so this is a degradation, not an outage, and reporting it as one
   * check would overstate it.
   */
  | "suregiftsWebhook"
  | "psbInboundWebhook"
  | "swerv"
  /**
   * Whether ANY card issuer is usable — the rollup that actually blocks.
   *
   * Separate from the per-issuer credential checks because those describe credentials and
   * this describes the feature. With one issuer they were the same thing; with more than one,
   * "this issuer's key is missing" and "cards cannot be issued" are different statements, and
   * only the second is worth waking someone for. The rollup is kept even though exactly one
   * issuer is configured today, because collapsing it back would have to be undone the next
   * time a second one appears.
   */
  | "cardIssuing"
  | "flutterwave"
  | "flutterwaveWebhookSecret"
  /** Card withdrawals settle from a webhook that fails closed without this secret. */
  | "swervWebhookSecret"
  /** Whether the provider base URLs are the real hosts, not sandboxes. Production only. */
  | "providerHostsLive"
  | "email"
  | "inboundEmail"
  | "sms"
  | "pushNotifications"
  | "androidAppLinks"
  | "appleUniversalLinks"
  | "kycEncryption"
  | "documentStorage"
  | "aiAssistant";

export interface CheckImpact {
  envVars: string[];
  /** What a user cannot do while this is missing. */
  breaks: string;
  /** True when a user-facing feature is unusable, not merely degraded. */
  blocking: boolean;
}

/**
 * The environment variables that configure the CURRENT card issuer.
 *
 * One definition, referenced by both the `swerv` credential check and the `cardIssuing`
 * blocking rollup, so the report cannot name one vendor's variables in one place and another's
 * in the other.
 *
 * Named after the ROLE, not the vendor. When the issuer changes, this constant and the adapter
 * change; nothing else in this file mentions a card vendor's credentials. That is the whole
 * point of the rename — the previous version spelled a now-retired issuer's API key into a
 * blocking gap, and an operator following it would have restored a credential that no longer
 * enables anything.
 */
const CARD_ISSUER_ENV_VARS = ["SWERV_BUSINESS_ID", "SWERV_SECRET_KEY"] as const;

/**
 * Every `ProviderFlags` key that represents a card issuer.
 *
 * The one place to edit when an issuer is added or dropped. `features.virtualCards` and the
 * `cardIssuing` rollup both fold over this, so neither has to name a vendor. A one-element
 * list is the current state, not a reason to remove the fold.
 */
const CARD_ISSUER_FLAGS = ["swervEnabled"] as const satisfies readonly (keyof ProviderFlags)[];

export const READINESS_IMPACT: Record<ReadinessCheck, CheckImpact> = {
  database: {
    envVars: ["DATABASE_URL"],
    breaks: "Nothing works.",
    blocking: true,
  },
  psbWaas: {
    envVars: ["PSB_WAAS_CLIENT_ID", "PSB_WAAS_CLIENT_SECRET", "PSB_WAAS_USERNAME", "PSB_WAAS_PASSWORD"],
    breaks: "Wallets, virtual accounts and bank transfers.",
    blocking: true,
  },
  psbVas: {
    envVars: ["PSB_VAS_API_KEY", "PSB_VAS_SECRET_KEY"],
    breaks: "Airtime, data, electricity and cable.",
    blocking: true,
  },
  psbVasDebitAccount: {
    envVars: ["PSB_VAS_DEBIT_ACCOUNT"],
    breaks: "Airtime, data, electricity and cable all throw at vend time, even though the VAS keys authenticate.",
    blocking: true,
  },
  /**
   * VTpass — the airtime/data fallback.
   *
   * NOT blocking, and that is the same shape as the two card issuers: a missing fallback is a
   * reduced-redundancy state, not an outage, so it must not read as one. What blocks is the
   * `bills` feature rollup, which asks whether ANY provider can vend — see `features.bills`.
   *
   * All three keys are listed because VTpass splits authentication by verb (POST takes the secret
   * key, GET the public one), so a deployment holding two of the three can vend but cannot read
   * its own catalogue or balance.
   */
  vtpass: {
    envVars: ["VTPASS_API_KEY", "VTPASS_PUBLIC_KEY", "VTPASS_SECRET_KEY"],
    breaks: "The airtime/data fallback. 9PSB still vends; there is just nothing behind it.",
    blocking: false,
  },
  /*
   * Gift-card vouchers. Non-blocking: the product ships behind `vouchers_enabled`, which defaults
   * false, so an unconfigured deployment is not a broken one — it simply cannot sell vouchers.
   *
   * Both keys are listed because the provider uses Basic auth with the public key as username and the
   * secret as password, so a deployment holding one of the two cannot make a single call. That is
   * unlike VTpass above, where a partial credential set still vends and only breaks the reads.
   *
   * What this check CANNOT see is the provider's IP allowlist. A deployment with both keys present
   * will still fail every call from an unlisted egress address, and the failure is a blanket 401/403
   * that looks exactly like wrong credentials — which is why `suregifts.ts` names the allowlist in
   * the verdict rather than leaving readiness to imply everything is fine.
   */
  suregifts: {
    envVars: ["SUREGIFTS_PUBLIC_KEY", "SUREGIFTS_SECRET_KEY"],
    breaks:
      "Gift-card vouchers cannot be bought. Nothing else is affected — the product is behind " +
      "vouchers_enabled, which ships false.",
    blocking: false,
  },
  /*
   * A fourth credential, and not derivable from the API secret: the provider mints one signing secret
   * per webhook URL. Without it an inbound `ORDER_UPDATED` cannot be authenticated, and an
   * unauthenticated one must be refused rather than trusted — it carries voucher codes and a terminal
   * status, so a forged one could mark an order issued or trigger a refund on a live voucher.
   */
  suregiftsWebhook: {
    envVars: ["SUREGIFTS_WEBHOOK_SECRET"],
    breaks:
      "Gift-card completion notifications are refused as unverifiable. Purchases still work and " +
      "still resolve, but only on the slower reconciliation sweep rather than the moment the " +
      "provider finishes.",
    blocking: false,
  },
  psbInboundWebhook: {
    envVars: ["PSB_WEBHOOK_USERNAME", "PSB_WEBHOOK_PASSWORD"],
    breaks: "Incoming bank transfers are never credited — 9PSB callbacks are rejected.",
    blocking: true,
  },
  /*
   * ── A card issuer's own credentials do not block ─────────────────────────────
   *
   * (See CARD_ISSUER_ENV_VARS above for why the blocking rollup does not spell out a
   * vendor's variables inline.)
   *
   * This was `blocking: true` per issuer when only one existed, which was right then and
   * became actively misleading as soon as issuers could come and go: removing the previous
   * issuer's key from a deployment that issues perfectly well through Swerv reported a
   * BLOCKING gap naming a retired provider's credential as the thing to fix, and re-adding
   * that key would have changed nothing.
   *
   * `blocking: false` here, plus a single blocking gap raised in `computeReadiness` when NO
   * issuer is configured. That way the report still fails loudly when card issuing is
   * genuinely dead, and stays quiet about an issuer that is deliberately gone.
   */
  swerv: {
    envVars: [...CARD_ISSUER_ENV_VARS],
    breaks: "Virtual cards — Swerv is the current issuer for both USD and NGN.",
    blocking: false,
  },
  cardIssuing: {
    /*
     * Named from `CARD_ISSUER_ENV_VARS` rather than written out, so the blocking gap always
     * names the CURRENT issuer's variables. Hardcoding Swerv's here would have recreated the
     * defect this rollup exists to fix — a report pointing at whichever vendor happened to be
     * live when the line was written.
     */
    envVars: [...CARD_ISSUER_ENV_VARS],
    breaks: "Virtual cards entirely — no card issuer is configured, so issuance fails rather than inventing a card.",
    blocking: true,
  },
  flutterwave: {
    envVars: ["FLW_SECRET_KEY"],
    breaks: "Card/ATM wallet funding and the bill-payment fallback.",
    blocking: true,
  },
  flutterwaveWebhookSecret: {
    envVars: ["FLW_SECRET_HASH"],
    breaks: "Flutterwave webhooks are rejected, so card funding never settles.",
    blocking: true,
  },
  /**
   * The Swerv counterpart, which was missing — and its absence is why a real incident could not
   * be diagnosed from outside the container.
   *
   * A customer withdrew $1.00 from a USD card to their wallet. The card was debited and the naira
   * never arrived. Card withdrawals settle from the `card.transaction` webhook, and
   * `verifySharedSecret` fails CLOSED: with `SWERV_WEBHOOK_SECRET` unset, `handleSwervWebhook`
   * answers **401 to every delivery**, so no withdrawal can ever settle.
   *
   * `flutterwaveWebhookSecret` above has existed all along, with the reasoning spelled out — "card
   * funding never settles". The identical failure on the withdrawal side had no check, so
   * `/api/diag/readiness` reported a deployment where every card withdrawal was silently unsettleable
   * as fully configured, `blockingCount: 0`. `PaymentConfig` does log a startup warning and exposes
   * `swerv.webhookUnverifiable`, but a log line in a container nobody can read is not a diagnostic.
   *
   * Blocking, on the same grounds as its Flutterwave twin: money moves out of the customer's card and
   * cannot be credited back to their wallet. That is worse than a feature being unavailable.
   *
   * `SWERV_WEBHOOK_SIGNING_KEY` is deliberately NOT required here. It is only used to verify the
   * contactless-activation event, which moves no money; the shared secret is what gates settlement.
   */
  swervWebhookSecret: {
    envVars: ["SWERV_WEBHOOK_SECRET"],
    breaks:
      "Swerv webhooks are rejected, so card withdrawals never settle — the card is debited and the wallet is never credited.",
    blocking: true,
  },
  /**
   * Whether the provider hosts this deployment talks to are the real ones.
   *
   * ## Why this is blocking rather than a warning
   *
   * It WAS only a warning: `providerUrlWarnings` has always reported "PSB_BASE_URL points at what
   * looks like a sandbox or local host", and it was reported alongside `blockingCount: 0` and twenty
   * checks all saying `configured: true`. A production deployment can therefore look entirely
   * healthy while pointing at a sandbox — and on this platform that is not a degraded mode, it is a
   * wrong one, in two compounding ways:
   *
   *   1. **Every price a customer sees is fabricated.** `billerCatalogue.ts` builds the entire
   *      cable and electricity catalogue from 9PSB's VAS host, so the displayed price AND the price
   *      the wallet is debited are whatever the sandbox says. Measured gap: 9PSB sandbox ₦19,000 vs
   *      VTpass ₦7,900 for the same DStv Compact bouquet.
   *   2. **The fallback cannot save it.** VTpass refuses any bouquet whose price differs from the
   *      debit by more than ₦1, precisely so PulsePay can never debit for one package and vend
   *      another. Fed a sandbox price, that guard refuses every real bouquet — so the vend fails at
   *      9PSB and is then declined by the healthy provider too.
   *
   * The observable result is a 100% refund rate on cable with the platform reporting itself ready.
   * `fabricatedDataSwitches` already treats "is anything here fake right now?" as a question that
   * must be answerable in one unauthenticated request; a sandbox provider host is the same class of
   * fact and was the one instance of it left as prose.
   *
   * Only blocking in production. A sandbox URL is the CORRECT configuration everywhere else, so the
   * check passes outside production rather than nagging every developer.
   */
  providerHostsLive: {
    /*
     * `VTPASS_BASE_URL` was absent from this list while defaulting to `https://sandbox.vtpass.com`,
     * so the provider that actually serves airtime, data, cable and electricity was never checked.
     * The list is now derived from `PROVIDER_URL_FALLBACKS`, which a test verifies against
     * `PaymentConfig`, so a provider added later cannot be omitted here by hand.
     */
    envVars: Object.keys(PROVIDER_URL_FALLBACKS),
    breaks:
      "A provider base URL points at a sandbox or plaintext host in production. Catalogue prices are fabricated and vends are refused, so bills are debited and refunded.",
    blocking: true,
  },
  /*
   * Email is reported by capability, not by vendor.
   *
   * `envVars` names the variable the CURRENTLY CONFIGURED provider needs, chosen at
   * request time — see computeReadiness. Hardcoding RESEND_API_KEY here meant the
   * readiness report would keep demanding a Resend key after a provider switch, and
   * would report a correctly-configured deployment as broken.
   */
  email: {
    envVars: ["EMAIL_PROVIDER", "RESEND_API_KEY"],
    breaks: "All email is silently skipped — no OTPs, no support acknowledgements, no alerts.",
    blocking: false,
  },
  inboundEmail: {
    envVars: ["RESEND_WEBHOOK_SECRET"],
    breaks:
      "Customers cannot open or reply to a support case by email — inbound mail is rejected unverified.",
    blocking: false,
  },
  aiAssistant: {
    envVars: ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"],
    breaks:
      "The assistant answers nothing — every AI reply falls back to the generic unavailable message. AI_PROVIDER names a provider whose credentials are not reachable by the server process.",
    blocking: false,
  },
  /**
   * SMS, reported by capability rather than by vendor.
   *
   * `envVars` names the variable the CURRENTLY CONFIGURED provider needs, chosen at request time —
   * see `computeReadiness`. Hardcoding `TERMII_API_KEY` meant the report would keep demanding a
   * Termii key after a provider switch and would call a correctly-configured deployment broken.
   * Exactly the fix `email` already carries.
   */
  sms: {
    envVars: ["SMS_PROVIDER", "TERMII_API_KEY"],
    breaks:
      "All SMS (including OTP) is silently skipped — and because phone verification is mandatory, " +
      "the fixed sandbox code stays armed to keep signup possible.",
    blocking: false,
  },
  pushNotifications: {
    envVars: ["EXPO_ACCESS_TOKEN"],
    breaks:
      "Push is sent unauthenticated. Expo still accepts it, but so would anyone else who learns a device token — and tokens are not secrets, they travel through our own API.",
    blocking: false,
  },
  /*
   * Reported separately per platform, because the two values arrive at different times:
   * the Android fingerprint can be read out of the Play Console as soon as the app is
   * uploaded, while the Apple team id needs a Developer account. One combined flag would
   * read "not configured" for months after Android was actually done.
   */
  androidAppLinks: {
    envVars: ["ANDROID_APP_CERT_FINGERPRINTS"],
    breaks:
      "/.well-known/assetlinks.json answers 404, so Android App Links never verify and an https://pulsepay.com.ng/app link opens the browser instead of the app.",
    blocking: false,
  },
  appleUniversalLinks: {
    envVars: ["APPLE_APP_TEAM_ID"],
    breaks:
      "/.well-known/apple-app-site-association answers 404, so iOS Universal Links never verify and an https://pulsepay.com.ng/app link opens Safari instead of the app.",
    blocking: false,
  },
  kycEncryption: {
    envVars: ["KYC_ENCRYPTION_KEY"],
    breaks: "KYC PII may fall back to insecure encryption.",
    blocking: true,
  },
  /*
   * Document storage is reported by DURABILITY, not by whether a provider exists.
   *
   * Local disk is always available, so a check that asked "is storage configured"
   * would report this as ready on every deployment — which is precisely the bug
   * being fixed. Railway's filesystem is ephemeral, so with no bucket every
   * uploaded identity document is destroyed on the next deploy while the database
   * keeps pointing at it. Nothing errors; the evidence is just gone, and the KYC
   * queue shows applications an admin cannot action.
   *
   * Blocking, because losing AML records is not a degraded feature.
   */
  documentStorage: {
    envVars: ["KYC_S3_BUCKET", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"],
    breaks:
      "KYC identity documents are written to the container filesystem and are DESTROYED on the next deploy or restart.",
    blocking: true,
  },
};

/**
 * Provider flags that are computed inside their own modules (each applies its
 * own rules, e.g. VAS needing both a key and a secret), passed in rather than
 * re-derived here so this module cannot drift from the real checks.
 */
export interface ProviderFlags {
  /**
   * Which provider served each of the last few bills, newest first.
   *
   * Passed IN rather than read here, because `computeReadiness` is synchronous and must stay
   * importable with no database — the same constraint that put `setBillsRoutingProvider` behind an
   * injected getter. The route does the query and hands over the rows.
   */
  recentBillVends?: { at: string | null; kind: string; provider: string | null; status: string }[];
  psbWaasEnabled: boolean;
  psbVasEnabled: boolean;
  psbVasDebitAccountConfigured: boolean;
  /** VTpass — the airtime/data fallback. All three keys present. */
  vtpassEnabled: boolean;
  /**
   * Swerv — the card issuer, USD and NGN.
   *
   * Readiness did not measure Swerv at all for a while: it named only the previous issuer,
   * twelve times, and `features.virtualCards` was that issuer's flag alone. So the report
   * could not describe card issuing once Swerv became the issuer.
   *
   * Both halves of that were wrong in production at the same time. The old key was removed —
   * correctly — and readiness immediately reported `virtualCards: false` with that key as a
   * BLOCKING gap, naming a retired provider's credential as the thing to go and fix. A fully
   * working Swerv deployment produced exactly the same report.
   */
  swervEnabled: boolean;
  flutterwaveEnabled: boolean;
  emailConfigured: boolean;
  /** Inbound email: a provider that supports receiving AND a signing secret. */
  inboundEmailConfigured: boolean;
  /** Name of the active email provider, or null when misconfigured. Diagnostic. */
  emailProvider: string | null;
  /** Why the configured email provider could not be resolved, if it could not. */
  emailProviderProblem: string | null;
  /** Whether the ACTIVE SMS provider can deliver — not whether one particular vendor's key is set. */
  smsConfigured: boolean;
  /** Which SMS provider is configured, for the diagnostic block. */
  smsProvider?: string | null;
  /** Why the configured SMS provider cannot be used, when it cannot. */
  smsProviderProblem?: string | null;
  expoPushConfigured: boolean;
  /**
   * Deep-link association documents, per platform.
   *
   * Computed in deepLinks/config so this module cannot drift from the check the route
   * actually makes — the same reason the payment and document-storage flags are passed
   * in rather than recomputed here. A value that is present but malformed counts as
   * unconfigured, because a wrong fingerprint is worse than none: Android caches a
   * failed verification.
   */
  androidAppLinksConfigured: boolean;
  appleUniversalLinksConfigured: boolean;
  /** The AI provider reports itself configured (credentials resolvable). */
  /**
   * Whether the ACTIVE AI provider is configured — not whether any provider is.
   *
   * The first version of this flag was `bedrock.configured || gemini.configured`,
   * which reported the assistant as ready whenever EITHER provider had credentials.
   * On the live deployment that produced a readiness report saying `aiAssistant:
   * configured` while /api/ai/status said `configured: false`, because AI_PROVIDER
   * names Bedrock, Bedrock has no credentials, and an unused Gemini key was
   * satisfying the check. A readiness report that contradicts the health endpoint is
   * worse than no readiness report.
   */
  aiConfigured: boolean;
  /** Which AI provider is active. Diagnostic. */
  aiProvider: string;
  /** Credential source for the active provider: explicit-keys | ambient-role | none. */
  aiCredentialSource: string;
  /**
   * Whether stored documents SURVIVE a redeploy — not whether a provider exists.
   *
   * Computed in src/storage so this module cannot drift from the real check, for
   * the same reason the payment flags are passed in.
   */
  documentStorageDurable: boolean;
  /** Which storage provider is active: s3 | local-disk. Diagnostic. */
  documentStorageProvider: string;
}

/**
 * Whether the fixed sandbox phone code would be accepted, given this environment.
 *
 * Mirrors `sandboxPhoneCode()` in contactVerification.ts rather than importing it,
 * because every other check in this file is a pure function of the `env` object it
 * is passed — which is what lets the readiness report be tested against a
 * hypothetical environment rather than only the live one.
 */
function sandboxPhoneOtpIsActive(env: NodeJS.ProcessEnv): boolean {
  /*
   * Active whenever there is no SMS provider: the code defaults rather than requiring
   * configuration, because phone verification is mandatory and a deployment with neither could not
   * open an account at all.
   *
   * Provider-agnostic, and derived from `env` rather than by importing the registry, so this file
   * keeps its property that every check is a pure function of the environment it is handed — which
   * is what lets readiness be tested against a hypothetical deployment. The credential variable is
   * chosen from `SMS_PROVIDER`, so adding a courier means adding one line here rather than
   * discovering that the sandbox bypass silently stayed armed.
   */
  return !smsCredentialPresent(env);
}

/**
 * The env var that proves the CONFIGURED SMS provider can send, and whether it is set.
 *
 * Kept beside `sandboxPhoneOtpIsActive` because the two must never disagree: one decides whether a
 * verification bypass is live and the other reports it.
 */
const SMS_PROVIDER_ENV_VARS: Readonly<Record<string, readonly string[]>> = {
  termii: ["TERMII_API_KEY"],
};

export function smsEnvVarsFor(providerName: string): readonly string[] {
  return SMS_PROVIDER_ENV_VARS[providerName.toLowerCase()] ?? ["SMS_PROVIDER"];
}

function smsCredentialPresent(env: NodeJS.ProcessEnv): boolean {
  const name = (env.SMS_PROVIDER ?? "termii").trim().toLowerCase();
  const vars = SMS_PROVIDER_ENV_VARS[name];
  // An unknown provider name has no credential that could make it work, so SMS is not deliverable
  // and the sandbox code stays armed — which is the safe direction.
  if (!vars) return false;
  return vars.every((v) => !!(env[v] ?? "").trim());
}

export interface ReadinessReport {
  ready: boolean;
  nodeEnv: string;
  nodeEnvNormalised: string;
  nodeEnvHasStrayWhitespace: boolean;
  /** Switches that make the platform serve fabricated data instead of real. */
  fabricatedDataSwitches: {
    /**
     * Card details are being fabricated RIGHT NOW.
     *
     * The effective value — `ALLOW_MOCK_CARDS=true` **and** not production — matching the gate
     * in `PaymentConfig.mockCardsAllowed`. It used to be the raw env var, so a production
     * deployment with a stray flag reported fabricated cards while the adapter refused to mock
     * and the cards were entirely real.
     */
    mockVirtualCards: boolean;
    /** ALLOW_MOCK_CARDS is set, but this is production so mocking is refused. */
    mockVirtualCardsRequestedButRefused: boolean;
    testModeWalletFunding: boolean;
    /** ALLOW_TEST_MODE is set, but this is production so the shortcuts are refused. */
    testModeRequestedButRefused: boolean;
    /**
     * A fixed phone verification code is being accepted instead of a real SMS.
     *
     * Unlike the switches above this one is NOT gated on non-production, because
     * phone verification is mandatory and there is no SMS provider yet — so it is
     * live on this host. Reported here so its presence can never be a surprise.
     * Setting TERMII_API_KEY turns it off automatically.
     */
    sandboxPhoneOtpActive: boolean;
    anyActive: boolean;
  };
  /** Provider base URLs that look like sandbox hosts or use plaintext http. */
  providerUrlWarnings: string[];
  /**
   * Which provider environment this deployment DECLARES it is talking to, and where each provider
   * actually resolves.
   *
   * Reported because the alternative was inferring it, and the inference was wrong for the whole life
   * of the deployment: `SWERV_BASE_URL` unset meant sandbox, and nothing distinguished
   * sandbox-because-we-are-validating from sandbox-by-accident. Now the position is stated, so
   * "we are deliberately on sandbox until the integration is proven" is a readable answer rather
   * than something an operator has to reconstruct from four environment variables.
   *
   * `consistent: false` means a `live` declaration is being served by a sandbox host, which the
   * provider clients refuse rather than silently honour.
   */
  providerEnvironment: ReturnType<typeof providerEnvironmentReport>;
  /**
   * Which provider each bill kind would be routed to right now, and the breaker's view of each.
   *
   * Reported publicly because the failure it diagnoses was invisible from outside the container and
   * cost days: airtime, data, electricity and cable were ALL failing while VTpass vended every one of
   * them, because 9PSB sat first in the chain, could not complete a vend, and a definitive failure is
   * terminal. Nothing here is a credential or a customer detail — it is the routing order and a
   * failure count, which is exactly what somebody debugging "nothing works" needs to see first.
   */
  bills: {
    /** The configured order, primary first. */
    chain: string[];
    /** Which of those have credentials. */
    configured: string[];
    /** Per-provider breaker state. Absent until a provider has attempted a vend. */
    health: Record<
      string,
      { healthy: boolean; consecutiveFailures: number; shunnedForMs: number | null; lastFailure?: string }
    >;
    /** The first provider a bill would actually be offered to, or null if none is usable. */
    wouldRouteTo: string | null;
    /**
     * Which provider served each of the last few bills, newest first.
     *
     * Read from `transactions.bill_provider`, so it survives a restart. The breaker's `health` map
     * above does not — it is in-memory, and a deploy wipes it, which is exactly what happens between
     * shipping a fix and testing it. Twice a test purchase was made and the routing question was
     * unanswerable minutes afterwards.
     *
     * Carries no amount, customer id, phone number, meter or smartcard number, transaction id or
     * provider reference. This endpoint is public, so it holds only what a status page may hold. A
     * `null` provider means no provider ever claimed the row — which is itself the answer to "why did
     * nothing happen?".
     */
    recentVends: { at: string | null; kind: string; provider: string | null; status: string }[];
  };
  /** Which email provider is active and what it can do. Diagnostic only. */
  email: {
    provider: string | null;
    outbound: boolean;
    inbound: boolean;
    problem: string | null;
    /** The provider's own words the last time it refused a send, if it has. */
    lastFailure: { at: string; operation: string; message: string } | null;
  };
  /** Which AI provider is active and whether it is configured. Diagnostic only. */
  ai: {
    provider: string;
    configured: boolean;
    credentialSource: string;
  };
  /** Where documents go and whether they persist. No bucket name — see note. */
  documentStorage: {
    provider: string;
    durable: boolean;
  };
  /** Which build is actually serving — see the note in computeReadiness(). */
  deployment: { commit: string; branch: string; startedAt: string; uptimeSeconds: number };
  features: Record<string, boolean>;
  checks: Record<ReadinessCheck, { configured: boolean }>;
  missing: Array<{ check: ReadinessCheck } & CheckImpact>;
  blockingCount: number;
  note: string;
}

export function computeReadiness(env: NodeJS.ProcessEnv, flags: ProviderFlags): ReadinessReport {
  const configured: Record<ReadinessCheck, boolean> = {
    database: !!(env.PRIMARY_DATABASE_URL || env.DATABASE_URL),
    psbWaas: flags.psbWaasEnabled,
    psbVas: flags.psbVasEnabled,
    psbVasDebitAccount: flags.psbVasDebitAccountConfigured,
    vtpass: flags.vtpassEnabled,
    /*
     * Read from the environment directly rather than threaded through `flags`, the way
     * `psbInboundWebhook` below is. `flags` describes the providers the money paths depend on; this one
     * backs a single product that ships disabled, and adding it to that interface would imply the rest
     * of the platform cares whether it is configured. It does not.
     */
    suregifts: !!(env.SUREGIFTS_PUBLIC_KEY && env.SUREGIFTS_SECRET_KEY),
    suregiftsWebhook: !!env.SUREGIFTS_WEBHOOK_SECRET,
    psbInboundWebhook: !!(env.PSB_WEBHOOK_USERNAME && env.PSB_WEBHOOK_PASSWORD),
    swerv: flags.swervEnabled,
    /*
     * The rollup that decides whether card issuing works at all, rather than whether one
     * particular issuer's key is present. This is the check that carries `blocking: true`.
     *
     * ANY issuer, expressed as a fold over the set rather than `a || b`. Spelling the issuers
     * out here meant adding or removing one was an edit to this line, in a file whose job is
     * to report rather than to route. Folding the list means an issuer is added or dropped in
     * exactly one place — `CARD_ISSUER_FLAGS` — and both this rollup and
     * `features.virtualCards` follow automatically. That is what made removing the previous
     * issuer a one-line change here instead of a hunt.
     */
    cardIssuing: CARD_ISSUER_FLAGS.some((k) => flags[k]),
    flutterwave: flags.flutterwaveEnabled,
    flutterwaveWebhookSecret: !!env.FLW_SECRET_HASH,
    swervWebhookSecret: !!env.SWERV_WEBHOOK_SECRET,
    /*
     * Production-only, and computed from the SAME function that produces the human-readable
     * `providerUrlWarnings` list, so the boolean and the prose can never disagree — a report that
     * printed a sandbox warning while its own check said "configured" would be worse than either
     * alone.
     *
     * Production is decided from the passed `env` rather than the module-level `isProduction`, to keep
     * this function pure over its argument the way every other check here is. `hostedDeployment` is
     * included because Railway does not set NODE_ENV for you — `railway.toml` pins it now, and the
     * platform marker is the backstop for a deployment where somebody has cleared it.
     */
    providerHostsLive: (() => {
      const nodeEnv = (env.NODE_ENV ?? "").trim().toLowerCase();
      const hosted = !!(env.RAILWAY_ENVIRONMENT || env.RAILWAY_SERVICE_ID || env.RAILWAY_PROJECT_ID);
      const productionish = nodeEnv === "production" || (nodeEnv === "" && hosted);
      if (!productionish) return true;
      return providerUrlWarnings(env).length === 0;
    })(),
    email: flags.emailConfigured,
    inboundEmail: flags.inboundEmailConfigured,
    sms: flags.smsConfigured,
    pushNotifications: flags.expoPushConfigured,
    androidAppLinks: flags.androidAppLinksConfigured,
    appleUniversalLinks: flags.appleUniversalLinksConfigured,
    kycEncryption: !!env.KYC_ENCRYPTION_KEY,
    documentStorage: flags.documentStorageDurable,
    aiAssistant: flags.aiConfigured,
  };

  const checks = Object.fromEntries(
    (Object.keys(configured) as ReadinessCheck[]).map((k) => [k, { configured: configured[k] }]),
  ) as Record<ReadinessCheck, { configured: boolean }>;

  const missing = (Object.keys(configured) as ReadinessCheck[])
    .filter((k) => !configured[k])
    .map((k) => {
      const impact = READINESS_IMPACT[k];
      /*
       * Name the variable the ACTIVE provider actually needs.
       *
       * Telling an operator who has set EMAIL_PROVIDER=pulseassist to go and set
       * RESEND_API_KEY is worse than saying nothing — it sends them to fix the
       * wrong thing. When the configured provider cannot be resolved at all, the
       * problem is the provider name, so that is what gets reported.
       */
      if (k === "email" && flags.emailProviderProblem) {
        return { check: k, ...impact, envVars: ["EMAIL_PROVIDER"], breaks: flags.emailProviderProblem };
      }
      /*
       * Same substitution for SMS. When the configured provider cannot be resolved at all, the
       * problem IS the provider name, so that is what the report names — rather than sending the
       * operator to set a credential for a courier they are trying to move away from.
       */
      if (k === "sms") {
        if (flags.smsProviderProblem) {
          return { check: k, ...impact, envVars: ["SMS_PROVIDER"], breaks: flags.smsProviderProblem };
        }
        return { check: k, ...impact, envVars: [...smsEnvVarsFor(flags.smsProvider ?? "termii")] };
      }
      /*
       * Same rule for storage: if the operator explicitly asked for local disk,
       * telling them to set a bucket is the wrong instruction — the bucket may
       * already be set and being overridden. Name the override.
       */
      if (k === "documentStorage") {
        const forced = (env.DOCUMENT_STORAGE ?? env.STORAGE_PROVIDER ?? "").trim().toLowerCase();
        if (forced === "local" || forced === "local-disk" || forced === "disk") {
          return {
            check: k,
            ...impact,
            envVars: ["DOCUMENT_STORAGE"],
            breaks:
              "DOCUMENT_STORAGE forces local disk, so KYC documents are DESTROYED on the next deploy. " +
              "Remove that variable to use the configured bucket.",
          };
        }
      }
      return { check: k, ...impact };
    });

  return {
    ready: missing.length === 0,

    /**
     * Which courier is carrying email, and whether inbound is safe to accept.
     *
     * Diagnostic only. Nothing in the support system branches on this — it exists
     * so that "why did no acknowledgement go out" is answerable in one request
     * without shell access.
     */
    email: {
      provider: flags.emailProvider,
      outbound: flags.emailConfigured,
      inbound: flags.inboundEmailConfigured,
      problem: flags.emailProviderProblem,

      /**
       * The last thing the provider actually said, when it refused.
       *
       * `outbound: true` means only that a credential is present, and a present
       * API key is not a working one. During a real outage this block reported
       * `provider: resend, outbound: true, problem: null` while Resend was
       * answering 403 "the domain is not verified" to every single send —
       * so the one report built to answer "why did no mail go out" confidently
       * said nothing was wrong.
       *
       * Read from the in-memory failure buffer, so it costs nothing and cannot
       * itself fail. Absence of a failure here is not proof of deliverability;
       * `POST /api/admin/diag/email/self-test` is how that gets proven.
       */
      lastFailure: (() => {
        const recent = recentProviderFailures().find((f) => f.provider === "email");
        return recent ? { at: recent.at, operation: recent.operation, message: recent.message } : null;
      })(),
    },

    /**
     * Which AI provider is active and whether IT is configured.
     *
     * Names and booleans only, never a key. Reported here because "the assistant is
     * down and I have connected AWS" is otherwise unanswerable from outside the
     * container — which is exactly how PulseAssist stayed dead on the live platform.
     */
    ai: {
      provider: flags.aiProvider,
      configured: flags.aiConfigured,
      credentialSource: flags.aiCredentialSource,
    },

    /**
     * Where identity documents go, and whether they survive a redeploy.
     *
     * Names and booleans only — the bucket name is NOT here. It is not a secret
     * in the way a key is, but this endpoint is unauthenticated and naming a
     * bucket to the internet invites people to probe it. Admins get the bucket
     * from /api/admin/diag/storage.
     */
    documentStorage: {
      provider: flags.documentStorageProvider,
      durable: flags.documentStorageDurable,
    },
    // Surfaced because NODE_ENV drives cookie flags (SameSite/Secure), HSTS and
    // logging, and Railway does not set it automatically — a wrong value here is
    // a real misconfiguration that is otherwise invisible from outside.
    // JSON.stringify keeps stray whitespace visible: the live value was
    // "production " with a trailing space, which is impossible to spot unquoted.
    nodeEnv: JSON.stringify(env.NODE_ENV ?? null),
    nodeEnvNormalised: (env.NODE_ENV ?? "").trim().toLowerCase() || "(unset)",
    nodeEnvHasStrayWhitespace: (env.NODE_ENV ?? "") !== (env.NODE_ENV ?? "").trim(),

    // Any switch that makes the platform serve fabricated instead of real data.
    // Surfaced unauthenticated and on purpose: "is anything on this platform
    // fake right now?" must be answerable in one request, because the failure
    // mode is silent by nature. These are booleans, not secrets.
    //
    // `testModeWalletFunding` reports whether test mode is ACTIVE, which is not
    // the same as whether it was requested. It previously read the flag alone, so
    // a production deployment with a stray ALLOW_TEST_MODE=true reported
    // fabricated data as active when — after the environment gate was added — it
    // is refused. Both facts are now reported separately: an operator needs to
    // know the shortcuts are off, AND that their flag is doing nothing.
    fabricatedDataSwitches: {
      /*
       * The EFFECTIVE value, not the raw flag.
       *
       * This read `env.ALLOW_MOCK_CARDS === "true"`, but the adapter's gate is
       * `ALLOW_MOCK_CARDS === "true" && !isProduction`. So a production deployment with a stray
       * flag reported fabricated card details while the cards were entirely real — an
       * investigation into a problem that did not exist, and a report that cries wolf about one
       * switch is a report you stop trusting about the others.
       *
       * Reported as a pair, exactly as `ALLOW_TEST_MODE` is directly below: what is actually
       * happening, and separately whether the operator's flag is doing nothing.
       */
      mockVirtualCards: mockCardsAllowedIn(env),
      mockVirtualCardsRequestedButRefused: mockCardsRefusedIn(env),
      testModeWalletFunding: isTestModeAllowed(env),
      testModeRequestedButRefused: isTestModeRefused(env),
      sandboxPhoneOtpActive: sandboxPhoneOtpIsActive(env),
      /*
       * Deliberately EXCLUDES the sandbox phone code.
       *
       * `anyActive` means "financial data is being fabricated" — mock cards, wallet
       * funding without a real payment. The sandbox phone code fabricates no money;
       * it is a verification bypass, which is a different category of risk with a
       * different remedy. Folding it in here would make `anyActive` true on a
       * deployment where nothing about the money is fake, and the flag would stop
       * meaning anything. It is reported on its own field above instead.
       */
      // Effective values on both sides. A flag the environment refuses is not "active".
      anyActive: mockCardsAllowedIn(env) || isTestModeAllowed(env),
    },

    /*
     * GO-LIVE: is any provider pointing somewhere it should not be?
     *
     * PSB_BASE_URL defaulted to 9PSB's sandbox IP over plain HTTP, so a missing
     * variable in production silently sent every wallet, transfer and bill
     * operation to a test host — which answers exactly like the live one, so
     * nothing looked wrong. The boot now refuses that outright; this reports it
     * from outside the container so it can be checked BEFORE anyone cuts over.
     *
     * Non-empty here means do not go live.
     */
    providerUrlWarnings: providerUrlWarnings(env),
    providerEnvironment: providerEnvironmentReport(env),

    /*
     * BILL ROUTING, VISIBLE FROM OUTSIDE.
     *
     * "Two providers and yet nothing works" was true, and undiagnosable from here: readiness said
     * both providers were configured, which they were, and said nothing about the fact that every
     * bill was being offered to the one that could not complete a vend and stopping there.
     */
    bills: { ...readBillsRouting(), recentVends: flags.recentBillVends ?? [] },

    // WHICH BUILD IS ACTUALLY RUNNING.
    //
    // Railway reports a deploy as "cancelled" when a newer one supersedes it, and
    // a cancelled deploy leaves the PREVIOUS build serving. A green commit status
    // therefore does not prove the current code is live, and there was no way to
    // tell from outside the container — so a merged fix could silently not be
    // deployed. Comparing this commit against the repository HEAD settles it.
    deployment: {
      commit: (env.RAILWAY_GIT_COMMIT_SHA ?? env.VERCEL_GIT_COMMIT_SHA ?? env.GIT_COMMIT_SHA ?? "(unknown)").slice(0, 40),
      branch: env.RAILWAY_GIT_BRANCH ?? env.VERCEL_GIT_COMMIT_REF ?? "(unknown)",
      startedAt: PROCESS_STARTED_AT,
      uptimeSeconds: Math.round(process.uptime()),
    },
    // Feature-level rollups, so a caller need not know which env vars combine
    // to make a given feature work.
    features: {
      walletsAndTransfers: configured.database && configured.psbWaas,
      inboundBankFunding: configured.psbWaas && configured.psbInboundWebhook,
      /*
       * ANY provider that can actually vend — not 9PSB specifically.
       *
       * This was `configured.psbVas && configured.psbVasDebitAccount`, which described one
       * vendor's credentials rather than the feature it is named after. With a single provider
       * those were the same statement; with three they are not, and the same mistake was already
       * caught and fixed on `virtualCards` when Swerv arrived.
       *
       * 9PSB needs BOTH its VAS keys and a debit account, because the keys authenticate happily
       * while a missing debit account throws at vend time. VTpass and Flutterwave need only their
       * credentials. Note this reports whether bills work AT ALL: VTpass alone would cover airtime
       * and data but not electricity or cable, which is why the per-provider checks stay visible
       * rather than being collapsed into this one line.
       */
      bills:
        (configured.psbVas && configured.psbVasDebitAccount) ||
        configured.vtpass ||
        configured.flutterwave,
      cardFunding: configured.flutterwave && configured.flutterwaveWebhookSecret,
      /*
       * Any issuer, not one vendor specifically.
       *
       * This named the previous issuer's credential, so a deployment issuing perfectly well
       * through Swerv reported its virtual cards as DOWN — and a deployment holding only the
       * old key reported them UP even though that provider was retired and
       * `providerConfigured` refused it. The flag described one vendor's credential rather
       * than the feature it is named after.
       */
      virtualCards: configured.cardIssuing,
      otpDelivery: configured.sms || configured.email,
      // Tier 3 needs somewhere durable to keep the proof-of-address document.
      // Without it the upload succeeds and the evidence is gone by review time.
      kycTier3Review: configured.database && configured.documentStorage,
    },
    checks,
    missing,
    blockingCount: missing.filter((m) => m.blocking).length,
    note: "Booleans only — no secret values are returned. Security switches are reported separately at /api/admin/diag/security-config (admin only).",
  };
}

// ─── Security configuration review (admin-only) ───────────────────────────────

export interface SecurityConfigReport {
  nodeEnv: string;
  testModeEnabled: boolean;
  adminPortalKeySet: boolean;
  /** Whether the admin panel is restricted to its own hostname. */
  adminHostConfigured: boolean;
  adminResetSecretSet: boolean;
  sessionSecretSet: boolean;
  kycEncryptionKeySet: boolean;
  flutterwaveMode: "live" | "test" | "unconfigured";
  /**
   * What a card request actually does.
   *
   * "fabricated" — invented locally, cannot transact (ALLOW_MOCK_CARDS=true).
   * "provider-live" — real issuance against the issuer's live credentials.
   * "provider-test" — reaches the issuer's test environment. Still a real API call, so
   *   contract errors surface here; it is not local mocking.
   * "disabled" — no credentials; issuance fails rather than inventing a card.
   *
   * Reported because readiness shows the issuer as `configured: true` for three of these
   * four, and they differ in whether a customer's card request touches live financial
   * infrastructure.
   *
   * Named after the ROLE. It used to carry the vendor's name, which meant a change of issuer
   * renamed a field in the admin diagnostic — and while the field still carried the old
   * vendor's name it was being computed from that vendor's key, so it answered "disabled"
   * on a deployment issuing cards perfectly well through Swerv.
   */
  cardIssuerMode: "provider-live" | "provider-test" | "fabricated" | "disabled";
  /**
   * What actually happens to an uploaded identity document.
   *
   * "s3" — written to object storage; survives a redeploy.
   * "local-disk-ephemeral" — written to the container filesystem in production,
   *   where it is destroyed on the next deploy. Silent data loss.
   * "local-disk" — the same thing outside production, where it is expected.
   *
   * In this report rather than the public one because it names a concrete way to
   * make customer KYC evidence disappear.
   */
  documentStorageMode: "s3" | "local-disk" | "local-disk-ephemeral";
  corsOrigins: string;
  warnings: string[];
  productionSafe: boolean;
}

/**
 * Deliberately NOT part of the public readiness report: disclosing that a
 * test-mode funding bypass is active, or that an admin key is unset, materially
 * helps an attacker. Returns no secret values — only whether each is present and
 * whether lengths meet the minimums the code enforces.
 */
export function computeSecurityConfig(
  env: NodeJS.ProcessEnv,
  flutterwave: { enabled: boolean; isLive: boolean },
  /**
   * The CURRENT card issuer's credential state, passed in by the route.
   *
   * Named after the role for the same reason as `cardIssuerMode`: this parameter used to be
   * the retired vendor's flags, so after the switch to Swerv the caller kept handing over a
   * key nobody used and the report described the wrong provider.
   */
  cardIssuer: { enabled: boolean; isLive: boolean } = { enabled: false, isLive: false },
  documentStorage: { provider: string; durable: boolean } = { provider: "local-disk", durable: false },
): SecurityConfigReport {
  const sessionSecret = env.SESSION_SECRET ?? "";
  const kycKey = env.KYC_ENCRYPTION_KEY ?? "";
  const resetSecret = env.ADMIN_RESET_SECRET ?? "";
  const testMode = env.ALLOW_TEST_MODE === "true";
  const isProd = env.NODE_ENV === "production";

  const warnings: string[] = [];
  if (testMode) {
    warnings.push(
      "ALLOW_TEST_MODE=true — wallet funding can be credited WITHOUT a real payment (capped at ₦1,000,000). " +
      "Acceptable for sandbox testing; remove it before taking real customer money.",
    );
  }
  // adminPortalKeyGuard and its ADMIN_PORTAL_KEY are now DELETED rather than
  // described as ineffective — a control that does not run should not be in the tree
  // at all. Hostname separation (ADMIN_HOST) and the pulse_admin_session cookie
  // replace it, and both actually execute.
  if (env.ADMIN_PORTAL_KEY) {
    warnings.push(
      "ADMIN_PORTAL_KEY is set but is no longer read by anything — adminPortalKeyGuard has " +
      "been removed. Set ADMIN_HOST to restrict the admin panel to its own hostname, and " +
      "delete this variable."
    );
  }
  // Hostname separation is opt-in, so its absence is worth reporting: without it the
  // admin panel is served from the same host as the customer app.
  if (!(env.ADMIN_HOST ?? "").trim()) {
    warnings.push(
      "ADMIN_HOST is unset — /admin, /admin-login and /api/admin/* are served from the same " +
      "host as the customer app. Set it (e.g. admin.pulsepay.com.ng) so the customer origin " +
      "returns 404 for the admin surface."
    );
  }
  if (!sessionSecret) {
    warnings.push("SESSION_SECRET is unset — sessions are not safely signed.");
  } else if (sessionSecret.length < 32) {
    warnings.push(`SESSION_SECRET is only ${sessionSecret.length} chars; use at least 32.`);
  }
  if (kycKey.length > 0 && kycKey.length < 32) {
    warnings.push(`KYC_ENCRYPTION_KEY is only ${kycKey.length} chars; use at least 32.`);
  }
  if (resetSecret && resetSecret.length < 24) {
    warnings.push(`ADMIN_RESET_SECRET is only ${resetSecret.length} chars; the force-reset route requires 24+ and will stay disabled.`);
  }
  if (flutterwave.enabled && !flutterwave.isLive) {
    warnings.push("Flutterwave is using a TEST key — card charges are not real. Expected during sandbox testing.");
  }
  // Fabricated-data switches. These must be impossible to leave on by accident:
  // mock card issuance previously activated silently on any non-`live_` issuer key,
  // so the entire virtual-card product was fake while diagnostics reported the
  // provider as healthy. Production still holds four `MOCK-` cards from that era.
  if (mockCardsAllowedIn(env)) {
    warnings.push(
      "ALLOW_MOCK_CARDS=true — virtual cards are FABRICATED. The PAN and CVV shown to " +
      "customers belong to no real card and cannot transact. Remove before production.",
    );
  }
  /*
   * The flag is set and the environment is refusing it.
   *
   * Still worth a warning, for the same reason `ALLOW_TEST_MODE` gets one: nothing is being
   * fabricated, so this is not an incident — but the operator believes something about this
   * deployment that is not true, and a flag left lying around is one `NODE_ENV` change away
   * from mattering.
   */
  if (mockCardsRefusedIn(env)) {
    warnings.push(
      "ALLOW_MOCK_CARDS=true but NODE_ENV=production, so it is being REFUSED — cards are " +
      "real. Nothing is fabricated. Remove the flag: it is inert here but not in staging.",
    );
  }
  /*
   * Which issuing environment cards point at, and whether it agrees with the
   * rest of the platform.
   *
   * A live issuing key alongside a test-mode funding bypass is the dangerous
   * combination: the operator believes the deployment is a sandbox because
   * payments are test-mode, while every card request reaches real issuing
   * infrastructure. Neither readiness nor this report said which environment
   * cards used, so there was no way to notice either way.
   */
  if (cardIssuer.enabled && cardIssuer.isLive && (testMode || (flutterwave.enabled && !flutterwave.isLive))) {
    warnings.push(
      "MIXED ENVIRONMENTS — the card issuer holds LIVE credentials while the rest of the " +
      "platform is in test mode. Card requests reach real issuing infrastructure. Use the " +
      "issuer's test credentials for sandbox work, or take the platform out of test mode.",
    );
  }

  /*
   * Silent, permanent loss of AML records is the most severe thing this report
   * can find, so it is worded as bluntly as it deserves.
   *
   * Deliberately keyed on `durable` rather than on the provider name: a
   * deployment with S3 selected but a bucket it cannot write to is not durable
   * either, and the operator needs to hear about that in the same sentence.
   */
  if (isProd && !documentStorage.durable) {
    warnings.push(
      "KYC DOCUMENTS ARE NOT DURABLE — identity documents are written to the container " +
      "filesystem, which Railway destroys on every deploy and restart. Uploaded passports, " +
      "licences and utility bills are being permanently lost while the database keeps " +
      "pointing at them, and these are AML records with a retention obligation. " +
      "Set KYC_S3_BUCKET and verify with POST /api/admin/diag/storage/self-test.",
    );
  }

  return {
    nodeEnv: env.NODE_ENV ?? "(unset)",
    testModeEnabled: testMode,
    adminPortalKeySet: !!env.ADMIN_PORTAL_KEY,
    adminHostConfigured: !!(env.ADMIN_HOST ?? "").trim(),
    adminResetSecretSet: !!resetSecret,
    sessionSecretSet: !!sessionSecret,
    kycEncryptionKeySet: !!kycKey,
    flutterwaveMode: flutterwave.enabled ? (flutterwave.isLive ? "live" : "test") : "unconfigured",
    // Effective, like every other mock-cards read in this file: a flag production refuses does
    // not make the issuing mode "fabricated", and reporting it as such sends an operator
    // hunting for fake cards that are in fact real.
    cardIssuerMode: mockCardsAllowedIn(env)
      ? "fabricated"
      : !cardIssuer.enabled
        ? "disabled"
        : cardIssuer.isLive
          ? "provider-live"
          : "provider-test",
    documentStorageMode:
      documentStorage.provider === "s3" && documentStorage.durable
        ? "s3"
        : isProd
          ? "local-disk-ephemeral"
          : "local-disk",
    corsOrigins: env.CORS_ORIGINS ?? "(unset)",
    warnings,
    productionSafe: warnings.length === 0,
  };
}
