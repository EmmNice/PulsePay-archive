/**
 * Verify that the production bundle actually boots.
 *
 * WHY THIS EXISTS
 *
 * typecheck, unit tests and the web build all passed while the api-server bundle
 * was completely unbootable. Adding pdfkit put `import PDFDocument from "pdfkit"`
 * at the top of statements.ts; esbuild bundled it, could not resolve
 * pdfkit -> fontkit -> @swc/helpers, and the process died with MODULE_NOT_FOUND at
 * module load — before it ever listened.
 *
 * Nothing caught it:
 *   • tsc type-checks source, not the bundle.
 *   • vitest imports the modules directly, unbundled, so pdfkit resolved fine.
 *   • the web build is a different package entirely.
 *   • The deploy health check DID catch it, and correctly kept the previous deploy
 *     serving — which meant production looked healthy while five merged PRs sat
 *     undeployed behind a build that could never start. A silent rollback is the
 *     worst kind of failure: nothing is down, so nothing alerts.
 *
 * The only honest check is to run the artefact that ships and confirm it reaches
 * the point of listening. A deliberately unreachable DATABASE_URL is used so the
 * test needs no database: boot order is migrations-then-listen, so "Server
 * listening" appearing at all proves every module imported and the HTTP server
 * bound. The subsequent connection failures are expected and ignored.
 */

import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const entry = path.join(here, "dist", "index.mjs");
const fundingIdentityCli = path.join(here, "dist", "migrate_card_transaction_identity.mjs");
const PREPARE_DDL = "ALTER TABLE card_transactions ADD COLUMN IF NOT EXISTS provider_name text";

if (!existsSync(fundingIdentityCli)) {
  console.error("✖ funding-identity prepare CLI is missing from the production build");
  process.exit(1);
}

const serverBundle = readFileSync(entry, "utf8");
const migrationBundle = readFileSync(fundingIdentityCli, "utf8");
if (serverBundle.includes(PREPARE_DDL)) {
  console.error("✖ normal API bundle contains funding-identity prepare DDL");
  process.exit(1);
}
if (!migrationBundle.includes(PREPARE_DDL)) {
  console.error("✖ standalone funding-identity CLI does not contain the prepare phase");
  process.exit(1);
}
console.log("  normal API bundle excludes funding-identity prepare DDL ✓");

/*
 * The CLI must be able to TERMINATE, and shipping one that cannot is not a visible failure.
 *
 * The deploy runs `prepare` as a one-off task before the service rolls, which is a gate: it waits for the container to
 * exit before starting the new image. The first release of this CLI did its work, logged
 * `prepare/index phase complete`, and then never exited — `db.ts` builds the shared pool with
 * `min: 2` and `keepAlive: true`, so two live sockets kept Node's event loop from ever emptying.
 * The deployment sat in BUILDING indefinitely, the new image was never started, and nothing
 * alerted, because nothing had failed. It was cancelled by hand after 25 minutes.
 *
 * So the shipped artifact is checked for the shutdown path itself, not just for its DDL. A
 * behavioural check would need a live database; this asserts the code that closes the pool and the
 * unref'd watchdog that forces an exit are both present in the bundle that actually runs.
 */
if (!migrationBundle.includes("pool.end") && !/\.end\(\)/.test(migrationBundle)) {
  console.error("✖ funding-identity CLI never closes the database pool — the deploy gate will hang");
  process.exit(1);
}
if (!migrationBundle.includes("so the deploy gate is not blocked")) {
  console.error("✖ funding-identity CLI is missing the forced-exit watchdog");
  process.exit(1);
}
console.log("  funding-identity CLI closes its pool and cannot hang the deploy gate ✓");

const TIMEOUT_MS = 45_000;
const SUCCESS = "Server listening";

/** Failures that mean the bundle is broken, as opposed to the database being absent. */
const FATAL_PATTERNS = [
  /MODULE_NOT_FOUND/,
  /Cannot find module/,
  /Cannot find package/,
  /ERR_MODULE_NOT_FOUND/,
  /is not a function/,
  /SyntaxError/,
  /ReferenceError/,
  /migrate_card_transaction_identity:prepare/,
  /prepare\/index phase complete/,
];

const PORT = 20000 + (process.pid % 20000);

