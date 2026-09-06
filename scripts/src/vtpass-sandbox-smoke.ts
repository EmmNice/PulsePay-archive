/**
 * VTpass sandbox smoke test — the six scenarios, against the real sandbox.
 * ─────────────────────────────────────────────────────────────────────────────
 * `vtpass-bills.db.test.ts` covers these against a stub and runs on every commit. This script runs
 * them against VTpass's actual sandbox, because a stub can only prove we handle the shapes we
 * BELIEVE they send. The magic phone numbers below are theirs, from their airtime and data docs:
 *
 *   08011111111   success
 *   201000000000  pending
 *   500000000000  unexpected response
 *   400000000000  no response
 *   300000000000  timeout
 *   anything else failed
 *
 * ── IT VENDS. THAT IS THE POINT, AND WHY IT IS GUARDED ───────────────────────
 *
 * Unlike `GET /api/diag/vtpass`, this is NOT read-only: it calls `/api/pay`. Against the sandbox
 * that spends sandbox float and nothing else. Against LIVE it would buy real airtime with real
 * money, so it refuses to run unless the base URL is a sandbox host — checked on the host, never on
 * NODE_ENV, which on this deployment reads "production" while pointed at a test system.
 *
 * It touches no database and no PulsePay ledger. It talks to VTpass and prints what came back, so
 * the classification rules in `vtpass.ts` can be checked against reality rather than against the
 * documentation.
 *
 * Run:
 *   VTPASS_API_KEY=… VTPASS_PUBLIC_KEY=PK_… VTPASS_SECRET_KEY=SK_… \
 *     pnpm --filter @workspace/scripts exec tsx src/vtpass-sandbox-smoke.ts
 */

const BASE = (process.env.VTPASS_BASE_URL ?? "https://sandbox.vtpass.com").replace(/\/+$/, "");
const API_KEY = process.env.VTPASS_API_KEY ?? "";
const PUBLIC_KEY = process.env.VTPASS_PUBLIC_KEY ?? "";
const SECRET_KEY = process.env.VTPASS_SECRET_KEY ?? "";

const TIMEOUT_MS = Number.parseInt(process.env.VTPASS_SANDBOX_TIMEOUT_MS ?? "20000", 10);

function refuse(why: string): never {
  console.error(`\n  REFUSING TO RUN: ${why}\n`);
  process.exit(1);
}

if (!API_KEY || !PUBLIC_KEY || !SECRET_KEY) {
  refuse(
    "VTPASS_API_KEY, VTPASS_PUBLIC_KEY and VTPASS_SECRET_KEY must all be set.\n" +
      "  All three are required: VTpass authenticates GET with the public key and POST with the secret key.",
  );
}

const host = new URL(BASE).hostname.toLowerCase();
if (!host.startsWith("sandbox.")) {
  /*
   * The whole safety property of this script. Keyed on the HOST rather than an environment flag,
   * because this script's only dangerous behaviour is buying real airtime and the host is the thing
   * that decides whether that happens.
   */
  refuse(
    `${BASE} is not a VTpass sandbox host.\n` +
      "  This script CALLS /api/pay. Against live that spends real money on real airtime.\n" +
      "  Set VTPASS_BASE_URL=https://sandbox.vtpass.com",
  );
}

// ── Transport, mirroring api-server/src/vtpass.ts ─────────────────────────────

/** The Lagos `YYYYMMDDHHII` prefix VTpass requires. Stale dates are refused with code 085. */
function lagosStamp(now = new Date()): string {
  const p = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Africa/Lagos",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hour12: false,
  }).formatToParts(now);
  const g = (t: string) => p.find((x) => x.type === t)?.value ?? "";
  const hh = g("hour") === "24" ? "00" : g("hour");
  return `${g("year")}${g("month")}${g("day")}${hh}${g("minute")}`;
}

let seq = 0;
const requestId = (tag: string) => `${lagosStamp()}VT${tag}${String(++seq).padStart(6, "0")}`;

