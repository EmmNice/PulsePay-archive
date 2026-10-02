// Opening a Vault, and handing the customer to the screen that finishes it.
//
// ## The two defects behind this file
//
// FIRST. A customer with one Vault called Rent, already funded automatically, said they wanted to save
// ₦5,000 every week. Fin offered a single button: "Change the automatic saving on rent to ₦5,000.00
// every week". They had not asked to change anything, and one tap would have rewritten a live mandate
// on the Vault holding their rent. When they said so, Fin told them to go and open the Vaults section
// themselves. Both halves were wrong: the guess, and the dead end.
//
// SECOND, and the reason this file changed shape. Fin could set up automatic saving, and it needed the
// transaction PIN — so Fin was the one place in the app raising a PIN prompt inside a chat, for a
// standing instruction to take money every week. Worse, it behaved as though collecting the answers
// was the same as arranging it: a customer was asked "how often should the ₦2,000 run — weekly,
// monthly, or another frequency?", answered, and nothing was ever scheduled.
//
// So the surface split. Fin OPENS a Vault — a name and a target, no PIN, nothing scheduled — and the
// amount, day and time are set on the Vault screen. What stops that being a dead end is
// `fin/destinations.ts`: one thing to tap that lands the customer exactly there.

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

import { describe, it, expect } from "vitest";

const { proposeActions, vaultNameFromMessage, vaultNameFor, parseSavingCadence } = await import(
  "../actions.js"
);
const { SAFE_FIN_ACTIONS } = await import("../actionSafety.js");
const { proposeDestinations } = await import("../destinations.js");

const NOW = new Date("2026-09-27T09:00:00.000Z");

const RENT_WITH_SCHEDULE = [{ id: 7, name: "Rent", scheduleId: 42 }];
const RENT_NO_SCHEDULE = [{ id: 7, name: "Rent", scheduleId: null }];

const propose = (
  message: string,
  eligibleVaults?: Array<{ id: number; name: string; scheduleId: number | null }>,
) => proposeActions({ message, now: NOW, eligibleVaults });

/** The destination side of the same message, as the route computes it. */
const destinationsFor = (
  message: string,
  vaults?: Array<{ id: number; name: string; scheduleId: number | null }>,
  offeringVaultCreation = false,
) =>
  proposeDestinations({
    message,
    vaults: vaults?.map((v) => ({ id: v.id, name: v.name, hasSchedule: Boolean(v.scheduleId) })),
    offeringVaultCreation,
  });

describe("the reported case: an existing schedule and no stated intent", () => {
  const message = "I want to save ₦5,000 every week";

  it("offers no button at all, rather than one that rewrites a live mandate", () => {
    // The original bug was a lone "Change automatic saving" button. The fix then was to offer both
    // options; the fix now is that Fin cannot change a schedule at all, so there is nothing to guess
    // between and nothing to tap by accident.
    expect(propose(message, RENT_WITH_SCHEDULE)).toEqual([]);
  });

  it("does not offer a second Vault either", () => {
    // They asked to save ₦5,000 a week, not to open another pot. A Vault already exists.
    expect(propose(message, RENT_WITH_SCHEDULE).map((a) => a.kind)).not.toContain("create_vault");
  });

  it("hands them to the Vault they already have, so it is not a dead end", () => {
    const [destination] = destinationsFor(message, RENT_WITH_SCHEDULE);
    expect(destination).toBeTruthy();
    expect(destination!.destination).toBe("vault_auto_fund");
    expect(destination!.vaultId).toBe(7);
    expect(destination!.summary).toContain("Rent");
  });
});

describe("stated intent is obeyed rather than second-guessed", () => {
  it("sends a request for a new automatic saving to the create screen, where the lock is chosen", () => {
    // Auto Fund is for locked Vaults only and every Vault Fin opens is Flexible, so Fin opens none for
    // a stated cadence. The customer picks the lock themselves, with its penalty in view.
    for (const message of [
      "I want a new save of 5000 every week",
      "open another vault saving 5000 weekly",
      "create a separate savings of 5000 every week",
      "set up a second vault for 5000 a week",
    ]) {
      expect(propose(message, RENT_WITH_SCHEDULE).map((a) => a.kind), message).not.toContain(
        "create_vault",
      );
      const [destination] = destinationsFor(message, RENT_WITH_SCHEDULE);
      expect(destination!.destination, message).toBe("vault_create");
    }
  });

  it("proposes nothing for a change request, because a change is not Fin's to make", () => {
    for (const message of [
      "change my automatic saving to 5000 every week",
      "increase my weekly saving to 5000",
      "make my saving 5000 every week instead",
      "update my auto fund to 5000 weekly",
    ]) {
      expect(propose(message, RENT_WITH_SCHEDULE), message).toEqual([]);
    }
  });

  it("sends a change request to the one Vault that has a schedule", () => {
    const [destination] = destinationsFor("change my automatic saving to 5000 every week", [
      { id: 7, name: "Rent", scheduleId: 42 },
      { id: 9, name: "Car", scheduleId: null },
    ]);
    expect(destination!.destination).toBe("vault_auto_fund");
    expect(destination!.vaultId).toBe(7);
    // "Change", not "Set up" — they already save into it, and telling them to set one up would read
    // as though theirs had been lost.
    expect(destination!.label).toBe("Change automatic saving");
  });

  it("will not pick between several live schedules", () => {
    const [destination] = destinationsFor("change my saving to 5000 every week", [
      { id: 1, name: "Rent", scheduleId: 11 },
      { id: 2, name: "Car", scheduleId: 12 },
    ]);
    // Landing somebody in the wrong Vault's schedule is worse than one extra tap.
    expect(destination!.destination).toBe("vault_list");
    expect(destination!.vaultId).toBeUndefined();
  });
});

