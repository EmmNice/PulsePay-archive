/**
 * Normalised environment mode.
 *
 * WHY THIS EXISTS
 * ─────────────────────────────────────────────────────────────────────────────
 * The live deployment had NODE_ENV set to `"production "` — with a trailing
 * space. Every `process.env.NODE_ENV === "production"` check in the codebase
 * therefore evaluated FALSE on a production deployment, silently disabling:
 *
 *   - `secure` and `SameSite=None` on the session cookie (oidcAuth.ts), which is
 *     also why the cross-origin admin portal could not use cookies at all
 *   - the HSTS response header (security.ts)
 *   - production logging (lib/logger.ts)
 *   - and, before it was made opt-in, the strict CORS allowlist
 *
 * One invisible character turned off several protections at once, and nothing
 * reported it. Comparing a trimmed value removes the whole class of failure.
 *
 * Trailing whitespace in env vars is a routine copy-paste artefact, so this is a
 * realistic input, not a hypothetical one.
 */

/** Raw value, exactly as configured — useful for diagnostics. */
export const RAW_NODE_ENV = process.env.NODE_ENV ?? "";

/** Whitespace-trimmed, lowercased environment name. */
export const NODE_ENV = RAW_NODE_ENV.trim().toLowerCase();

/**
 * Explicitly a non-production environment, stated by the operator.
 *
 * This is the only thing that can override the hosted-platform signal below, so
 * running locally with NODE_ENV=development behaves exactly as it always has.
 */
const explicitlyNonProduction = NODE_ENV === "development" || NODE_ENV === "test";

/**
 * A signal that we are running on a hosting platform rather than a laptop.
 *
 * Railway injects these into every deployment. They are not configuration anyone
 * has to remember to set, which is the entire point.
 */
const hostedDeployment = !!(
  process.env.RAILWAY_ENVIRONMENT ||
  process.env.RAILWAY_PROJECT_ID ||
  process.env.RAILWAY_SERVICE_ID ||
  process.env.RAILWAY_ENVIRONMENT_NAME
);

/**
 * True when this is a production deployment.
 *
 * Use this instead of comparing `process.env.NODE_ENV` directly, so a stray space
 * or capital letter cannot switch protections off.
 *
 * ## Why NODE_ENV alone is not enough
 *
 * Railway does not set NODE_ENV automatically — it has to be added by hand. Until
 * it is, `NODE_ENV === "production"` is false on a live deployment, and everything
 * keyed off it fails to the development branch:
 *
 *   - session cookies get `secure: false` and `SameSite=Lax`, so the session
 *     cookie for a real customer is transmissible over plaintext and the
 *     cross-origin admin portal breaks;
 *   - HSTS is not sent;
 *   - the CSP ships `'unsafe-inline'` and `'unsafe-eval'`.
 *
 * The trailing-space bug this file was written for was one instance of that
 * class. A MISSING variable is the other, and trimming does not help with it.
 * `resolveSessionSecret()` would not catch it either, because a valid
 * SESSION_SECRET can be set while NODE_ENV is not.
 *
 * So production is now inferred from a positive signal the platform provides,
 * unless the operator has explicitly said otherwise. A deployment cannot end up
 * serving customers with development-grade transport security because somebody
 * forgot to set a variable — and a laptop with nothing set is unaffected, because
 * none of the platform markers exist there.
 */
export const isProduction = NODE_ENV === "production" || (!explicitlyNonProduction && hostedDeployment);

/**
 * True when production was inferred rather than configured, so boot can say so.
 * Not a problem, but the operator should still set the variable: some tooling and
 * dependencies read `process.env.NODE_ENV` directly and cannot be given this.
 */
export const productionInferredFromPlatform = isProduction && NODE_ENV !== "production";

/** True only for explicit local development. */
export const isDevelopment = NODE_ENV === "development";

/** Reports whether the configured value needed cleaning, for startup logging. */
export const nodeEnvHasWhitespace = RAW_NODE_ENV !== RAW_NODE_ENV.trim();


