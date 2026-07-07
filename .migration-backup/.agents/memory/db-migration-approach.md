---
name: DB migration approach
description: Why db:push is blocked and how to run migrations instead.
---

# DB Migration Approach

**Rule:** Use `npx tsx scripts/migrate.ts` (raw SQL with IF NOT EXISTS / IF NOT EXISTS for columns) instead of `npm run db:push` for schema changes.

**Why:** `drizzle-kit push` prompts interactively when it detects a rename conflict (e.g., paystack_events table rename). In a non-TTY environment this blocks forever. The custom migrate script uses raw SQL DDL that is idempotent and non-interactive.

**How to apply:**
- Add new tables/columns to `shared/schema.ts` for Drizzle ORM type-safety.
- Add corresponding `ALTER TABLE ... ADD COLUMN IF NOT EXISTS` or `CREATE TABLE IF NOT EXISTS` blocks to `scripts/migrate.ts`.
- Run `npx tsx scripts/migrate.ts` to apply changes.
- Never run `npm run db:push` without a TTY — it will hang.