describe("no dead ends", () => {
  it("offers the create screen when the customer has no Vault that can take automatic funding", () => {
    // No button — a Vault Fin opens is Flexible and could not take it — but not a dead end either.
    expect(propose("I want to save 5000 every week", [])).toEqual([]);
    const [destination] = destinationsFor("I want to save 5000 every week", []);
    expect(destination!.destination).toBe("vault_create");
    expect(destination!.summary).toMatch(/locked/i);
  });

  it("offers the Vault list when the vault list could not be loaded", () => {
    // `eligibleVaults` omitted entirely — the read failed.
    expect(propose("I want to save 5000 every week")).toEqual([]);
    const [destination] = destinationsFor("I want to save 5000 every week");
    expect(destination!.destination).toBe("vault_list");
  });

  it("hands an unfunded Vault to the screen that can schedule it", () => {
    // This used to propose `create_auto_fund` and set the schedule from the chat. It needed a PIN.
    expect(propose("save 5000 every week", RENT_NO_SCHEDULE)).toEqual([]);

    const [destination] = destinationsFor("save 5000 every week", RENT_NO_SCHEDULE);
    expect(destination!.destination).toBe("vault_auto_fund");
    expect(destination!.label).toBe("Set up automatic saving");
  });

  it("waits until the Vault exists before offering to open it", () => {
    // A destination alongside a create button would offer to open something that is not there yet.
    // The handoff comes back on the confirmation instead.
    expect(destinationsFor("save 5000 every week", [], true)).toEqual([]);
  });

  it("offers the create screen when there is no Vault to name", () => {
    const [destination] = destinationsFor("I want to save automatically every month", []);
    expect(destination!.destination).toBe("vault_create");
  });
});

describe("the new Vault proposal discloses everything it decided", () => {
  const create = propose("help me save 260000 for school fees", RENT_WITH_SCHEDULE).find(
    (a) => a.kind === "create_vault",
  )!;

  it("states the target", () => {
    expect(create.summary).toContain("₦260,000.00 target");
    expect(create.payload.targetAmount).toBe(260_000);
  });

  it("says the Vault starts empty and nothing is taken today", () => {
    expect(create.summary).toMatch(/starts empty/i);
    expect(create.summary).toMatch(/nothing is taken today/i);
  });

  it("never promises automatic funding on the Flexible Vault it opens", () => {
    expect(create.summary).not.toMatch(/automatic/i);
  });

  it("needs no PIN, because it carries no mandate", () => {
    expect(create.requiresPin).toBe(false);
  });

  it("carries no schedule and no lock in the payload", () => {
    expect(create.payload.autoFund).toBeUndefined();
    expect(create.payload.lockDays).toBeUndefined();
    expect(Object.keys(create.payload).sort()).toEqual(["name", "targetAmount"]);
  });

  it("opens no Vault for a stated cadence", () => {
    for (const message of ["new vault saving 1000 every day", "new vault saving 20000 every month"]) {
      expect(propose(message, []).map((a) => a.kind), message).not.toContain("create_vault");
    }
  });
});

describe("the Vault name comes from the customer, or is left plain", () => {
  it("takes a stated purpose", () => {
    expect(vaultNameFromMessage("save 5000 weekly for school fees")).toBe("School fees");
    expect(vaultNameFromMessage("put aside 10k every month towards a car")).toBe("Car");
    expect(vaultNameFromMessage("new vault for my wedding")).toBe("Wedding");
  });

  it("does not invent one from an amount or a cadence", () => {
    expect(vaultNameFromMessage("save 5000 every week")).toBe("Savings");
    expect(vaultNameFromMessage("I want to save 20k")).toBe("Savings");
  });

  it("strips a cadence that ran into the captured name", () => {
    expect(vaultNameFromMessage("save 5000 for rent every friday")).toBe("Rent");
  });

  it("caps a long name to what the product accepts", () => {
    expect(vaultNameFromMessage(`save 5000 for ${"a".repeat(120)}`).length).toBeLessThanOrEqual(60);
  });

  it("uses the name in the proposal", () => {
    const create = propose("help me save 50000 for school fees", []).find(
      (a) => a.kind === "create_vault",
    )!;
    expect(create.payload.name).toBe("School fees");
    expect(create.summary).toContain("School fees");
  });
});

