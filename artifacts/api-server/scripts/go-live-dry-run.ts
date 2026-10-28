/**
 * "If I set PROVIDER_ENV=live right now, what would break?"
 *
 * ## Why this exists
 *
 * Going live is designed to be a key swap and nothing else: set `PROVIDER_ENV=live`, replace the
 * provider keys, deploy. The guards that make that safe all fail CLOSED — `resolveProviderBaseUrl`
 * and `assertProviderUsable` throw on the first call that contradicts the declaration, rather than
 * quietly sending real customer money to a test system.
 *
 * Failing closed is right, and it has one operational cost: the list of things that would refuse is
 * discovered one exception at a time, in production, by customers. `/api/diag/readiness` reports the
 * CURRENT declaration honestly, but nothing answers the question an operator actually has the day the
 * live credentials arrive — which is the hypothetical one.
 *
 * So this runs every one of those guards against `{ ...process.env, PROVIDER_ENV: "live" }` and prints
 * what each would do. It changes nothing, calls no provider, and touches no database.
 *
 * ## It restates no rules
 *
 * Deliberately, and this is the point of the file rather than a detail of it. Every judgement here
 * comes from the same function the running server uses:
 *
 *   · `assertProviderUsable` — the swerv/vtpass/flutterwave host gate, verbatim, including its message
 *   · `providerUrlWarnings`  — the 9PSB URL checks, which already annotate themselves with
 *                              "PROVIDER_ENV=live, so calls are REFUSED"
 *   · `resolveProviderHost`  — where each provider would actually point
 *
 * A dry run that reimplemented the rules would drift from them, and would then be worse than nothing:
 * it would report a clean go-live for a deployment that is about to refuse every call. If a guard
 * changes, this output changes with it, because it IS the guard.
 *
 * ## Usage
 *
 *   pnpm run go-live:dry-run
 *
 * Against a deployed environment, with its real variables injected and nothing else running:
 *
 *   run as a one-off ECS task in the target environment: pnpm run go-live:dry-run
 *
 * Exits non-zero when anything would refuse, so it can become a release gate.
 */

import { providerUrlWarnings } from "../src/env";
import {
  PROVIDER_HOSTS,
  assertProviderUsable,
  declaredProviderEnvironment,
  providerEnvironmentReport,
  type ProviderKey,
} from "../src/payment/config/providerEnvironment";

/** The environment as it would be after the one variable is changed. Never written back. */
const hypothetical: NodeJS.ProcessEnv = { ...process.env, PROVIDER_ENV: "live" };

const refusals: string[] = [];
const notes: string[] = [];

function heading(text: string): void {
  console.log(`\n${text}\n${"─".repeat(text.length)}`);
}

// ── Where things stand ───────────────────────────────────────────────────────

heading("Declared position");

const now = declaredProviderEnvironment(process.env);
console.log(`  PROVIDER_ENV        ${JSON.stringify(process.env.PROVIDER_ENV ?? null)} → declared "${now}"`);
console.log(`  NODE_ENV            ${JSON.stringify(process.env.NODE_ENV ?? null)}`);
if (!process.env.PROVIDER_ENV) {
  /*
   * Unset and `sandbox` behave identically, and that is by design — "a deployment that forgets to
   * declare itself gets the safe one". They differ in what a reader can conclude: an explicit
   * `sandbox` is a stated position that this deployment is still being validated, while an absence is
   * indistinguishable from having forgotten. Worth saying, not worth refusing over.
   */
  notes.push(
    'PROVIDER_ENV is unset. It behaves as "sandbox", which is the safe default, but setting it ' +
      'explicitly to "sandbox" turns an absence into a stated position — readiness then shows a ' +
      "deliberate choice rather than a possible oversight.",
  );
}

// ── What each provider would resolve to ──────────────────────────────────────

heading('Under PROVIDER_ENV="live", each provider host');

const report = providerEnvironmentReport(hypothetical);
for (const key of Object.keys(PROVIDER_HOSTS) as ProviderKey[]) {
  const spec = PROVIDER_HOSTS[key];
  const resolved = report.providers[key]!;
  const source = resolved.overridden ? `explicit ${spec.envVar}` : "live default";

  try {
    assertProviderUsable(key, hypothetical);
    console.log(`  ✓ ${key.padEnd(12)} ${resolved.url}   (${source})`);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.log(`  ✗ ${key.padEnd(12)} ${resolved.url}   (${source})`);
    console.log(`      REFUSED: ${message}`);
    refusals.push(`${key}: ${message}`);
  }
}

/*
 * Flutterwave shares one host between environments, so no URL check can speak for it — the secret key
 * is what differs. `resolveProviderHost` excludes it from mismatch detection for that reason, which
 * means a clean line above is not evidence about Flutterwave. Said out loud rather than left as a
 * silent pass.
 */
notes.push(
  "Flutterwave uses the same host for both environments, so its line above proves nothing about " +
    "which environment it is in. `paymentConfig.flutterwave.isLive` reads the secret key instead — " +
    "check that the live key is in place separately.",
);

// ── The 9PSB URLs, which are guarded by variable rather than by host table ───

heading('Under PROVIDER_ENV="live", the provider URL checks');

const warningsNow = providerUrlWarnings(process.env);
const warningsLive = providerUrlWarnings(hypothetical);

if (warningsLive.length === 0) {
  console.log("  ✓ no provider URL would be refused or warned about");
} else {
  for (const w of warningsLive) {
    /*
     * `providerUrlWarnings` appends "— PROVIDER_ENV=live, so calls are REFUSED" itself when the
     * declaration makes a warning into a refusal. That string is the guard's own verdict, so it is
     * what decides the exit code rather than any judgement made here.
     */
    const isRefusal = w.includes("REFUSED");
    console.log(`  ${isRefusal ? "✗" : "!"} ${w}`);
    if (isRefusal) refusals.push(w);
  }
}

if (warningsNow.length > 0) {
  console.log(`\n  (${warningsNow.length} of these are already being logged as warnings today.)`);
}

// ── Verdict ──────────────────────────────────────────────────────────────────

heading("Verdict");

if (notes.length > 0) {
  for (const n of notes) console.log(`  · ${n}\n`);
}

if (refusals.length === 0) {
  console.log("  READY — nothing in this environment would refuse a call under PROVIDER_ENV=live.");
  console.log("  Credentials are a separate question: this checks hosts and declarations, not keys.");
  process.exit(0);
}

console.log(`  NOT READY — ${refusals.length} thing(s) would refuse every call through them:\n`);
for (const [i, r] of refusals.entries()) {
  console.log(`   ${i + 1}. ${r}\n`);
}
console.log(
  "  Each of those is a hard refusal at first use, not a warning. Flipping the declaration before\n" +
    "  they are fixed would stop customers transacting through the affected provider.",
);
process.exit(1);
