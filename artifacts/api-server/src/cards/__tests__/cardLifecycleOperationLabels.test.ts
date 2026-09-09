/**
 * The audit trail must name the request that was actually sent.
 *
 * ## Why this test exists
 *
 * `PROVIDER_OPERATION` in `lifecycle.ts` recorded `POST /cards/{id}/block`,
 * `POST /cards/{id}/unblock` and `DELETE /cards/{id}` — under a docblock stating they had been
 * "verified against the issuer's own client" and that "nothing here invents an endpoint".
 *
 * All three were wrong. `SwervAdapter.cardStateCall` issues `POST /cards/{id}/{operation}` for
 * `freeze` | `unfreeze` | `terminate`. Probed against the provider the deployment really uses, a GET
 * to `/freeze`, `/unfreeze` and `/terminate` returns 405 (the route exists, wrong method) while
 * `/block` and `/unblock` return 404 page not found.
 *
 * Every `card_lifecycle_events` row written before this fix names a request that was never sent. That
 * is only harmful when somebody reads it, which is exactly when it was read: investigating a freeze
 * stuck in `freeze_pending`, the audit trail pointed at a `/block` endpoint, and the 404 from that
 * endpoint looked like the cause. It was a false lead — the real behaviour is that the provider
 * accepts `/freeze` with "processing" and then leaves the card `status: ACTIVE, freeze: false`.
 *
 * So this derives the expected label from the adapter's own source rather than restating it, because a
 * hand-written copy is what drifted in the first place.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const LIFECYCLE = readFileSync(join(__dirname, "..", "lifecycle.ts"), "utf8");
const ADAPTER = readFileSync(
  join(__dirname, "..", "..", "payment", "adapters", "SwervAdapter.ts"),
  "utf8",
);

/** Source with comments stripped, so a docblock quoting an endpoint cannot satisfy an assertion. */
const codeOnly = (text: string) =>
  text
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/^\s*\/\/.*$/gm, " ")
    .replace(/^\s*\*.*$/gm, " ");

const LIFECYCLE_CODE = codeOnly(LIFECYCLE);
const ADAPTER_CODE = codeOnly(ADAPTER);

describe("the recorded operation matches the request the adapter sends", () => {
  it("the adapter builds the path from the operation name, as this test assumes", () => {
    /*
     * The premise. If `cardStateCall` is refactored to build its path differently, the assertions
     * below stop meaning anything — so the premise is asserted rather than trusted.
     */
    expect(ADAPTER_CODE).toMatch(
      /`\/cards\/\$\{encodeURIComponent\(cardId\)\}\/\$\{operation\}`/,
    );
    expect(ADAPTER_CODE).toMatch(/operation: "freeze" \| "unfreeze" \| "terminate"/);
  });

  it.each([
    ["FREEZE", "freeze"],
    ["UNFREEZE", "unfreeze"],
    ["TERMINATE", "terminate"],
  ])("%s records POST /cards/{id}/%s", (action, operation) => {
    const line = LIFECYCLE_CODE.match(new RegExp(`${action}:\\s*\\(id\\) =>\\s*\`([^\`]*)\``));
    expect(line, `${action} has no PROVIDER_OPERATION entry`).toBeTruthy();
    expect(line![1]).toBe(`POST /cards/\${id}/${operation}`);
  });

  it("records no endpoint the provider answers 404 for", () => {
    /*
     * `/block` and `/unblock` do not exist on the issuer. Naming them in an audit trail sends an
     * investigation down a path that cannot be right.
     */
    for (const absent of ["/block", "/unblock"]) {
      expect(LIFECYCLE_CODE, `lifecycle.ts still records ${absent}`).not.toContain(absent);
    }
  });

  it("does not claim terminate is a DELETE, because the adapter POSTs", () => {
    // `DELETE /cards/{id}` was recorded while `cardStateCall` posted to `/terminate`.
    expect(LIFECYCLE_CODE).not.toMatch(/DELETE \/cards\/\$\{id\}/);
  });

  it("the docblock no longer claims the wrong endpoints were verified", () => {
    /*
     * Checked against the FULL source including comments, deliberately: the misleading claim lived in
     * a docblock, and a corrected constant under a docblock that still says `/block` is verified would
     * be the same false lead one line further up.
     */
    expect(LIFECYCLE).not.toMatch(/POST \/cards\/\{cardId\}\/block/);
    expect(LIFECYCLE).not.toMatch(/POST \/cards\/\{cardId\}\/unblock/);
  });
});