/**
 * Whether sandbox test-mode shortcuts may run.
 *
 * WHY THIS EXISTS
 * ─────────────────────────────────────────────────────────────────────────────
 * `ALLOW_TEST_MODE=true` enables shortcuts that fabricate state a real customer
 * would have to earn: skipping an email OTP, revealing a fixed OTP, crediting a
 * wallet with no payment behind it. Several of those were guarded by
 * `process.env.ALLOW_TEST_MODE === "true"` ALONE.
 *
 * That is not sufficient, and it was not a hypothetical: the live production
 * deployment was found running with `ALLOW_TEST_MODE=true`. `/api/auth/test-verify`
 * was therefore reachable, unauthenticated, in production — anyone could mark any
 * pending account email-verified without ever receiving the OTP. The function
 * that emits the fixed sandbox OTP carried a comment asserting it was
 * "impossible in production, where ALLOW_TEST_MODE is off", which was simply not
 * true of the running system.
 *
 * An operator flag is the wrong single line of defence for something that
 * fabricates identity or money: flags get copied between environments, and the
 * cost of getting it wrong is not symmetric. Requiring the environment to also
 * not be production means a mistaken flag is inert where it matters.
 *
 * Use this for every switch that fabricates state. Do NOT reintroduce a bare
 * `process.env.ALLOW_TEST_MODE === "true"` check.
 */
export const testModeAllowed = isTestModeAllowed(process.env);

/**
 * True when the operator asked for test mode but the environment refuses it.
 * Reported at startup and in the readiness report, so a misconfigured deployment
 * is visible rather than silently behaving differently from what the operator
 * expects.
 */
export const testModeRequestedButRefused = isTestModeRefused(process.env);

/**
 * Same decision, over an injected environment.
 *
 * `computeReadiness` is deliberately a pure function of the env it is handed so
 * the whole configuration matrix is testable. These take the env explicitly so
 * that report and the live constants above cannot diverge.
 */
export function isTestModeAllowed(env: NodeJS.ProcessEnv): boolean {
  return env.ALLOW_TEST_MODE === "true" && !isProductionEnvOf(env);
}

export function isTestModeRefused(env: NodeJS.ProcessEnv): boolean {
  return env.ALLOW_TEST_MODE === "true" && isProductionEnvOf(env);
}

/**
 * The same pair for `ALLOW_MOCK_CARDS`, which fabricates a PAN and CVV.
 *
 * ## Why these exist
 *
 * The effective switch has always been double-gated in
 * `payment/config/PaymentConfig.ts`: `(ALLOW_MOCK_CARDS ?? "false") === "true" && !isProduction`.
 * But the readiness report read the RAW env var, so a production deployment with a stray
 * `ALLOW_MOCK_CARDS=true` announced `mockVirtualCards: true` and warned that card details were
 * fabricated — when the adapter was refusing to mock and the cards were entirely real.
 *
 * That is an error in the alarming direction, which is the safe one, and it still costs an
 * operator an investigation into a problem that does not exist. Worse, it makes the report's
 * other fabrication flags less credible: a panel that cries wolf about one switch is a panel
 * you stop reading.
 *
 * Exactly the treatment `ALLOW_TEST_MODE` already gets above, and for the reason stated there:
 * "Both facts are now reported separately: an operator needs to know the shortcuts are off, AND
 * that their flag is doing nothing."
 *
 * Kept HERE rather than read from `paymentConfig` so `computeReadiness` stays a pure function of
 * the environment it is handed — which is what makes the whole configuration matrix testable.
 * `mockCardsAllowedIn` and `PaymentConfig.mockCardsAllowed` must agree, and
 * `readiness-mock-cards.test.ts` asserts they do.
 */
export function mockCardsAllowedIn(env: NodeJS.ProcessEnv): boolean {
  return (env.ALLOW_MOCK_CARDS ?? "false") === "true" && !isProductionEnvOf(env);
}

export function mockCardsRefusedIn(env: NodeJS.ProcessEnv): boolean {
  return (env.ALLOW_MOCK_CARDS ?? "false") === "true" && isProductionEnvOf(env);
}

/** Trimmed, case-insensitive production check over an injected env. */
function isProductionEnvOf(env: NodeJS.ProcessEnv): boolean {
  return (env.NODE_ENV ?? "").trim().toLowerCase() === "production";
}


