/**
 * Who is verified but has no PulsePay account number, and why.
 *
 * ## Why this exists
 *
 * A wallet is provisioned automatically after identity verification, but that call
 * is made deliberately OUTSIDE the verification transaction (see the note on
 * `POST /api/kyc/verify-otp`) so that a 9PSB failure cannot un-verify a customer who
 * really did pass their BVN check. The trade-off is that "verified with no account
 * number" is a real, reachable state — and nothing retries it in the background.
 *
 * Until now the only repair was the customer noticing and tapping the button
 * themselves, and on mobile there wasn't even a button: the home screen read a field
 * that does not exist, so it always showed "Verify to get your account number" and
 * sent them back into a KYC flow they had already completed. They had no way to fix
 * it and no way to report it accurately.
 *
 * This is the read-only half of the repair: it says exactly who is affected and what
 * the provider said. It changes nothing. The repair itself is
 * `POST /api/admin/users/:userId/virtual-account/repair`, which reuses the same
 * provisioning path as the customer-facing route rather than re-implementing it —
 * that route's own comments record that every call site which re-implemented the
 * request broke, because each omitted a field the provider requires.
 *
 * ## Usage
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
   * "Verified" here means `kycTier >= 1`, because that is the gate the provisioning
   * route itself applies. Deliberately NOT `kycStatus`, which is the Tier-3
   * address-document review field and is null for most perfectly verified customers
   * — reading it here would report the wrong people.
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
      // Both date-of-birth columns: the plaintext one is legacy-only, and a
      // projection carrying just it reads as "no date of birth on file".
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
   * Reduce the date of birth to a boolean before anything is printed.
   *
   * This report answers "why does this customer have no account number", and the only
   * thing it needs from the date of birth is whether one exists. It used to select the
   * plaintext column and `--json` dumped the whole row, so running an operational
   * report wrote a list of customers' dates of birth into a terminal, a CI log or
   * whatever the output was piped into. Now that the value is encrypted at rest,
   * printing it would also mean decrypting it for no reason.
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
   * Grouped by the blocker, because the remedy differs and a flat list hides that.
   * A missing gender is fixed by reading it off the BVN record; a 9PSB outage is
   * fixed by waiting; a missing BVN means the customer never actually completed the
   * step that the tier implies.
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
