// Withdrawn Vaults drop out of Fin's context seven days after closure, long enough for "did my
// withdrawal land?". A message about a closed Vault brings it back in the same turn, since Fin cannot
// look things up later. `vault_savings` has no `broken_at`, so the date comes from the payout row
// (`resolveVaultClosures`); a cancelled payout restores the Vault and is not a closure.

import { describe, it, expect } from "vitest";

import {
  buildVaultsContext,
  resolveVaultClosures,
  closedVaultQuestion,
  staleClosedVaultNames,
  VAULT_STALE_AFTER_DAYS,
} from "../vaultContext.js";

const NOW = new Date("2026-09-27T09:00:00.000Z");
const DAY = 86_400_000;
const daysAgo = (n: number) => new Date(NOW.getTime() - n * DAY);

function vault(over: Record<string, unknown> = {}) {
  return {
    id: 1,
    name: "Rent",
    targetAmount: "500000.00",
    savedAmount: "120000.00",
    interestRate: "7.00",
    lockUntil: null,
    isLocked: false,
    isBroken: false,
    isCompleted: false,
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    closedAt: null,
    ...over,
  } as any;
}

/** A Vault withdrawn `n` days ago. */
const closed = (n: number, over: Record<string, unknown> = {}) =>
  vault({ isBroken: true, savedAmount: "0.00", closedAt: daysAgo(n), ...over });

const build = (over: Record<string, unknown> = {}) =>
  buildVaultsContext({ vaults: [vault()], now: NOW, ...(over as any) });

describe("a recently withdrawn Vault is still worth mentioning", () => {
  it("is listed the day after", () => {
    const { vaults, archived } = build({ vaults: [closed(1, { name: "Car" })] });
    expect(vaults.map((v) => v.name)).toEqual(["Car"]);
    expect(archived).toBeUndefined();
  });

  it("is still listed on the last day of the window", () => {
    const { vaults } = build({ vaults: [closed(VAULT_STALE_AFTER_DAYS, { name: "Car" })] });
    expect(vaults.map((v) => v.name)).toEqual(["Car"]);
  });

  it("carries the date and how long ago it was", () => {
    const { vaults } = build({ vaults: [closed(3, { name: "Car" })] });
    expect(vaults[0]!.state).toBe("broken");
    expect(vaults[0]!.closedOn).toBe("2026-09-24");
    expect(vaults[0]!.daysSinceClosed).toBe(3);
  });
});

describe("an older one drops out", () => {
  it("is gone once past the window", () => {
    const { vaults, archived } = build({
      vaults: [closed(VAULT_STALE_AFTER_DAYS + 1, { name: "Car" })],
    });
    expect(vaults).toEqual([]);
    // Absent, not just empty, so the prompt cannot count or mention it.
    expect(archived).toBeUndefined();
  });

  it("leaves the open ones untouched", () => {
    const { vaults } = build({
      vaults: [
        vault({ id: 1, name: "Rent", savedAmount: "120000.00" }),
        closed(90, { id: 2, name: "Old car" }),
        vault({ id: 3, name: "School", savedAmount: "50000.00" }),
      ],
    });
    expect(vaults.map((v) => v.name).sort()).toEqual(["Rent", "School"]);
  });

  it("is excluded from the Vault total", () => {
    // A closed row that kept a balance must not inflate "total across all Vaults".
    const { totalSaved } = build({
      vaults: [
        vault({ id: 1, savedAmount: "100000.00" }),
        closed(90, { id: 2, name: "Old", savedAmount: "999999.00" }),
      ],
    });
    expect(totalSaved).toBe(100_000);
  });

  it("reports no Vault open when every one of them is closed", () => {
    const { none, vaults } = build({ vaults: [closed(90, { name: "Old" })] });
    expect(vaults).toEqual([]);
    expect(none).toBe(true);
  });
});

