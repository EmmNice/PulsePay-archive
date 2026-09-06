/**
 * VTpass credential matrix — which header combination does this account actually accept?
 * ─────────────────────────────────────────────────────────────────────────────
 * A five-second check, so credentials can be iterated on without running the full smoke suite.
 *
 * ── READ-ONLY BY CONSTRUCTION, AND THAT IS THE POINT ─────────────────────────
 *
 * It only ever calls `/api/balance` and `/api/requery`. Neither vends. It deliberately does NOT
 * touch `/api/pay`, because the whole purpose is to run it against credentials that MIGHT be valid —
 * and a credential checker that buys airtime when it succeeds is a trap. For the same reason it is
 * safe against the live host, so it can answer "are these live keys?" directly.
 *
 * ── WHY A MATRIX RATHER THAN ONE CALL ────────────────────────────────────────
 *
 * VTpass's documented rule — GET takes `api-key` + `public-key`, POST takes `api-key` +
 * `secret-key` — is not universal. `/api/balance` is a GET that refuses `public-key` at the
 * middleware layer while accepting the secret pair at the application layer, which is a real bug we
 * shipped by following the documentation. So when credentials fail, "which combination works?" is a
 * more useful question than "do these work?", and the answer distinguishes a bad key from a wrong
 * header rule.
 *
 * The rejection SHAPE is the signal:
 *   {"code":"087",…}        → reached their application layer and was judged there
 *   "Invalid Credentials."  → refused earlier, by middleware, before being considered
 *
 * Run:
 *   VTPASS_API_KEY=… VTPASS_PUBLIC_KEY=PK_… VTPASS_SECRET_KEY=SK_… \
 *     pnpm --filter @workspace/scripts run vtpass:auth
 */

const BASE = (process.env.VTPASS_BASE_URL ?? "https://sandbox.vtpass.com").replace(/\/+$/, "");
const API_KEY = process.env.VTPASS_API_KEY ?? "";
const PUBLIC_KEY = process.env.VTPASS_PUBLIC_KEY ?? "";
const SECRET_KEY = process.env.VTPASS_SECRET_KEY ?? "";
const TIMEOUT_MS = 20000;

if (!API_KEY && !PUBLIC_KEY && !SECRET_KEY) {
  console.error(
    "\n  Set at least one of VTPASS_API_KEY, VTPASS_PUBLIC_KEY, VTPASS_SECRET_KEY.\n" +
      "  This check is read-only — it never calls /api/pay — so it is safe against live too.\n",
  );
  process.exit(1);
}

/** Shape only. A length and a prefix catch a truncated paste without printing the secret. */
function describe(name: string, value: string): string {
  if (!value) return `${name}=<unset>`;
  const prefix = value.slice(0, 3);
  return `${name}=${prefix}… len=${value.length}${/\s/.test(value) ? " ⚠ CONTAINS WHITESPACE" : ""}`;
}

type Combo = { label: string; headers: Record<string, string> };

const COMBOS: Combo[] = [
  { label: "api-key only", headers: { "api-key": API_KEY } },
  { label: "api-key + public-key", headers: { "api-key": API_KEY, "public-key": PUBLIC_KEY } },
  { label: "api-key + secret-key", headers: { "api-key": API_KEY, "secret-key": SECRET_KEY } },
  {
    label: "all three",
    headers: { "api-key": API_KEY, "public-key": PUBLIC_KEY, "secret-key": SECRET_KEY },
  },
  // Basic auth is VTpass's older scheme and is still selectable on the profile. Included so a
  // deployment whose API AUTHENTICATION TYPE excludes keys can be identified rather than guessed at.
  ...(process.env.VTPASS_EMAIL && process.env.VTPASS_PASSWORD
    ? [
        {
          label: "basic auth (email:password)",
          headers: {
            Authorization:
              "Basic " +
              Buffer.from(`${process.env.VTPASS_EMAIL}:${process.env.VTPASS_PASSWORD}`).toString("base64"),
          },
        },
      ]
    : []),
];

interface Probe {
  name: string;
  path: string;
  method: "GET" | "POST";
  body?: unknown;
}

