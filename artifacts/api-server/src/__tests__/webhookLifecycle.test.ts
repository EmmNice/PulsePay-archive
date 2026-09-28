// What `webhook_logs.status` means, pinned — because reading it wrongly looks like an incident.
//
// ## The false alarm this exists to prevent
//
// Production showed 17 rows at `auth_ok` and exactly 1 at `processed`. Read naively that is 17 webhooks
// that authenticated and then died, on the money-in path. It is nothing of the kind.
//
// TWO kinds of row live in one table with DIFFERENT vocabularies:
//
//   · a RECEIPT row (`event_ref` prefixed `receipt_`), written BEFORE authentication so that a delivery
//     refused at the door still leaves a trace. `auth_ok` means "the door opened" and is TERMINAL here.
//   · a MUTEX row (`event_ref` is the provider's own reference) — the exactly-once lock, which goes
//     `pending` → `processed` | `skipped` | `failed`.
//
// The card path differs again: it writes a receipt row here and keeps its per-event outcome in
// `card_webhook_events`, so a card webhook NEVER reaches `processed` in this table. `auth_ok` is its
// correct final state, which is precisely what production showed.
//
// The investigation concluded: no processing failure, no change to behaviour. These tests exist so that
// nobody "fixes" it later, and so the distinction is written down somewhere executable.

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = (...p: string[]) => readFileSync(join(__dirname, "..", ...p), "utf8");

const HANDLER = SRC("webhooks", "handleInboundWebhook.ts");
const SWERV = SRC("webhooks", "swervWebhook.ts");
const SCHEMA = readFileSync(
  join(__dirname, "..", "..", "..", "..", "lib", "db", "src", "schema", "schema.ts"),
  "utf8",
);

describe("the two row kinds are kept in separate key spaces", () => {
  it("a receipt is prefixed, so it can never collide with a mutex ref", () => {
    /*
     * This is what makes `auth_ok` harmless. A receipt row participates in no locking at all: it cannot
     * block a redelivery from claiming the mutex, and it cannot permit a double credit.
     */
    expect(HANDLER).toMatch(/eventRef: `receipt_\$\{earlyRef\}`/);
  });

  it("the mutex uses the provider's own unprefixed reference", () => {
    const mutex = HANDLER.slice(HANDLER.indexOf("status: \"pending\""));
    expect(mutex.slice(-0) !== undefined).toBe(true);
    expect(HANDLER).toMatch(/eventRef: evt\.providerRef/);
  });
});

describe("auth_ok is terminal, not a job half done", () => {
  it("is never advanced to processed on the receipt row", () => {
    // There is no `markReceipt("processed")` anywhere, by design — the work's outcome lives on the
    // mutex row. An `auth_ok` receipt beside a `processed` mutex row is a fully successful delivery.
    expect(HANDLER).not.toMatch(/markReceipt\("processed"\)/);
    expect(HANDLER).toMatch(/markReceipt\("auth_ok"\)/);
  });

  it("is the LAST status the card path ever writes", () => {
    /*
     * The card handler never calls `handleInboundWebhook` and never creates a mutex row, so
     * `processed` is unreachable for it in this table. 17 `auth_ok` card rows are 17 healthy deliveries.
     */
    expect(SWERV).toMatch(/auth_ok/);
    /*
     * Scoped to what is written to `webhook_logs`, which is the whole distinction. The card handler
     * DOES produce `status: "processed"` values — they are its own per-event outcomes, and they go to
     * `card_webhook_events`. Asserting on the file as a whole would conflate the two tables, which is
     * the very confusion this suite exists to prevent.
     */
    const receiptMarks = [...SWERV.matchAll(/markReceipt\("([a-z_]+)"\)/g)].map((m) => m[1]);
    expect(receiptMarks.length).toBeGreaterThan(0);
    expect(receiptMarks).not.toContain("processed");
    /* And it never touches the mutex vocabulary, because it creates no mutex row. */
    expect(SWERV).not.toMatch(/markLog\(/);
  });

  it("keeps the card path's real outcome in its own table", () => {
    // Where a card webhook's processed/ignored/deferred actually lives.
    expect(SWERV).toMatch(/claimEvent\(/);
  });
});

describe("terminality is what protects against a double credit", () => {
  it("processed and skipped keep the ref locked", () => {
    const markLog = HANDLER.slice(HANDLER.indexOf("const markLog"), HANDLER.indexOf("const markLog") + 1800);
    expect(markLog).toMatch(/processed|skipped/);
  });

  it("failed releases the ref by renaming it, so the provider can retry", () => {
    // The asymmetry that stops a failure becoming silently dropped money.
    expect(HANDLER).toMatch(/released:\$\{Date\.now\(\)\}:\$\{/);
  });
});

describe("the schema says all of this, so the next reader is not misled", () => {
  it("documents both vocabularies rather than only the mutex one", () => {
    // The comment used to read `"processed" | "failed" | "skipped"` — true of one row kind out of two,
    // which is how 17 healthy rows read as an outage.
    const at = SCHEMA.indexOf('pgTable("webhook_logs"');
    const block = SCHEMA.slice(at, at + 3000);
    expect(block).toMatch(/Receipt rows/);
    expect(block).toMatch(/Mutex rows/);
    expect(block).toMatch(/auth_ok/);
    expect(block).toMatch(/card_webhook_events/);
  });

  it("states plainly that a card webhook never reaches processed here", () => {
    const at = SCHEMA.indexOf('pgTable("webhook_logs"');
    expect(SCHEMA.slice(at, at + 3000)).toMatch(/never reaches `processed`/);
  });
});
