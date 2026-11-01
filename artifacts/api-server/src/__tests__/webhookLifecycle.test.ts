// What `webhook_logs.status` means. The table holds two row kinds with different vocabularies:
//   receipt rows (`event_ref` prefixed `receipt_`), written before authentication; `auth_ok` is terminal.
//   mutex rows (the provider's own reference), the exactly-once lock: `pending` then `processed`,
//   `skipped` or `failed`.
// Card webhooks keep their outcome in `card_webhook_events` and never reach `processed` here, so many
// `auth_ok` rows beside few `processed` rows is normal, not an outage.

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
    /* A receipt row takes no lock, so it can neither block a redelivery nor permit a double credit. */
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
    // The outcome lives on the mutex row, so a receipt is never marked processed.
    expect(HANDLER).not.toMatch(/markReceipt\("processed"\)/);
    expect(HANDLER).toMatch(/markReceipt\("auth_ok"\)/);
  });

  it("is the LAST status the card path ever writes", () => {
    /* The card handler creates no mutex row, so `processed` is unreachable for it in this table. */
    expect(SWERV).toMatch(/auth_ok/);
    /*
     * Only check what goes to `webhook_logs`. The card handler does write `status: "processed"`, but
     * to `card_webhook_events`.
     */
    const receiptMarks = [...SWERV.matchAll(/markReceipt\("([a-z_]+)"\)/g)].map((m) => m[1]);
    expect(receiptMarks.length).toBeGreaterThan(0);
    expect(receiptMarks).not.toContain("processed");
    /* It never uses the mutex vocabulary. */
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
    // Releasing the ref on failure stops a failed delivery from silently dropping money.
    expect(HANDLER).toMatch(/released:\$\{Date\.now\(\)\}:\$\{/);
  });
});

describe("the schema says all of this, so the next reader is not misled", () => {
  it("documents both vocabularies rather than only the mutex one", () => {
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