// The reported failure: Fin said "a Vault called House" and created one called "Savings". The model
// could see the whole conversation; the proposer could see one line of it.
describe("the name survives a correction in a later message", () => {
  it("reads back through earlier customer messages", () => {
    expect(
      vaultNameFor({
        message: "Sorry the amount I want to save automatically my target is 10k",
        priorMessages: ["I want to start saving", "I am saving for a house"],
      }),
    ).toBe("House");
  });

  it("prefers a purpose stated in the CURRENT message over an older one", () => {
    expect(
      vaultNameFor({
        message: "actually make it for school fees, 20k",
        priorMessages: ["I am saving for a house"],
      }),
    ).toBe("School fees");
  });

  it("takes the most recent purpose when several were mentioned", () => {
    expect(
      vaultNameFor({
        message: "my target is 10k",
        priorMessages: ["saving for a house", "actually for a car"],
      }),
    ).toBe("Car");
  });

  it("still says Savings when nobody ever said what it was for", () => {
    expect(
      vaultNameFor({ message: "my target is 10k", priorMessages: ["how much did I spend"] }),
    ).toBe("Savings");
  });

  it("does not reach back indefinitely", () => {
    // A purpose mentioned twenty turns ago must not attach itself to an unrelated request.
    const ancient = ["saving for a house", ...Array.from({ length: 10 }, () => "what is my balance")];
    expect(vaultNameFor({ message: "my target is 10k", priorMessages: ancient })).toBe("Savings");
  });

  it("carries through into the proposal", () => {
    const create = proposeActions({
      message: "Sorry the amount I want to save automatically my target is 10k",
      priorMessages: ["I am saving for a house"],
      now: NOW,
      eligibleVaults: [],
    }).find((a) => a.kind === "create_vault")!;
    expect(create.payload.name).toBe("House");
    expect(create.summary).toContain("House");
  });
});

describe("a target with no cadence is still a Vault", () => {
  it("offers one, and schedules nothing", () => {
    // "Save 500k" states a target, not a frequency. A Vault is what appears on the Vault screen and
    // holds the money, so it is still offered — with no schedule, because none was asked for.
    const actions = propose("I want to save 500k", RENT_NO_SCHEDULE);
    const kinds = actions.map((a) => a.kind);
    expect(kinds).toContain("create_vault");

    const vault = actions.find((a) => a.kind === "create_vault")!;
    expect(vault.payload.targetAmount).toBe(500_000);
    expect(vault.payload.autoFund).toBeUndefined();
    expect(vault.requiresPin).toBe(false);
  });

  it("reads the cadences it claims to", () => {
    expect(parseSavingCadence("every week")).toMatchObject({ frequency: "weekly", executionDay: 1 });
    expect(parseSavingCadence("every friday")).toMatchObject({
      frequency: "weekly",
      executionDay: 5,
    });
    expect(parseSavingCadence("every day")).toMatchObject({
      frequency: "daily",
      executionDay: null,
    });
    expect(parseSavingCadence("on the 3rd of every month")).toMatchObject({
      frequency: "monthly",
      executionDay: 3,
    });
    expect(parseSavingCadence("whenever I feel like it")).toBeNull();
  });
});

describe("the action keeps every existing guarantee", () => {
  it("is on the allowlist", () => {
    expect(SAFE_FIN_ACTIONS as readonly string[]).toContain("create_vault");
  });

  it("confirms against its own id like every other action", () => {
    const offered = propose("help me save 50000", []);
    expect(offered.length).toBeGreaterThan(0);
    for (const a of offered) {
      expect(a.endpoint).toBe(`/api/fin/actions/${a.id}/confirm`);
      expect(a.body).toEqual({});
    }
  });

  it("carries no credential in the payload", () => {
    const create = propose("help me save 50000", []).find(
      (a) => a.kind === "create_vault",
    )!;
    const serialised = JSON.stringify(create.payload).toLowerCase();
    for (const bad of ["pin", "password", "otp", "token", "cvv"]) {
      expect(serialised, bad).not.toContain(bad);
    }
  });

  it("still proposes nothing for an instruction to move money", () => {
    for (const message of ["send 5000 to my brother every week", "transfer 5000 weekly to gtbank"]) {
      for (const a of propose(message, RENT_NO_SCHEDULE)) {
        expect(SAFE_FIN_ACTIONS as readonly string[], message).toContain(a.kind);
      }
    }
  });
});