/**
 * Provider base URLs, with production refusing sandbox fallbacks.
 *
 * WHY THIS EXISTS
 * ─────────────────────────────────────────────────────────────────────────────
 * `PSB_BASE_URL` and `PSB_VAS_BASE_URL` defaulted to `http://102.216.128.75:9090`
 * — the 9PSB SANDBOX host, over plain HTTP. If the variable was absent or
 * misspelled in production, PulsePay would silently point every wallet, transfer
 * and bill operation at a test host and they would appear to succeed: accounts
 * created, transfers accepted, balances updated. Nothing would surface the
 * mistake, because the sandbox answers exactly like production.
 *
 * That is the single worst go-live failure available to this codebase, and it
 * needed no misconfiguration beyond forgetting one variable.
 *
 * Two rules now:
 *
 *   1. In production a sandbox default is never used. The variable is required,
 *      and its absence stops the boot rather than redirecting money.
 *   2. In production a plaintext `http://` provider URL is refused. Credentials and
 *      customer identity data travel on these connections.
 *
 * Sandbox and local development keep the convenient default, because that is where
 * it is genuinely convenient and where the cost of being wrong is zero.
 */

/** A known sandbox/test host that must never be reached from production. */
const SANDBOX_HOST_MARKERS = ["102.216.128.75", "sandbox", "staging", "uat", "localhost", "127.0.0.1"];

export function looksLikeSandboxUrl(url: string): boolean {
  const lowered = url.toLowerCase();
  return SANDBOX_HOST_MARKERS.some((m) => lowered.includes(m));
}

/**
 * Resolve a provider base URL.
 *
 * @param name       the environment variable name, for error messages
 * @param configured the value read from the environment
 * @param devDefault the fallback used ONLY outside production
 */
