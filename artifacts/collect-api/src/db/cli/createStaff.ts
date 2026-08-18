/**
 * Create a platform staff account.
 *
 *   pnpm --filter @workspace/collect-api run staff:create -- \
 *     --email ops@pulsepay.com --name "Ada Okonkwo" --role operations
 *
 * WHY A CLI EXISTS AT ALL
 *
 * The first `super_admin` cannot be created through the admin console, because creating
 * staff requires `admin:staff:write` and holding that requires being signed in as staff.
 * Somebody has to break that circle from outside, once, and a CLI run by whoever holds
 * the database credentials is the right somebody — it is the same authority that ran the
 * migrations.
 *
 * THE PASSWORD IS GENERATED, NOT ACCEPTED
 *
 * Deliberately. A password passed as an argument lands in the shell history, in the
 * process table while the command runs, and often in a CI log. So one is generated,
 * printed once, and never stored in plaintext — the operator hands it over out of band
 * and the recipient must still enrol a second factor before the account can do
 * anything, which is what makes that hand-off tolerable.
 *
 * MFA IS NOT SET UP HERE
 *
 * The account is created `active` but NOT enrolled, so a password alone cannot use the
 * console: the first sign-in returns `mfa_enrollment_required` and the new staff member
 * enrols their own authenticator. That means this CLI never handles a TOTP secret, and
 * an operator provisioning an account cannot later impersonate it.
 */
import { randomBytes } from "node:crypto";
import { drizzle } from "drizzle-orm/node-postgres";
import { Client } from "pg";
import { appEnvironment, migrationDatabaseUrl } from "../../config/env.js";
import { createCollectDatabase } from "../client.js";
import * as schema from "../schema/index.js";
import { createStaffMember } from "../../admin/staffLogin.js";
import { STAFF_ROLES, isStaffRole } from "../../rbac/staffPermissions.js";

interface Args {
  readonly email: string;
  readonly name: string;
  readonly role: string;
}

function parseArgs(argv: readonly string[]): Args {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token?.startsWith("--")) continue;
    const key = token.slice(2);
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) {
      throw new Error(`--${key} requires a value.`);
    }
    values.set(key, value);
    index += 1;
  }

  const email = values.get("email");
  const name = values.get("name");
  const role = values.get("role");

  if (!email || !name || !role) {
    throw new Error(
      "Usage: staff:create -- --email <address> --name <full name> --role <role>\n" +
        `Roles: ${STAFF_ROLES.join(", ")}`,
    );
  }
  return { email, name, role };
}

/**
 * A generated passphrase.
 *
 * Base64url of 24 random bytes: 192 bits of entropy, comfortably past
 * `checkPassword`'s 12-character minimum, and containing no character that a shell,
 * a spreadsheet or a chat client will mangle in transit.
 */
function generatePassword(): string {
  return randomBytes(24).toString("base64url");
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  if (!isStaffRole(args.role)) {
    throw new Error(`"${args.role}" is not a staff role. Expected one of: ${STAFF_ROLES.join(", ")}`);
  }

  const appEnv = appEnvironment();
  /*
   * Connects with the MIGRATION credential, not the runtime one.
   *
   * Creating a staff account is an administrative act on the same footing as applying a
   * migration, and the runtime role is deliberately restricted. Using the owner
   * credential here also means this command cannot be run by anything that only holds
   * the application's connection string.
   */
  const client = new Client({ connectionString: migrationDatabaseUrl(appEnv) });
  await client.connect();

  try {
    const db = createCollectDatabase(drizzle(client, { schema }));
    const password = generatePassword();

    const created = await createStaffMember(db, {
      email: args.email,
      fullName: args.name,
      password,
      role: args.role,
      createdBy: `cli:${appEnv}`,
    });

    if (!created.ok) {
      if (created.reason === "email_taken") {
        throw new Error(`A staff account already exists for ${args.email}.`);
      }
      throw new Error(`Password rejected: ${created.detail ?? created.reason}`);
    }

    console.log("");
    console.log("Staff account created.");
    console.log("");
    console.log(`  environment  ${appEnv}`);
    console.log(`  id           ${created.publicId}`);
    console.log(`  email        ${args.email}`);
    console.log(`  role         ${args.role}`);
    console.log("");
    console.log("  one-time password:");
    console.log(`    ${password}`);
    console.log("");
    console.log("Give this to the account holder over a channel you trust. It is not stored");
    console.log("in plaintext and cannot be shown again — losing it means creating a new");
    console.log("account or resetting the password.");
    console.log("");
    console.log("They must enrol an authenticator app on first sign-in. Until they do, the");
    console.log("account holds no permissions at all: a password alone cannot read anything.");
    console.log("");
  } finally {
    await client.end();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
