/**
 * Blocked-test reporting.
 *
 * Some behaviour cannot be verified without an external dependency we do not
 * have yet — Flutterwave credentials, a whitelisted egress IP, settlement
 * approval. Those tests must not silently vanish from the suite, and they must
 * never be written so they appear to pass.
 *
 * `blockedTest` registers them as skipped AND records the blocker id, so the
 * end of every run prints what is not being verified and why. "Blocked" is a
 * reported state, not an absence.
 *
 * Blocker ids are the stable identifiers from
 * docs/payment-collection/EXTERNAL-DEPENDENCIES.md.
 */

import { afterAll, test } from "vitest";

/**
 * Every blocker id, as data rather than as a type alone.
 *
 * A runtime array so the reporting test can check two things a type cannot: that no
 * blocked test names an id that does not exist, and that every id here has a section
 * in `docs/payment-collection/EXTERNAL-DEPENDENCIES.md`. An id with no documented
 * unblock steps is a test that has been quietly parked rather than deferred.
 */
export const BLOCKER_IDS = [
  "FLW-CRED",
  "FLW-MERCHANT-STRUCTURE",
  "FLW-EGRESS-IP",
  "FLW-SETTLEMENT-APPROVAL",
  "FLW-METHODS",
  "FLW-WEBHOOK-SIG",
  "FLW-ACCOUNT-SEPARATION",
  "FLW-LIMITS-FEES",
  "FLW-VA-STATIC-IDENTITY",
  "FLW-MFB-ACCOUNT-IDENTITY",
  "FLW-VA-SPLIT",
  "COLLECT-CUSTOMER-SEMANTICS",
] as const;

export type BlockerId = (typeof BLOCKER_IDS)[number];

interface BlockedEntry {
  readonly blocker: BlockerId;
  readonly description: string;
  readonly file: string;
}

const registry: BlockedEntry[] = [];

/** The blocked tests registered by the current file. */
export function blockedRegistry(): readonly BlockedEntry[] {
  return registry;
}

/** Human-readable summary, rendered by the reporting test in each blocked suite. */
export function blockedSummary(): string {
  if (registry.length === 0) return "No blocked tests.";
  const byBlocker = new Map<BlockerId, string[]>();
  for (const entry of registry) {
    const list = byBlocker.get(entry.blocker) ?? [];
    list.push(entry.description);
    byBlocker.set(entry.blocker, list);
  }
  const lines = [
    "",
    "─".repeat(72),
    `BLOCKED: ${registry.length} test(s) cannot run without external configuration.`,
    "See docs/payment-collection/EXTERNAL-DEPENDENCIES.md for unblock steps.",
    "─".repeat(72),
  ];
  for (const [blocker, descriptions] of byBlocker) {
    lines.push(`  ${blocker}  (${descriptions.length})`);
    for (const description of descriptions) lines.push(`      · ${description}`);
  }
  lines.push("─".repeat(72), "");
  return lines.join("\n");
}

/**
 * Declare a test that cannot run until an external dependency is resolved.
 *
 * The body is still written, and still type-checked, so that resolving the
 * blocker is a matter of deleting one wrapper rather than writing the test
 * from scratch months later with the context lost.
 */
export function blockedTest(
  blocker: BlockerId,
  description: string,
  body: () => void | Promise<void>,
): void {
  const file = new Error().stack?.split("\n")[2]?.trim() ?? "unknown";
  registry.push({ blocker, description, file });
  test.skip(`[BLOCKED:${blocker}] ${description}`, body);
}

/*
 * The summary is printed by an ACTIVE test in each blocked suite, not by a hook
 * here.
 *
 * An `afterAll` looked like the obvious place, and it does not work: when every
 * test in a file is skipped, Vitest skips the file entirely and its hooks never
 * run — so the summary vanished precisely when it was most needed, which is the
 * failure mode this whole harness exists to prevent. Each blocked suite
 * therefore carries one real test that asserts the registry and prints it.
 */