export function resolveProviderBaseUrl(
  name: string,
  configured: string | undefined,
  devDefault: string,
): string {
  const value = (configured ?? "").trim();

  /*
   * Read BEFORE the empty-value branch below, and that ordering is the fix for a real hole.
   *
   * `declaredLive` used to be computed further down, after `if (!value) … return devDefault`.
   * So with `PROVIDER_ENV=live` and `PSB_BASE_URL` UNSET, this function returned the
   * hardcoded 9PSB sandbox IP over plaintext HTTP with no throw and no warning — and
   * "forget one variable" is the exact failure the whole guard was written for. The module's
   * own docblock says so: "it needed no misconfiguration beyond forgetting one variable".
   *
   * `isProduction` infers from hosted-platform markers, so a Railway deploy was likely
   * covered in practice; a deployment with NODE_ENV=development and PROVIDER_ENV=live was
   * not. A declaration is a stated position and must be honoured wherever it is made.
   */
  const declaredLive = (process.env.PROVIDER_ENV ?? "").trim().toLowerCase() === "live";

  /*
   * NOTE ON WHEN THIS THROWS
   *
   * Callers must invoke this LAZILY — inside the request path, not at module load.
   * See `lazyProviderBaseUrl` below.
   *
   * Throwing at import time would stop the process before it could serve /health
   * or /api/diag/readiness, so an operator would get a container that dies on
   * startup with the reason only in logs, and no way to ask the running system what
   * was wrong. Failing on first USE keeps the refusal absolute — no request ever
   * reaches a sandbox from production — while still letting the app boot far enough
   * to say why it cannot work.
   */

  if (!value) {
    if (isProduction || declaredLive) {
      throw new Error(
        `${name} is not set. Refusing the call: the development fallback for this variable is a ` +
        `sandbox host (${devDefault}), and using it ${declaredLive ? 'with PROVIDER_ENV="live"' : "in production"} ` +
        `would send real customer money and identity data to a test system that answers exactly ` +
        `like the live one. Set ${name}${declaredLive ? ", or set PROVIDER_ENV=sandbox if this deployment is still being validated" : ""}.`,
      );
    }
    return devDefault;
  }

  /*
   * WHAT IS REFUSED vs WHAT IS SHOUTED ABOUT
   *
   * A deliberately narrow line, drawn after this guard was deployed and the live
   * readiness report showed PSB_BASE_URL already set to a host matching a sandbox
   * marker.
   *
   * REFUSED: only values that can never be a real provider in production —
   * localhost and 127.0.0.1. There is no reading of those that is correct.
   *
   * NOT refused ON `isProduction` ALONE: an IP literal, a plaintext http:// URL, or a
   * hostname containing "sandbox"/"staging"/"uat". Each is very probably wrong, but the
   * code cannot verify which host a given provider serves production from — 9PSB's WaaS
   * is reachable on a bare IP and their own documentation uses one as the example. A
   * refusal based on a guess would stop every customer transacting, which is a worse
   * outcome than the misconfiguration it was trying to prevent.
   *
   * That reasoning is intact and is why the `isProduction`-only path below still warns
   * rather than refuses.
   */
  const unusable = ["localhost", "127.0.0.1"];
  if (isProduction && unusable.some((h) => value.toLowerCase().includes(h))) {
    throw new Error(
      `${name} is set to "${value}", which points at this machine. That cannot be a payment ` +
      `provider on a production deployment. Refusing to start.`,
    );
  }

  /*
   * ── AN EXPLICIT `live` DECLARATION IS NOT A GUESS ────────────────────────────
   *
   * The paragraph above is right that the code cannot infer which host is production.
   * But it does not have to infer anything once the operator has SAID so.
   *
   * `PROVIDER_ENV=live` is a stated position — see payment/config/providerEnvironment.ts,
   * whose entire design goal is "going live is a key swap, and nothing else", and which
   * already refuses sandbox hosts for swerv and vtpass on exactly this basis via
   * `assertProviderUsable`. 9PSB was simply absent from that machinery, so `PROVIDER_ENV`
   * governed every provider except the one moving the most money.
   *
   * Under a declared `live`, a sandbox-marked or plaintext host is no longer ambiguous —
   * it CONTRADICTS the declaration. Refusing is then the safe direction and costs nothing
   * a warning would not also cost, because a deployment in that state is either pointing
   * real customer money at a test system or has mis-declared itself. Both need a human.
   *
   * Sandbox deployments are completely unaffected: `PROVIDER_ENV` unset or `sandbox`
   * keeps the previous warn-only behaviour, which is what makes this safe to land while
   * PulsePay is still validating against 9PSB's sandbox.
   */
  if (declaredLive && looksLikeSandboxUrl(value)) {
    throw new Error(
      `PROVIDER_ENV is "live" but ${name} is "${value}", which carries a sandbox/test marker. ` +
      `Refusing the call rather than sending real customer money and identity data to a test ` +
      `system that answers exactly like the live one. Either set ${name} to the production host ` +
      `the provider gave you, or set PROVIDER_ENV=sandbox if this deployment is still being ` +
      `validated.`,
    );
  }

  if (declaredLive && value.startsWith("http://")) {
    throw new Error(
      `PROVIDER_ENV is "live" but ${name} is a plaintext http:// URL ("${value}"). Provider ` +
      `credentials and customer identity data would travel unencrypted. Refusing the call. Ask ` +
      `the provider for an https endpoint, or set PROVIDER_ENV=sandbox while validating.`,
    );
  }

  if (isProduction && !declaredLive && looksLikeSandboxUrl(value)) {
    console.error(
      `[env] CRITICAL: ${name} is "${value}", which looks like a sandbox or test host, and this ` +
      `is a PRODUCTION deployment. If that is 9PSB's sandbox then real customer money and ` +
      `identity data are going to a test system that answers exactly like the live one. ` +
      `Confirm the production host with the provider, then set PROVIDER_ENV=live — which makes ` +
      `this a hard refusal instead of this warning. Not refused automatically here because a ` +
      `wrong refusal would stop every customer transacting.`,
    );
  }

  if (isProduction && !declaredLive && value.startsWith("http://")) {
    console.error(
      `[env] CRITICAL: ${name} is a plaintext http:// URL ("${value}") on a production deployment. ` +
      `Provider credentials and customer identity data travel over this connection unencrypted. ` +
      `Ask the provider for an https endpoint. Setting PROVIDER_ENV=live makes this a hard ` +
      `refusal instead of this warning.`,
    );
  }

  return value.replace(/\/+$/, "");
}

