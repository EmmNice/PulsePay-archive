// A Vault the customer emptied months ago is not part of their savings.
//
// ## The behaviour this pins
//
// Fin listed every Vault it could read, including ones that had been withdrawn and closed. So a
// customer who had finished with a plan kept seeing it brought up beside the ones they still had, with
// a ₦0 balance, as though it were part of the picture. It is not: the money left, the plan is over.
//
// Withdrawn Vaults now drop out of Fin's context after seven days — and the reason seven and not zero
// is that "did my withdrawal land?" is a real question the day after and a plausible one a week later.
//
// ## Why aggressive filtering is safe here
//
// Because the gate reads the customer's own message. Closed Vaults are absent from every other turn,
// and the moment a message is about one, THAT SAME TURN carries it. There is no round trip where Fin
// would have to say "let me look that up" — it has no way to look anything up, so a design that needed
// a second turn would be a design that never answered.
//
// ## Where the date comes from
//
// `vault_savings` has no `broken_at` column. The payout row is the only record of when, which is why
// `resolveVaultClosures` exists and why its handling of cancelled payouts matters: a cancellation puts
// the principal back and un-breaks the Vault, so reading one as a closure would age out a Vault the
// customer still has.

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
    // Not merely empty — absent, so there is nothing for a prompt to count or mention.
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
    // Withdrawn Vaults hold nothing anyway, so this is belt and braces — but a closed row that kept a
    // balance must not inflate "total across all Vaults".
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
    // `isCompleted` means the target was reached, not that anything was taken out — and `claimVault`
    // sets it false when it pays out, so the two never overlap.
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
    // Every Vault broken through `claimVault` gets a payout row in the same transaction, so a missing
    // date means the closure predates that record keeping — old by definition. Treating unknown as
    // recent would keep exactly the rows this exists to remove.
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
    // The most important case. "What happened to my Holiday one" should work without the customer
    // having to use the word "withdrew".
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
    // "Close my account", "I withdrew from an ATM" — neither is about a Vault.
    for (const message of ["close my account", "I withdrew cash yesterday", "cancel my card"]) {
      expect(asks(message), message).toBe(false);
    }
  });

  it("ignores a name too short to match safely", () => {
    // A one or two letter name appears inside ordinary words, and matching it would open the archive
    // on almost every message.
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
