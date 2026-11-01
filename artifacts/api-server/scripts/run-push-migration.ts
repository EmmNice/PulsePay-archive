/**
 * Run the push migration against `DATABASE_URL` only.
 *
 *   DATABASE_URL=... pnpm run migrate:push
 *
 * `app.ts` also runs it at boot, where a failure is only logged. Running it as a step gives a real
 * exit code and puts the schema in place before new code deploys. Follow it with
 * `pnpm run verify:push-schema`. Idempotent: every statement is `IF NOT EXISTS` or `IF EXISTS`.
 *
 * It drops `push_subscriptions`, the unused Web Push table this replaced.
 */
import { describeTarget, resolveDatabaseUrl } from "../src/dbConfig";
import { LEGACY_TABLE, runPushDevicesMigration } from "../src/migrate_push_devices";

/**
 * List likely connection-string variables (such as STAGING_DATABASE_URL) when DATABASE_URL is unset.
 * They are not used automatically because this command drops a table.
 */
function hintOnMissingUrl(env: NodeJS.ProcessEnv): void {
  if (env.DATABASE_URL || env.PRIMARY_DATABASE_URL) return;

  const alternatives = Object.keys(env).filter(
    (k) => /DATABASE_URL|POSTGRES_URL|PG_URL/i.test(k) && env[k],
  );
  if (alternatives.length === 0) return;

  console.error("No DATABASE_URL is set, but these look like connection strings:");
  for (const name of alternatives) console.error(`  ${name}`);
  console.error("");
  console.error("This command drops a table, so it will not guess. Name the target:");
  console.error(`  DATABASE_URL="$${alternatives[0]}" pnpm run migrate:push`);
  console.error("");
  // Exit here so resolveDatabaseUrl's stack trace does not bury the hint.
  process.exit(1);
}

async function main(): Promise<void> {
  hintOnMissingUrl(process.env);

  // Resolved before anything else so a missing or unparseable URL is one clear line.
  const url = resolveDatabaseUrl(process.env);

  console.log(`Target : ${describeTarget(url.connectionString)}`);
  console.log(`Source : ${url.source}`);
  if (url.warning) console.log(`Note   : ${url.warning}`);
  console.log(`Drops  : ${LEGACY_TABLE} (the replaced Web Push table)`);
  console.log("");

  await runPushDevicesMigration();

  console.log("");
  console.log("Applied. Now run: pnpm run verify:push-schema");
}

main()
  .then(() => {
    // The pool keeps the event loop alive; nothing else is pending.
    process.exit(0);
  })
  .catch((err) => {
    console.error(
      `\nMigration FAILED: ${err instanceof Error ? err.message : String(err)}`,
    );
    if (err instanceof Error && err.stack) console.error(err.stack);
    process.exit(1);
  });