/**
 * Report, without throwing, whether any provider URL is pointing somewhere it
 * should not be. Used by the readiness endpoint so the problem is visible from
 * outside the container before anyone tries to go live.
 */
/**
 * The value each provider base URL falls back to when the variable is NOT set.
 *
 * ## Why this table has to exist
 *
 * `providerUrlWarnings` used to begin `if (!v) return;` — an unset variable was reported as no
 * problem at all. That is only sound if an unset variable means "unused", and for one provider it
 * does not: `PaymentConfig`'s Swerv getter is a bare
 * `process.env.SWERV_BASE_URL ?? "https://sandbox.swervpay.co/api/v1"`, which never passes through
 * `resolveProviderBaseUrl` and therefore never gets that function's production refusal.
 *
 * The consequence, found by probing the live API with the production credentials: `SWERV_BASE_URL`
 * was unset in production, every card call went to `sandbox.swervpay.co`, and the readiness endpoint
 * reported the card checks as `configured: true` with the only warning naming `PSB_BASE_URL`. A
 * deployment issuing cards against a sandbox looked, from the outside, correctly configured — and
 * that report was used to conclude the card path was healthy.
 *
 * So an unset variable is now judged by what the code will ACTUALLY use. `blank` marks the
 * variables whose absence genuinely disables a provider rather than silently redirecting it.
 *
 * Kept beside the checker rather than imported from `PaymentConfig`, because `readiness.ts` documents
 * at length why it must stay importable without the provider graph or a database.
 * `providerUrlDefaults.test.ts` reads `PaymentConfig.ts` and fails if this table drifts from it.
 */
export const PROVIDER_URL_FALLBACKS: Record<string, string | null> = {
  /* No fallback — an unset PSB_BASE_URL resolves to "" and the caller fails loudly. */
  PSB_BASE_URL: null,
  PSB_VAS_BASE_URL: null,
  /* A SANDBOX host, applied in production with no guard. This is the one that hid. */
  SWERV_BASE_URL: "https://sandbox.swervpay.co/api/v1",
  /* A live host, so an unset variable here is correct rather than dangerous. */
  FLW_BASE_URL: "https://api.flutterwave.com",
  /*
   * Also a SANDBOX default, and this one was not being checked at all — `providerUrlWarnings`
   * iterated a hardcoded list of four names that never included it. Found by the test below, which
   * scans `PaymentConfig` for every `?? "http…"` default rather than trusting this list to be
   * complete. VTPass serves airtime, data, cable and electricity, so an unnoticed sandbox here means
   * every bill vend is a test vend.
   */
  VTPASS_BASE_URL: "https://sandbox.vtpass.com",
  /*
   * Also a SANDBOX default, and it is the reason `staging` sits in `SANDBOX_HOST_MARKERS`: this
   * provider's test host differs from its live one by a `staging-` PREFIX rather than a subdomain, so
   * the marker scan catches it only because prefixes are covered too.
   *
   * An unnoticed sandbox here is less dangerous than the VTpass one above — no real voucher is bought
   * and no customer receives a code that works — but it is the same shape of lie: the deployment looks
   * configured and is selling nothing. The gift-card product ships behind `vouchers_enabled` anyway,
   * so this is the second line rather than the first.
   */
  SUREGIFTS_BASE_URL: "https://staging-onlinebusiness.suregifts.com",
};

/**
 * Report, without throwing, whether any provider URL is pointing somewhere it
 * should not be. Used by the readiness endpoint so the problem is visible from
 * outside the container before anyone tries to go live.
 *
 * Judges the EFFECTIVE url — the one the code will use — not merely the one that was set.
 */
