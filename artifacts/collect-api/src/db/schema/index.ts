/**
 * The `collect` schema, as Drizzle sees it.
 *
 * The SQL migrations own the schema; these are declarations of what the database
 * already contains. `schema-drift.test.ts` compares the two and fails if they
 * disagree, so this file cannot quietly rot.
 */
export * from "./enums.js";
export * from "./platform.js";
export * from "./merchant.js";
export * from "./auth.js";
export * from "./staff.js";
export * from "./payments.js";
export * from "./ledger.js";
export * from "./ops.js";
