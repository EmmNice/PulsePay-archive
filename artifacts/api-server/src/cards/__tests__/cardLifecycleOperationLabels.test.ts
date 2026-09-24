import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const LIFECYCLE = readFileSync(join(__dirname, "..", "lifecycle.ts"), "utf8");
const ADAPTER = readFileSync(
  join(__dirname, "..", "..", "payment", "adapters", "SwervAdapter.ts"),
  "utf8",
);

const codeOnly = (text: string) =>
  text
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/^\s*\/\/.*$/gm, " ")
    .replace(/^\s*\*.*$/gm, " ");

const LIFECYCLE_CODE = codeOnly(LIFECYCLE);
const ADAPTER_CODE = codeOnly(ADAPTER);

describe("the recorded operation matches the request the adapter sends", () => {
  it("the adapter builds the path from the operation name, as this test assumes", () => {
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
    for (const absent of ["/block", "/unblock"]) {
      expect(LIFECYCLE_CODE, `lifecycle.ts still records ${absent}`).not.toContain(absent);
    }
  });

  it("does not claim terminate is a DELETE, because the adapter POSTs", () => {
    expect(LIFECYCLE_CODE).not.toMatch(/DELETE \/cards\/\$\{id\}/);
  });

  it("the docblock no longer claims the wrong endpoints were verified", () => {
    expect(LIFECYCLE).not.toMatch(/POST \/cards\/\{cardId\}\/block/);
    expect(LIFECYCLE).not.toMatch(/POST \/cards\/\{cardId\}\/unblock/);
  });
});