describe("only a WITHDRAWN Vault ages out", () => {
  it("keeps a completed one forever, because it still holds the money", () => {
    // `isCompleted` means the target was reached, not withdrawn; `claimVault` clears it on payout.
    const { vaults } = build({
      vaults: [vault({ name: "Done", isCompleted: true, savedAmount: "500000.00" })],
    });
    expect(vaults.map((v) => v.name)).toEqual(["Done"]);
    expect(vaults[0]!.state).toBe("completed");
    expect(vaults[0]!.closedOn).toBeNull();
  });

  it("keeps an old but still-open Vault", () => {
    const { vaults } = build({
      vaults: [vault({ name: "Ancient", createdAt: new Date("2020-01-01T00:00:00.000Z") })],
    });
    expect(vaults.map((v) => v.name)).toEqual(["Ancient"]);
  });

  it("treats an undated withdrawal as old", () => {
    // `claimVault` always writes a payout row, so a missing date means an old closure, not a recent one.
    const { vaults } = build({ vaults: [vault({ isBroken: true, closedAt: null })] });
    expect(vaults).toEqual([]);
  });
});

describe("it comes back the moment they ask", () => {
  const vaults = [
    vault({ id: 1, name: "Rent", savedAmount: "120000.00" }),
    closed(60, { id: 2, name: "Holiday" }),
  ];

  it("appears when included, separately from the open ones", () => {
    const ctx = buildVaultsContext({ vaults, now: NOW, includeClosed: true });
    expect(ctx.vaults.map((v) => v.name)).toEqual(["Rent"]);
    expect(ctx.archived?.map((v) => v.name)).toEqual(["Holiday"]);
  });

  it("carries when it was closed, so the answer is specific", () => {
    const ctx = buildVaultsContext({ vaults, now: NOW, includeClosed: true });
    expect(ctx.archived![0]!.closedOn).toBe("2026-07-29");
    expect(ctx.archived![0]!.daysSinceClosed).toBe(60);
  });

  it("is still absent when there are none to show", () => {
    const ctx = buildVaultsContext({ vaults: [vault()], now: NOW, includeClosed: true });
    expect(ctx.archived).toBeUndefined();
  });

  it("lists the most recently closed first", () => {
    const ctx = buildVaultsContext({
      vaults: [closed(200, { id: 1, name: "Oldest" }), closed(30, { id: 2, name: "Newest" })],
      now: NOW,
      includeClosed: true,
    });
    expect(ctx.archived?.map((v) => v.name)).toEqual(["Newest", "Oldest"]);
  });
});

describe("what counts as asking about a closed Vault", () => {
  const names = ["Holiday"];
  const asks = (message: string) => closedVaultQuestion({ message, closedVaultNames: names });

  it("recognises the Vault by name, however the question is phrased", () => {
    // "What happened to my Holiday one" must work without the word "withdrew".
    for (const message of [
      "what happened to my Holiday vault",
      "how much was in Holiday",
      "holiday",
      "tell me about the Holiday plan",
    ]) {
      expect(asks(message), message).toBe(true);
    }
  });

  it("recognises the words for taking the money out", () => {
    for (const message of [
      "what happened to the vault I withdrew from",
      "I broke a vault last month, what was in it",
      "did I close any savings plan",
      "show me the vault I cashed out",
      "which vault did I empty",
      "what about the savings I took out",
    ]) {
      expect(asks(message), message).toBe(true);
    }
  });

  it("recognises a question about the past", () => {
    for (const message of [
      "show me all my vaults",
      "what vaults have I had before",
      "my previous savings plans",
      "have I ever had a vault",
    ]) {
      expect(asks(message), message).toBe(true);
    }
  });

  it("does not fire for an ordinary savings question", () => {
    for (const message of [
      "how much have I saved",
      "what is in my vault",
      "how is my savings going",
      "set up automatic saving",
      "what is my balance",
      "what did I spend last month",
      "",
    ]) {
      expect(asks(message), message).toBe(false);
    }
  });

  it("needs the subject to be a Vault, not just a word about closing", () => {
    // Neither "Close my account" nor "I withdrew from an ATM" is about a Vault.
    for (const message of ["close my account", "I withdrew cash yesterday", "cancel my card"]) {
      expect(asks(message), message).toBe(false);
    }
  });

  it("ignores a name too short to match safely", () => {
    // One- or two-letter names appear inside ordinary words, so they must not match.
    expect(closedVaultQuestion({ message: "how much have I saved", closedVaultNames: ["a"] })).toBe(
      false,
    );
  });

  it("matches a name regardless of case", () => {
    expect(closedVaultQuestion({ message: "what about HOLIDAY", closedVaultNames: ["Holiday"] })).toBe(
      true,
    );
  });
});

