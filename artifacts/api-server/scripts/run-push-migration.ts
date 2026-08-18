/**
 * Run the push migration against whatever `DATABASE_URL` points at, and nothing else.
 *
 *   DATABASE_URL=... pnpm run migrate:push
 *
 * ## Why this exists separately from boot
 *
 * `app.ts` runs this migration at startup, so a deploy applies it on its own. That is
 * fine and it is not always what you want:
 *
 *   - The migration is deliberately NOT fatal. Push is not a money path, so a failure
 *     logs and the server keeps serving. Applying it as its own step gives a real exit
 *     code and a real error instead of a line in a boot log that may already have rotated.
 *   - Running it before the deploy means the schema is in place when the new code arrives,
 *     rather than the two racing.
 *   - It can be pointed at staging from a laptop without starting an API server, opening
 *     a session store, or running the other twenty migrations.
 *
 * Follow it with `pnpm run verify:push-schema`, which is read-only and reports whether the
 * constraints the application actually depends on are present.
 *
 * Safe to run more than once: every statement is `IF NOT EXISTS` or `IF EXISTS`.
 *
 * ## What it will drop
 *
 * `push_subscriptions`, the Web Push table this replaced. That is intended — nothing
 * reads it any more — but it is a destructive statement, so it is named here rather than
 * buried. Its rows were browser subscriptions that were already worthless: with no VAPID
 * keys configured the server generated an ephemeral pair on every boot, invalidating every
 * stored subscription on each deploy.
 */
import { describeTarget, resolveDatabaseUrl } from "../src/dbConfig";
import { LEGACY_TABLE, runPushDevicesMigration } from "../src/migrate_push_devices";

async function main(): Promise<void> {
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