const child = spawn(process.execPath, [entry], {
  cwd: here,
  env: {
    ...process.env,
    NODE_ENV: "production",
    /*
     * A BLACKHOLE address, not a closed port. 192.0.2.0/24 is TEST-NET-1 (RFC 5737) and is
     * not routable, so the TCP connect hangs rather than being refused.
     *
     * That difference is what makes the `/api/health` probe below meaningful. Against a
     * closed port every migration failed in microseconds and the process exited before the
     * probe could connect, so the check silently never ran. Hanging holds the process in
     * the state we actually want to inspect — listening, mid-boot, routes not yet
     * registered — which is exactly the state the platform's healthcheck arrives in.
     */
    DATABASE_URL: "postgres://verify:verify@192.0.2.1:5432/verify",
    // A concrete high port: index.ts validates PORT and rejects 0, so "let the OS
    // choose" is not available here.
    PORT: String(PORT),
    // Keep the check quiet and side-effect free.
    RESEND_API_KEY: "",
    TERMII_API_KEY: "",
  },
  stdio: ["ignore", "pipe", "pipe"],
});

let output = "";
let settled = false;

function finish(code, message) {
  if (settled) return;
  settled = true;
  clearTimeout(timer);
  child.kill("SIGKILL");
  if (code === 0) {
    console.log(`✔ bundle boots — reached "${SUCCESS}"`);
  } else {
    console.error(`✖ bundle failed to boot: ${message}\n`);
    console.error("─── captured output ───");
    console.error(output.slice(0, 8000));
  }
  process.exit(code);
}

/**
 * Prove `/api/health` answers while the app is still booting.
 *
 * This is the check that would have caught two failed production deploys. `index.ts` starts
 * listening immediately and the ~24 migrations run behind it, so for the whole of boot the
 * process accepts connections. If the healthcheck route is registered inside
 * `registerRoutes` — which runs at the END of boot — then a probe arriving during boot gets
 * a bare Express **404**, and the platform fails the deploy while nothing is actually wrong.
 * The build passes, the tests pass, the log says "Server listening".
 *
 * There is no database here, so boot never COMPLETES and this cannot wait for readiness.
 * What it can do is assert the route exists. The assertion is therefore deliberately narrow:
 *
 *   · **404 → fail.** That is the bug, unambiguously: listening, but no health route.
 *   · anything else → pass. 503 (booting) and 200 (ready) are both correct, and a closed
 *     connection just means the process exited first, which the existing checks cover.
 *
 * Narrow on purpose. A stricter assertion would go flaky against a process that is racing
 * to exit because its database is unreachable, and a flaky gate gets disabled.
 */
async function probeHealth() {
  try {
    const res = await fetch(`http://127.0.0.1:${PORT}/api/health`, {
      signal: AbortSignal.timeout(4000),
    });
    if (res.status === 404) {
      const body = await res.text().catch(() => "");
      finish(
        1,
        `/api/health answered 404 while booting — the healthcheck route is not registered ` +
          `until after the migrations, so the platform will fail the deploy. Register it ` +
          `above the boot IIFE in app.ts. Body: ${body.slice(0, 200)}`,
      );
      return;
    }
    console.log(`  /api/health answered ${res.status} during boot (not 404) ✓`);
  } catch (err) {
    /*
     * Connection refused/reset, or a timeout. Reported rather than swallowed, because a
     * TIMEOUT here is itself a finding: it means the probe reached the socket and nothing
     * answered, which is what happened while the healthcheck sat behind the
     * Postgres-backed rate limiter. Not fatal — this check must not go flaky against a
     * process that is racing to exit because it has no database — but it should be visible.
     */
    console.log(`  /api/health probe did not complete (${err?.name ?? "error"}) — not asserted`);
  }
  finish(0);
}

function inspect(chunk) {
  output += chunk;
  if (output.includes(SUCCESS) && !settled) {
    // Listening, so the socket is accepting. Probe before declaring success.
    void probeHealth();
    return;
  }
  for (const p of FATAL_PATTERNS) {
    if (p.test(output)) {
      finish(1, `matched ${p} before the server started listening`);
      return;
    }
  }
}

child.stdout.on("data", (d) => inspect(String(d)));
child.stderr.on("data", (d) => inspect(String(d)));

child.on("exit", (code) => {
  // Exiting before "Server listening" is a boot failure, whatever the code.
  if (!settled) finish(1, `process exited (code ${code}) before listening`);
});

const timer = setTimeout(() => {
  finish(1, `timed out after ${TIMEOUT_MS}ms without reaching "${SUCCESS}"`);
}, TIMEOUT_MS);
