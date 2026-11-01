/**
 * Real-network check of the Smile ID integration, against the SANDBOX only. No paid call is
 * made: sandbox calls are free, and this script refuses to run against a production host.
 *
 * What it proves, with SMILE_ID_PARTNER_ID / SMILE_ID_API_KEY / SMILE_ID_CALLBACK_URL set:
 *   1. POST /v3/token accepts PulsePay's credentials and returns a token, for both products.
 *   2. GET /v3/status/{job} answers for a well-formed job id that does not exist (expect NOT_FOUND),
 *      i.e. the status endpoint the server decides from is reachable and authenticated.
 *   3. Optionally (SMILE_JOB_ID=job_… SMILE_SUBJECT_ID=pp_…), the real status of a job captured on
 *      a device during the sandbox checklist.
 *
 *   pnpm --filter @workspace/api-server run identity:smile-sandbox-check
 */
import { SmileIdProvider, isSmileSandbox } from "../src/identity/providers/smileIdProvider.js";

async function main() {
  const base = (process.env.SMILE_ID_BASE_URL ?? "https://testapi.smileidentity.com").trim();
  if (!isSmileSandbox(base)) {
    console.error(`Refusing: ${base} is not a Smile ID sandbox host.`);
    process.exitCode = 2;
    return;
  }
  const p = new SmileIdProvider();
  if (!p.isConfigured()) {
    console.log("SKIPPED: SMILE_ID_PARTNER_ID, SMILE_ID_API_KEY and an https SMILE_ID_CALLBACK_URL are required.");
    process.exitCode = 3;
    return;
  }
  const subject = process.env.SMILE_SUBJECT_ID ?? `pp_${"0".repeat(31)}1`;
  for (const product of ["ENROLLMENT", "AUTHENTICATION"] as const) {
    const token = await p.createCaptureToken({ subjectId: subject, product });
    console.log(`token(${product}): ok, ${token.length} chars`);
  }
  const probe = await p.getJobStatus({ subjectId: subject, jobRef: "job_00000000000000000000000000" });
  console.log(`status(non-existent job): ${probe.state}`);
  if (process.env.SMILE_JOB_ID && process.env.SMILE_SUBJECT_ID) {
    const real = await p.getJobStatus({ subjectId: process.env.SMILE_SUBJECT_ID, jobRef: process.env.SMILE_JOB_ID });
    console.log(`status(${process.env.SMILE_JOB_ID}): ${real.state} created=${real.createdAt?.toISOString() ?? "none"}`);
  }
}

main()
  .then(() => process.exit(process.exitCode ?? 0))
  .catch((err) => {
    console.error(`FAILED: ${err?.message ?? err}`);
    process.exit(1);
  });
