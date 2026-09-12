import {
  finalizeCardTransactionIdentityDeployment,
  runCardTransactionIdentityDeploymentMigration,
} from "./cardTransactionIdentityMigration.js";

const phase = process.argv[2];
if (phase !== "prepare" && phase !== "finalize") {
  console.error("Usage: migrate_card_transaction_identity.mjs <prepare|finalize>");
  process.exitCode = 1;
} else {
  const run =
    phase === "prepare"
      ? runCardTransactionIdentityDeploymentMigration
      : finalizeCardTransactionIdentityDeployment;
  run().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
