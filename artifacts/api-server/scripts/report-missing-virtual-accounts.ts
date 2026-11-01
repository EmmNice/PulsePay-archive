/**
 * Who is verified but has no PulsePay account number, and why. Read-only.
 *
 * Wallet provisioning runs outside the verification transaction (see `POST /api/kyc/verify-otp`),
 * so a 9PSB failure cannot un-verify a customer, and nothing retries it in the background. Repair
 * with `POST /api/admin/users/:userId/virtual-account/repair`, which reuses the customer-facing
 * provisioning path.
 *
 *     pnpm --filter @workspace/api-server exec tsx scripts/report-missing-virtual-accounts.ts
 *     ... --json      # machine-readable, for piping into a repair loop
 */
import { and, eq, gte, isNull, sql } from "drizzle-orm";
import { db } from "../src/db";
import { users, virtualAccounts } from "@workspace/db";
import { readDateOfBirth } from "../src/userDateOfBirth.js";

async function main() {
  const asJson = process.argv.includes("--json");

  /*
   * "Verified" means `kycTier >= 1`, the provisioning route's own gate. Not `kycStatus`, which is
   * the Tier-3 address review field and is null for most verified customers.
   */
  const rows = await db
    .select({
      id: users.id,
      email: users.email,
      phone: users.phone,
      kycTier: users.kycTier,
      bvnVerified: users.bvnVerified,
      identityStatus: users.identityStatus,
      gender: users.gender,
      // Both columns; the plaintext one is legacy-only, so selecting it alone misses encrypted values.
      dateOfBirth: users.dateOfBirth,
      dateOfBirthEncrypted: users.dateOfBirthEncrypted,
      onboardingStep: users.onboardingStep,
      walletAccountReference: users.walletAccountReference,
      provisioningError: users.walletProvisioningError,
      createdAt: users.createdAt,
    })
    .from(users)
    .leftJoin(virtualAccounts, eq(virtualAccounts.userId, users.id))
    .where(and(gte(users.kycTier, 1), isNull(virtualAccounts.id)));

  /*
   * Reduce the date of birth to a boolean before anything is printed, so `--json` never writes
   * customers' dates of birth into a terminal or log.
   */
  const report = rows.map(({ dateOfBirth, dateOfBirthEncrypted, ...rest }) => ({
    ...rest,
    hasDateOfBirth: !!readDateOfBirth({ dateOfBirth, dateOfBirthEncrypted }),
  }));

  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  console.log(
    `[missing-virtual-accounts] ${rows.length} verified customer(s) have no virtual_accounts row.\n`,
  );

  if (rows.length === 0) {
    console.log("  Nothing to repair.");
    return;
  }

  /*
   * Grouped by blocker because the remedy differs: a missing gender comes from the BVN record, a
   * 9PSB outage needs a retry later, and a missing BVN means the tier is ahead of the actual check.
   */
  const buckets = new Map<string, typeof report>();
  for (const r of report) {
    let blocker: string;
    if (!r.bvnVerified) blocker = "BVN not verified (tier is ahead of the actual check)";
    else if (!r.gender) blocker = "Gender missing — 9PSB open_wallet requires it";
    else if (!r.hasDateOfBirth) blocker = "Date of birth missing";
    else if (r.provisioningError) blocker = `Provider refused: ${r.provisioningError}`;
    else blocker = "No recorded reason — provisioning appears never to have been attempted";

    const list = buckets.get(blocker) ?? [];
    list.push(r);
    buckets.set(blocker, list);
  }

  for (const [blocker, list] of [...buckets].sort((a, b) => b[1].length - a[1].length)) {
    console.log(`  ${list.length} × ${blocker}`);
    for (const r of list.slice(0, 20)) {
      console.log(`      ${r.id}  tier ${r.kycTier}  ${r.email ?? r.phone ?? "(no contact)"}`);
    }
    if (list.length > 20) console.log(`      … and ${list.length - 20} more`);
    console.log("");
  }

  console.log(
    "  Repair one with:\n" +
    "    POST /api/admin/users/<userId>/virtual-account/repair   (super-admin)\n\n" +
    "  It is idempotent and adopts an existing 9PSB wallet by BVN, so it is safe to\n" +
    "  retry and safe to run against a customer who has since fixed it themselves.",
  );
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("[missing-virtual-accounts] Fatal:", err);
    process.exit(1);
  });