export function providerUrlWarnings(env: NodeJS.ProcessEnv = process.env): string[] {
  const warnings: string[] = [];
  /*
   * Read once, at the top, because BOTH branches below need it now.
   *
   * It used to be computed after the unset branch had already returned, which is what let that branch
   * answer a question about the wrong deployment. See the note inside it.
   */
  const declaredLive = (env.PROVIDER_ENV ?? "").trim().toLowerCase() === "live";

  const check = (name: string) => {
    const v = (env[name] ?? "").trim();

    if (!v) {
      /*
       * Unset. Dangerous only when something takes its place: a fallback that is itself a sandbox
       * host means production is talking to a test system while this variable reads as "not
       * configured", which is precisely how it goes unnoticed.
       */
      const fallback = PROVIDER_URL_FALLBACKS[name];

      /*
       * ── THE TABLE DESCRIBES THE DEFAULT DECLARATION, AND ONLY THAT ────────────
       *
       * `PROVIDER_URL_FALLBACKS` records what an unset variable produces with `PROVIDER_ENV` unset —
       * its own docblock and `providerUrlDefaults.test.ts` both say so, because that is the question
       * readiness usually asks. For the variables governed by `PROVIDER_HOSTS` (a non-null entry here)
       * the effective URL is chosen by the DECLARATION, so under a declared `live` an unset variable
       * resolves to the LIVE host and this table does not describe the deployment at all.
       *
       * Left unfixed, this reported "SWERV_BASE_URL is NOT SET, so the code falls back to
       * sandbox.swervpay.co — production is talking to a test system" for a live deployment where
       * unset means `api.swervpay.co`. Two guards then contradicted each other about one question:
       * `assertProviderUsable` passed the same configuration that this called a sandbox. Found by
       * `scripts/go-live-dry-run.ts`, which runs both against the same hypothetical environment and so
       * puts their answers side by side.
       *
       * A false alarm in a go-live report is not a small thing. This report was once used — by us — to
       * conclude the card path was correctly configured; a check that is trusted and wrong is worse
       * than no check, in whichever direction it is wrong.
       *
       * Expressed as "the table does not apply here" rather than by copying the live URLs into this
       * module, which would be a second copy of the very knowledge the cross-check test exists to stop
       * drifting — and `env.ts` cannot import `providerEnvironment.ts` to read them, because that
       * module imports `looksLikeSandboxUrl` from here.
       */
      if (declaredLive && fallback) return;

      if (fallback && looksLikeSandboxUrl(fallback)) {
        warnings.push(
          `${name} is NOT SET, so the code falls back to ${fallback} — a sandbox host. ` +
            `Production is talking to a test system.`,
        );
      } else if (fallback && fallback.startsWith("http://")) {
        warnings.push(`${name} is NOT SET, so the code falls back to ${fallback}, which is plaintext http://`);
      }
      return;
    }

    /*
     * Under a declared `live`, these are no longer warnings about something that MIGHT be
     * wrong — `resolveProviderBaseUrl` refuses the call outright. Readiness has to say so,
     * because the difference between "we are shouting about this" and "no customer can
     * transact through this provider" is the difference between a note and an outage, and
     * an operator reading the readiness report is entitled to know which one they have
     * BEFORE they flip the declaration.
     */
    const willRefuse = declaredLive ? " — PROVIDER_ENV=live, so calls are REFUSED" : "";

    if (looksLikeSandboxUrl(v)) {
      warnings.push(`${name} points at what looks like a sandbox or local host${willRefuse}`);
    } else if (v.startsWith("http://")) {
      warnings.push(`${name} uses plaintext http://${willRefuse}`);
    }
  };
  for (const name of Object.keys(PROVIDER_URL_FALLBACKS)) {
    check(name);
  }
  return warnings;
}


/**
 * A provider base URL resolved on first use and then cached.
 *
 * Deliberately lazy. Resolving at module load would throw during import on a
 * production deploy with a missing variable, killing the process before it could
 * serve /health or /api/diag/readiness — so the operator gets a container that
 * dies on startup and no way to ask the running system what is wrong. It also
 * breaks the bundle-boot CI gate, which exists precisely to prove the production
 * bundle can start without real credentials.
 *
 * Failing on first use is just as absolute: no request ever reaches a sandbox host
 * from production, because every call site goes through this. The difference is that
 * the app boots, reports itself unhealthy, and names the variable.
 */
export function lazyProviderBaseUrl(
  name: string,
  read: () => string | undefined,
  devDefault: string,
): () => string {
  let cached: string | null = null;
  return () => {
    if (cached !== null) return cached;
    cached = resolveProviderBaseUrl(name, read(), devDefault);
    return cached;
  };
}
