/**
 * Real-network check of the Smile ID sandbox (free; refuses production hosts). Needs
 * SMILE_ID_PARTNER_ID, SMILE_ID_API_KEY and SMILE_ID_CALLBACK_URL. Checks POST /v3/token for both
 * products, GET /v3/status/{job} for an unknown job (expects NOT_FOUND), and optionally a real job
 * via SMILE_JOB_ID and SMILE_SUBJECT_ID.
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