/** Mirrors `VtpassMethod` in api-server/src/vtpass.ts — see `walletBalance` for why the third exists. */
type Method = "GET" | "POST" | "POST_AUTH_GET";

async function call(path: string, method: Method, body?: unknown) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  const httpMethod = method === "POST" ? "POST" : "GET";
  const usesSecret = method === "POST" || method === "POST_AUTH_GET";
  try {
    const res = await fetch(`${BASE}${path}`, {
      method: httpMethod,
      headers: {
        "api-key": API_KEY,
        ...(usesSecret
          ? {
              "secret-key": SECRET_KEY,
              ...(method === "POST" ? { "Content-Type": "application/json" } : {}),
            }
          : { "public-key": PUBLIC_KEY }),
        Accept: "application/json",
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    const text = await res.text();
    try {
      return { httpStatus: res.status, body: JSON.parse(text) as any, raw: text };
    } catch {
      return { httpStatus: res.status, body: null, raw: text };
    }
  } catch (err: any) {
    return { httpStatus: null, body: null, raw: null, error: err?.name === "AbortError" ? "TIMEOUT" : String(err?.message ?? err) };
  } finally {
    clearTimeout(timer);
  }
}

const codeOf = (b: any) => (b?.code == null ? null : String(b.code));
const statusOf = (b: any) => {
  const s = b?.content?.transactions?.status;
  return typeof s === "string" ? s.toLowerCase() : null;
};

/**
 * The same rules as `classifyVtpass` in the api-server, restated here.
 *
 * Deliberately a second implementation rather than an import: the point of this script is to check
 * the api-server's rules against the provider's real behaviour, and importing the thing under test
 * would make any disagreement invisible. If these two ever diverge, that is a finding.
 */
const NO_ATTEMPT = new Set(["010","011","012","018","021","022","023","024","027","028","034","035","085","087"]);
const FAILED = new Set(["013","016","017","031","032","040","091"]);

function verdict(r: { httpStatus: number | null; body: any; error?: string }): string {
  if (r.error) return `INDETERMINATE (${r.error})`;
  const code = codeOf(r.body);
  const status = statusOf(r.body);
  if (code === "000") {
    if (status === "delivered") return "DELIVERED";
    if (status === "failed" || status === "reversed") return "FAILED";
    return `INDETERMINATE (000 / ${status ?? "no status"})`;
  }
  if (code && NO_ATTEMPT.has(code)) return `NO_ATTEMPT (${code})`;
  if (code && FAILED.has(code)) return `FAILED (${code})`;
  if (!code && (r.httpStatus === 401 || r.httpStatus === 403)) return `NO_ATTEMPT (HTTP ${r.httpStatus})`;
  return `INDETERMINATE (code ${code ?? "none"})`;
}

const line = (s = "") => console.log(s);
const results: Array<{ scenario: string; verdict: string; note: string }> = [];

function report(scenario: string, r: any, note = "") {
  const v = verdict(r);
  results.push({ scenario, verdict: v, note });
  line(`  ${scenario.padEnd(34)} → ${v.padEnd(34)} ${note}`);
  if (process.env.VTPASS_SMOKE_VERBOSE === "true") {
    line(`      HTTP ${r.httpStatus ?? "—"}  ${JSON.stringify(r.body ?? r.raw ?? r.error).slice(0, 400)}`);
  }
}

// ── The scenarios ────────────────────────────────────────────────────────────

async function main() {
  line(`\nVTpass sandbox smoke — ${BASE}`);
  line("=".repeat(78));

  /*
   * 0. Preflight: do the credentials authenticate at all, and is the prepaid float funded?
   *
   * This stops FIRST on an auth failure rather than running eleven scenarios that all fail the same
   * way. The first version of this script did exactly that and printed ten identical "NO_ATTEMPT
   * (HTTP 401)" lines, which buried the single fact that mattered.
   *
   * `/api/balance` is authenticated with the SECRET key even though it is a GET — see the note in
   * api-server/src/vtpass.ts. Sending `public-key` here is refused at their middleware layer, before
   * the request is even considered.
   */
  line("\n[0] Preflight");
  const bal = await call("/api/balance", "POST_AUTH_GET");
  const authRefused =
    bal.httpStatus === 401 ||
    codeOf(bal.body) === "087" ||
    /invalid credentials/i.test(String(bal.raw ?? ""));

  if (authRefused) {
    line(`  credentials                        → REJECTED (HTTP ${bal.httpStatus}) ${String(bal.raw ?? "").slice(0, 80)}`);
    /*
     * A note on why the catalogue is not evidence: `/api/service-variations` answers 200 with NO
     * credentials at all — verified against their sandbox. So a working catalogue fetch says nothing
     * about whether the keys are valid, and reading it as a green light is the trap this warns about.
     */
    const pub = await call("/api/service-variations?serviceID=mtn-data", "GET");
    const pubOk = Array.isArray(pub.body?.content?.variations ?? pub.body?.content?.varations);
    line(`  (catalogue reachable: ${pubOk ? "yes" : "no"} — but that endpoint needs no credentials, so it proves nothing)`);
    refuse(
      "VTpass rejected these credentials on this host.\n\n" +
        "  Check, in order of likelihood:\n" +
        "    1. API AUTHENTICATION TYPE on the VTpass profile must be set to 'all' or 'API keys'.\n" +
        "       Their own setup instructions list this as a required step, and if it is set to Basic\n" +
        "       Auth the key headers are refused exactly like this.\n" +
        "    2. Are these the BILLS api keys? The VTpass MESSAGING dashboard issues its own PK_/SK_\n" +
        "       pair, which does not authenticate the bills API.\n" +
        "    3. Were the api-key and the PK_/SK_ pair generated at the same time? Regenerating the\n" +
        "       pair invalidates the previous one, so a separately-copied api-key will not match.\n" +
        "    4. Sandbox and live have SEPARATE profiles and separate keys. Sandbox keys come from the\n" +
        "       sandbox profile.",
    );
  }

  const balance = bal.body?.contents?.balance ?? bal.body?.balance ?? null;
  line(`  credentials                        → accepted`);
  line(`  wallet balance                     → ${balance ?? `UNREADABLE (HTTP ${bal.httpStatus})`}`);
  if (balance !== null && Number(balance) <= 0) {
    refuse("the sandbox wallet balance is zero — every vend will answer 018 LOW WALLET BALANCE. Fund it first.");
  }

  // 1. Variation codes. Needed to build the data half of the product map, and a cheap proof that
  //    GET authentication (api-key + public-key) works.
  line("\n[1] Catalogue (GET auth)");
  const vars = await call("/api/service-variations?serviceID=mtn-data", "GET");
  const list = vars.body?.content?.variations ?? vars.body?.content?.varations ?? [];
  line(`  mtn-data variations                → ${Array.isArray(list) ? `${list.length} plans` : "NONE — check the public key"}`);
  if (Array.isArray(list) && list[0]) {
    line(`      e.g. ${list[0].variation_code} — ${list[0].name} @ ₦${list[0].variation_amount}`);
  }

  // 2. SUCCESS.
  line("\n[2] Airtime scenarios (POST auth)");
  const okId = requestId("A");
  report("success (08011111111)", await call("/api/pay", "POST", {
    request_id: okId, serviceID: "mtn", amount: 100, phone: "08011111111",
  }), "expect DELIVERED");

  // 3. REQUERY the successful one. Proves the stored reference is the only key that works.
  report("requery of the above", await call("/api/requery", "POST", { request_id: okId }), "expect DELIVERED");

  // 4. DUPLICATE — the same request_id again. VTpass must refuse rather than vend twice; this is the
  //    provider-side half of the exactly-once guarantee.
  report("duplicate (same request_id)", await call("/api/pay", "POST", {
    request_id: okId, serviceID: "mtn", amount: 100, phone: "08011111111",
  }), "expect NO second purchase (014/019/000-delivered)");

  // 5. PENDING.
  report("pending (201000000000)", await call("/api/pay", "POST", {
    request_id: requestId("A"), serviceID: "mtn", amount: 100, phone: "201000000000",
  }), "expect INDETERMINATE — never refund");

  // 6. UNEXPECTED RESPONSE.
  report("unexpected (500000000000)", await call("/api/pay", "POST", {
    request_id: requestId("A"), serviceID: "mtn", amount: 100, phone: "500000000000",
  }), "expect INDETERMINATE");

  // 7. NO RESPONSE.
  report("no response (400000000000)", await call("/api/pay", "POST", {
    request_id: requestId("A"), serviceID: "mtn", amount: 100, phone: "400000000000",
  }), "expect INDETERMINATE");

  // 8. TIMEOUT — the case that must never be read as failure.
  report("timeout (300000000000)", await call("/api/pay", "POST", {
    request_id: requestId("A"), serviceID: "mtn", amount: 100, phone: "300000000000",
  }), "expect INDETERMINATE — refunding here could pay twice");

  // 9. FAILURE.
  report("failed (random number)", await call("/api/pay", "POST", {
    request_id: requestId("A"), serviceID: "mtn", amount: 100, phone: "08099887766",
  }), "expect FAILED — safe to refund");

  // 10. A stale date, to confirm 085 is real and our write-ahead reference genuinely cannot be
  //     recomputed later. This is the constraint the whole adapter is shaped around.
  report("stale request_id (yesterday)", await call("/api/pay", "POST", {
    request_id: `${lagosStamp(new Date(Date.now() - 86_400_000))}VTA999999`,
    serviceID: "mtn", amount: 100, phone: "08011111111",
  }), "expect NO_ATTEMPT (085) — proves a reference cannot be rebuilt");

  // 11. Requery something never sent.
  report("requery of an unknown id", await call("/api/requery", "POST", {
    request_id: `${lagosStamp()}VTA000000000`,
  }), "expect INDETERMINATE (015) — NOT a failure");

  // 12. Data, using a real variation code from step 1.
  if (Array.isArray(list) && list[0]?.variation_code) {
    line("\n[3] Data");
    report("data success (08011111111)", await call("/api/pay", "POST", {
      request_id: requestId("D"),
      serviceID: "mtn-data",
      billersCode: "08011111111",
      variation_code: list[0].variation_code,
      phone: "08011111111",
    }), `plan ${list[0].variation_code}`);
  }

  // ── Summary ────────────────────────────────────────────────────────────────
  line("\n" + "=".repeat(78));
  const surprises = results.filter((r) => {
    if (r.scenario.startsWith("success") || r.scenario.startsWith("requery of the above")) return !r.verdict.startsWith("DELIVERED");
    if (r.scenario.startsWith("failed")) return !r.verdict.startsWith("FAILED");
    if (r.scenario.startsWith("stale")) return !r.verdict.startsWith("NO_ATTEMPT");
    if (r.scenario.startsWith("pending") || r.scenario.startsWith("timeout") ||
        r.scenario.startsWith("no response") || r.scenario.startsWith("unexpected") ||
        r.scenario.startsWith("requery of an unknown")) return !r.verdict.startsWith("INDETERMINATE");
    return false;
  });

  if (surprises.length === 0) {
    line("All scenarios classified as expected. The api-server's rules match the sandbox.\n");
    return;
  }
  /*
   * A mismatch is not necessarily a bug in our code — it may mean VTpass changed a code, which is
   * exactly what this script exists to notice. Reported rather than thrown for that reason, but
   * with a non-zero exit so CI or a human cannot miss it.
   */
  line("MISMATCHES — the sandbox did not classify as expected:\n");
  for (const s of surprises) line(`  ${s.scenario.padEnd(34)} → ${s.verdict}   (${s.note})`);
  line("\nCheck whether VTpass changed a response code before changing classifyVtpass().\n");
  process.exitCode = 2;
}

main().catch((err) => {
  console.error(`\n  Smoke run failed: ${String(err?.message ?? err)}\n`);
  process.exit(1);
});
