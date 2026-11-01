// The wallet name 9PSB hold (`PP / SURNAME FIRST MIDDLE`), rebuilt automatically on an approved
// rename. Approval follows 9PSB's confirmation, so the derived name matches the NUBAN.

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  WALLET_NAME_PREFIX,
  walletAccountName,
  walletNameBody,
} from "../walletAccountName";

describe("the provider's account-name format", () => {
  it("is surname first, matching what 9PSB hold today", () => {
    // The exact case from the screenshots: first name Fan, surname Base.
    expect(walletAccountName({ firstName: "Fan", lastName: "Base" })).toBe("PP / Base Fan");
  });

  it("rebuilds the approved name in the same shape", () => {
    expect(
      walletAccountName({ firstName: "Godson", lastName: "Chukwuemeka" }),
    ).toBe("PP / Chukwuemeka Godson");
  });

  it("includes a middle name last, and drops it when absent", () => {
    expect(walletAccountName({ firstName: "Fan", middleName: "Ada", lastName: "Base" })).toBe(
      "PP / Base Fan Ada",
    );
    expect(walletAccountName({ firstName: "Fan", middleName: null, lastName: "Base" })).toBe(
      "PP / Base Fan",
    );
  });

  it("collapses the gaps a missing part would otherwise leave", () => {
    // A cleared middle name must not leave a double space; 9PSB store it verbatim.
    expect(walletAccountName({ firstName: "Fan", middleName: "", lastName: "Base" })).toBe(
      "PP / Base Fan",
    );
    expect(walletNameBody({ firstName: "Fan", lastName: "" })).toBe("Fan");
  });

  it("falls back for a customer with no name at all, because the provider rejects an empty name", () => {
    expect(walletAccountName({}, "monigrantour")).toBe("PP / monigrantour");
    expect(walletAccountName({})).toBe("PP / USER");
  });

  it("states the prefix once", () => {
    expect(WALLET_NAME_PREFIX).toBe("PP / ");
    expect(walletAccountName({ firstName: "Fan", lastName: "Base" }).startsWith(WALLET_NAME_PREFIX)).toBe(
      true,
    );
  });
});

describe("both paths use the one definition", () => {
  const routes = readFileSync(join(__dirname, "..", "routes", "routes.ts"), "utf8");

  it("opening a wallet builds the name with it, not inline", () => {
    expect(routes).toContain("const acctName = walletAccountName(");
    // The old inline spelling must be gone, or the two could drift apart.
    expect(routes).not.toMatch(/`PP \/ \$\{fullName\}`/);
  });

  it("an approval derives the wallet name instead of leaving it stale", () => {
    expect(routes).toMatch(/const walletNameToWrite = nameWasRequested/);
    expect(routes).toMatch(/confirmedWalletName \?\? walletAccountName\(intendedName/);
  });

  it("passes the derived name to the apply step, so every mirrored surface gets it", () => {
    // virtual_accounts, the allAccounts blob, the QR settlement name and other customers' saved
    // beneficiaries all follow this one value.
    expect(routes).toMatch(/providerHeldName: walletNameToWrite/);
  });

  it("still prefers 9PSB's own string when the live enquiry returned one", () => {
    // Their exact bytes are more authoritative than our reconstruction of the same name.
    expect(routes).toMatch(/confirmedWalletName = providerCheck\.heldName/);
  });
});