const PROBES: Probe[] = [
  { name: "GET  /api/balance", path: "/api/balance", method: "GET" },
  {
    name: "POST /api/requery",
    path: "/api/requery",
    method: "POST",
    /*
     * A reference that cannot exist. A VALID credential answers `015 INVALID REQUEST ID` — which is
     * a SUCCESSFUL authentication reporting an unknown reference, and therefore the signal we want.
     * Nothing is vended either way.
     */
    body: { request_id: "000000000000AUTHCHECK" },
  },
];

async function probe(p: Probe, c: Combo) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(`${BASE}${p.path}`, {
      method: p.method,
      headers: {
        ...c.headers,
        ...(p.method === "POST" ? { "Content-Type": "application/json" } : {}),
        Accept: "application/json",
      },
      body: p.body ? JSON.stringify(p.body) : undefined,
      signal: controller.signal,
    });
    const raw = await res.text();
    let parsed: any = null;
    try {
      parsed = raw ? JSON.parse(raw) : null;
    } catch {
      /* left null — an unparseable body is itself the finding */
    }
    const code = parsed?.code == null ? null : String(parsed.code);
    const authOk = res.ok && code !== "087";
    const verdict = authOk
      ? `✅ AUTHENTICATED${code ? ` (code ${code})` : ""}`
      : code === "087"
        ? "❌ 087 INVALID CREDENTIALS (reached their app layer)"
        : parsed === null
          ? `❌ refused early — ${JSON.stringify(raw).slice(0, 48)}`
          : `❌ HTTP ${res.status} code ${code ?? "none"}`;
    return { verdict, authOk };
  } catch (err: any) {
    return {
      verdict: err?.name === "AbortError" ? "⏱ timed out" : `⚠ ${String(err?.message ?? err)}`,
      authOk: false,
    };
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  console.log(`\nVTpass credential matrix — ${BASE}`);
  console.log(`  ${describe("api-key", API_KEY)}`);
  console.log(`  ${describe("public-key", PUBLIC_KEY)}`);
  console.log(`  ${describe("secret-key", SECRET_KEY)}`);
  console.log("  read-only: /api/balance and /api/requery only, never /api/pay");
  console.log("=".repeat(78));

  let anyOk = false;
  for (const p of PROBES) {
    console.log(`\n${p.name}`);
    for (const c of COMBOS) {
      const { verdict, authOk } = await probe(p, c);
      anyOk = anyOk || authOk;
      console.log(`  ${c.label.padEnd(30)} ${verdict}`);
    }
  }

  console.log("\n" + "=".repeat(78));
  if (anyOk) {
    console.log("At least one combination authenticated. Use that pairing and re-run vtpass:smoke.\n");
    return;
  }
  console.log(
    "No combination authenticated on this host.\n\n" +
      "  This is an account-side prerequisite, not a code problem. In order of likelihood:\n" +
      "    1. Press SUBMIT under API AUTHENTICATION TYPE. A dropdown reading 'All' is only form\n" +
      "       state — the setting is not saved until the button is pressed.\n" +
      "    2. Regenerate the public/secret pair and copy ALL THREE keys in one sitting. The pair dies\n" +
      "       the moment a new one is generated, so an api-key copied earlier may not match.\n" +
      "    3. Confirm these are the SANDBOX profile's keys if you are testing sandbox.vtpass.com.\n" +
      "    4. Confirm they are the BILLS keys, not the Messaging dashboard's own PK_/SK_ pair.\n\n" +
      "  If the profile is set to Basic Auth only, set VTPASS_EMAIL and VTPASS_PASSWORD and re-run —\n" +
      "  this will then test that scheme too and say so.\n",
  );
  process.exitCode = 2;
}

main().catch((err) => {
  console.error(`\n  Auth check failed: ${String(err?.message ?? err)}\n`);
  process.exit(1);
});


/*
 * Marks this file as a MODULE rather than a global script.
 *
 * Without it TypeScript treats a file with no imports or exports as a global script, so
 * `API_KEY`, `TIMEOUT_MS` and friends collide with the identically-named constants in
 * vtpass-sandbox-smoke.ts — two standalone scripts that never reference each other fail to
 * compile together. `export {}` is the minimal, standard way to say "this is its own scope".
 */
export {};
