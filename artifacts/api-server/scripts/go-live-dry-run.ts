/**
 * Reports what would refuse if PROVIDER_ENV were set to "live" now.
 *
 * Runs the server's own guards (`assertProviderUsable`, `providerUrlWarnings`,
 * `resolveProviderHost`) against `{ ...process.env, PROVIDER_ENV: "live" }` without restating their
 * rules, so the output tracks the guards. Changes nothing, calls no provider, touches no database.
 *
 *   pnpm run go-live:dry-run
 *
 * Run it as a one-off ECS task to check a deployed environment. Exits non-zero when anything would
 * refuse, so it can be used as a release gate.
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

heading("Declared position");

const now = declaredProviderEnvironment(process.env);
console.log(`  PROVIDER_ENV        ${JSON.stringify(process.env.PROVIDER_ENV ?? null)} → declared "${now}"`);
console.log(`  NODE_ENV            ${JSON.stringify(process.env.NODE_ENV ?? null)}`);
if (!process.env.PROVIDER_ENV) {
  /* Unset behaves as `sandbox`; this is a note, not a refusal. */
  notes.push(
    'PROVIDER_ENV is unset. It behaves as "sandbox", which is the safe default, but setting it ' +
      'explicitly to "sandbox" turns an absence into a stated position — readiness then shows a ' +
      "deliberate choice rather than a possible oversight.",
  );
}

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

// Flutterwave uses one host for both environments; only the secret key differs, so the host check
// says nothing about it.
notes.push(
  "Flutterwave uses the same host for both environments, so its line above proves nothing about " +
    "which environment it is in. `paymentConfig.flutterwave.isLive` reads the secret key instead — " +
    "check that the live key is in place separately.",
);

heading('Under PROVIDER_ENV="live", the provider URL checks');

const warningsNow = providerUrlWarnings(process.env);
const warningsLive = providerUrlWarnings(hypothetical);

if (warningsLive.length === 0) {
  console.log("  ✓ no provider URL would be refused or warned about");
} else {
  for (const w of warningsLive) {
    /* `providerUrlWarnings` itself appends "REFUSED" when live makes a warning a refusal. */
    const isRefusal = w.includes("REFUSED");
    console.log(`  ${isRefusal ? "✗" : "!"} ${w}`);
    if (isRefusal) refusals.push(w);
  }
}

if (warningsNow.length > 0) {
  console.log(`\n  (${warningsNow.length} of these are already being logged as warnings today.)`);
}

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