describe("the names offered to the gate are only the aged-out ones", () => {
  it("lists a Vault that has dropped out", () => {
    expect(staleClosedVaultNames([closed(90, { name: "Holiday" })], NOW)).toEqual(["Holiday"]);
  });

  it("does not list an open or recently closed one", () => {
    expect(
      staleClosedVaultNames([vault({ name: "Rent" }), closed(2, { name: "Car" })], NOW),
    ).toEqual([]);
  });
});

describe("dating a withdrawal from its payout row", () => {
  it("prefers when the money landed over when it was asked for", () => {
    const closures = resolveVaultClosures([
      {
        vaultId: 4,
        status: "credited",
        requestedAt: daysAgo(10),
        creditedAt: daysAgo(9),
      },
    ]);
    expect(closures.get(4)).toEqual(daysAgo(9));
  });

  it("falls back to the request date while the payout is still on hold", () => {
    const closures = resolveVaultClosures([
      { vaultId: 4, status: "pending", requestedAt: daysAgo(1), creditedAt: null },
    ]);
    expect(closures.get(4)).toEqual(daysAgo(1));
  });

  it("ignores a cancelled payout, which un-breaks the Vault", () => {
    // Cancelling restores the principal and clears `is_broken`. Dating a closure from one would age out
    // a Vault the customer still has.
    const closures = resolveVaultClosures([
      { vaultId: 4, status: "cancelled", requestedAt: daysAgo(90), creditedAt: null },
    ]);
    expect(closures.has(4)).toBe(false);
  });

  it("ignores a failed payout for the same reason", () => {
    const closures = resolveVaultClosures([
      { vaultId: 4, status: "failed", requestedAt: daysAgo(90), creditedAt: null },
    ]);
    expect(closures.has(4)).toBe(false);
  });

  it("takes the newest real payout when a Vault was broken, restored and broken again", () => {
    const closures = resolveVaultClosures([
      { vaultId: 4, status: "cancelled", requestedAt: daysAgo(100), creditedAt: null },
      { vaultId: 4, status: "credited", requestedAt: daysAgo(90), creditedAt: daysAgo(89) },
      { vaultId: 4, status: "credited", requestedAt: daysAgo(4), creditedAt: daysAgo(3) },
    ]);
    expect(closures.get(4)).toEqual(daysAgo(3));
  });

  it("skips a row with no usable date rather than inventing one", () => {
    const closures = resolveVaultClosures([
      { vaultId: 4, status: "credited", requestedAt: null, creditedAt: null },
    ]);
    expect(closures.has(4)).toBe(false);
  });

  it("skips a row with no vault id", () => {
    expect(
      resolveVaultClosures([
        { vaultId: null, status: "credited", requestedAt: daysAgo(1), creditedAt: daysAgo(1) },
      ]).size,
    ).toBe(0);
  });

  it("is case-insensitive about the status", () => {
    const closures = resolveVaultClosures([
      { vaultId: 4, status: "CANCELLED", requestedAt: daysAgo(90), creditedAt: null },
    ]);
    expect(closures.has(4)).toBe(false);
  });
});
