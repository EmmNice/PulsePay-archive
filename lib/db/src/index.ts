/**
 * The database schema: tables and types only, no connection.
 *
 * Connection configuration lives in one place, `api-server/src/db.ts`. A pool opened here would be a
 * second pool against the same database (RDS enforces a hard `max_connections`), would require
 * `DATABASE_URL` even when only `PRIMARY_DATABASE_URL` is set, and could point at a different
 * database from the app.
 */
export * from "./schema";
