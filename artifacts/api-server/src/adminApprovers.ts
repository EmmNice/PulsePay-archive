/**
 * Who, other than the actor, could approve a dual-control action.
 *
 * ## Why this is its own module
 *
 * `fourEyes.ts` is deliberately dependency-free — `node:crypto` and Express types
 * only — so that the whole dual-control policy can be tested without a database.
 * That is worth preserving, so the one query the policy needs lives here instead.
 *
 * It was inline in `routes.ts` as a closure passed to `dualControl(...)`, where it
 * could not be executed by a test. That is the wrong place for it: this predicate
 * decides whether a money-moving admin action proceeds WITHOUT a second pair of
 * eyes, and the failure that matters is silent. If it wrongly returns 0, dual
 * control is bypassed on a deployment that has other administrators — the exact
 * control being relied on, disabled, with a `critical` audit event that reads as
 * expected behaviour rather than as an alarm.
 *
 * Being a named export in a small module means the query itself can be run against
 * a real query planner, which is the only way to know it is right.
 */

import { and, eq, isNull, ne, or, sql } from "drizzle-orm";
import { users } from "@workspace/db";
import { db } from "./db";

/** The minimum surface this query needs, so a test can pass a PGlite-backed handle. */
type Database = Pick<typeof db, "select">;

/**
 * How many OTHER administrators could approve an action requested by `actorId`.
 *
 * Three conditions, each load-bearing:
 *
 *   - `isAdmin` — a non-admin cannot approve, so counting them would report an
 *     approver who does not exist and re-create the deadlock this exists to detect.
 *   - `ne(id, actorId)` — excluding the requester is the entire point. Counting
 *     yourself makes every sole administrator look like they have an approver, which
 *     is precisely the state that made every dual-control route impossible to use.
 *   - not suspended — a suspended admin cannot sign in, so treating them as eligible
 *     reinstates the deadlock in a way that is very hard to diagnose, because the
 *     account looks present in the admin list.
 *
 * `cast(count(*) as int)` rather than a bare `count(*)`: Postgres `count` is
 * `bigint`, and node-postgres returns `bigint` as a STRING to avoid precision loss.
 * A raw count would therefore yield `"0"`, and `"0" === 0` is false — so the
 * sole-administrator branch would never fire and the fix would silently do nothing.
 * That direction fails safe, but it fails.
 *
 * Returns 0 rather than throwing on an empty result, which is the strict direction:
 * 0 means "nobody else", which is the only value that permits a bypass, so it is
 * also the value most worth being sure about. See the test for why that is deliberate
 * rather than convenient.
 */
export async function countOtherActiveAdmins(
  actorId: string,
  database: Database = db,
): Promise<number> {
  const [row] = await database
    .select({ count: sql<number>`cast(count(*) as int)` })
    .from(users)
    .where(
      and(
        eq(users.isAdmin, true),
        ne(users.id, actorId),
        /*
         * `is_suspended` is NOT NULL with a default of false in the schema, so the
         * `isNull` branch is unreachable today. Kept because the cost is nothing and
         * the failure mode it guards against is severe: were the column ever made
         * nullable, `eq(isSuspended, false)` alone would evaluate to NULL — not true
         * — for those rows, quietly dropping real administrators from the count and
         * bypassing dual control.
         */
        or(eq(users.isSuspended, false), isNull(users.isSuspended)),
      ),
    );
  return row?.count ?? 0;
}
