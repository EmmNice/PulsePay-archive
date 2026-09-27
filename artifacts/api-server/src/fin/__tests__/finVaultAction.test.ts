// Creating a Vault, and not guessing between "change mine" and "start a new one".
//
// ## The defect this file exists for
//
// A customer with one Vault called Rent, already funded automatically, said they wanted to save
// ₦5,000 every week. Fin offered a single button: "Change the automatic saving on rent to ₦5,000.00
// every week". They had not asked to change anything — they wanted a new one — and one tap would have
// rewritten a live mandate on the Vault holding their rent.
//
// When they said so, Fin told them to open the Vaults section and create one themselves, because
// `create_vault` was not a supported action. Both halves were wrong: the guess, and the dead end.
//
// Vault creation writes `savedAmount: "0.00"` and funding is a separate PIN-gated route, so creating
// one moves no money and always belonged here.

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

import { describe, it, expect } from "vitest";

const { proposeActions, vaultNameFromMessage, parseSavingCadence } = await import("../actions.js");
const { SAFE_FIN_ACTIONS } = await import("../actionSafety.js");

const NOW = new Date("2026-09-27T09:00:00.000Z");

const RENT_WITH_SCHEDULE = [{ id: 7, name: "Rent", scheduleId: 42 }];
const RENT_NO_SCHEDULE = [{ id: 7, name: "Rent", scheduleId: null }];

const propose = (message: string, eligibleVaults?: Array<{ id: number; name: string; scheduleId: number | null }>) =>
  proposeActions({ message, now: NOW, eligibleVaults });

describe("the reported case: an existing schedule and no stated intent", () => {
  const actions = propose("I want to save ₦5,000 every week", RENT_WITH_SCHEDULE);

  it("no longer offers only a change to the existing Vault", () => {
    // The bug. A lone "Change automatic saving" button was one tap from rewriting a live mandate the
    // customer never mentioned.
    const kinds = actions.map((a) => a.kind);
    expect(kinds).not.toEqual(["update_auto_fund"]);
    expect(kinds).toContain("create_vault");
  });

  it("offers both, so the customer chooses rather than Fin guessing", () => {
    expect(actions.map((a) => a.kind).sort()).toEqual(["create_vault", "update_auto_fund"]);
  });

  it("names the existing Vault in the change option, so it cannot be tapped by accident", () => {
    const change = actions.find((a) => a.kind === "update_auto_fund")!;
    expect(change.label).toBe("Change saving on Rent");
    expect(change.summary).toContain("Rent");
  });

  it("makes the new option obviously a new one", () => {
    const create = actions.find((a) => a.kind === "create_vault")!;
    expect(create.label).toBe("Create this Vault");
    expect(create.summary).toMatch(/Open a new Vault/i);
  });
});

describe("stated intent is obeyed rather than second-guessed", () => {
  it("offers only a new Vault when the customer says new", () => {
    for (const message of [
      "I want a new save of 5000 every week",
      "open another vault saving 5000 weekly",
      "create a separate savings of 5000 every week",
      "set up a second vault for 5000 a week",
    ]) {
      const kinds = propose(message, RENT_WITH_SCHEDULE).map((a) => a.kind);
      expect(kinds, message).toContain("create_vault");
      expect(kinds, message).not.toContain("update_auto_fund");
    }
  });

  it("offers only a change when the customer says change", () => {
    for (const message of [
      "change my automatic saving to 5000 every week",
      "increase my weekly saving to 5000",
      // Needs a saving word: the proposer reads one message, so "make it 5000" alone could be about
      // anything and must not be turned into a mandate change.
      "make my saving 5000 every week instead",
      "update my auto fund to 5000 weekly",
    ]) {
      const kinds = propose(message, RENT_WITH_SCHEDULE).map((a) => a.kind);
      expect(kinds, message).toContain("update_auto_fund");
      expect(kinds, message).not.toContain("create_vault");
    }
  });

  it("will not pick between several existing schedules on a change request", () => {
    // Two live schedules and no name given: which to edit is the customer's decision.
    const kinds = propose("change my saving to 5000 every week", [
      { id: 1, name: "Rent", scheduleId: 11 },
      { id: 2, name: "Car", scheduleId: 12 },
    ]).map((a) => a.kind);
    expect(kinds).not.toContain("update_auto_fund");
  });
});

describe("no dead ends", () => {
  it("offers a Vault when the customer has none, instead of sending them away", () => {
    const actions = propose("I want to save 5000 every week", []);
    expect(actions.map((a) => a.kind)).toContain("create_vault");
  });

  it("offers a Vault when the vault list could not be loaded", () => {
    // `eligibleVaults` omitted entirely — the read failed. Offering a new Vault still works, because
    // creating one needs nothing from that read.
    const actions = propose("I want to save 5000 every week");
    expect(actions.map((a) => a.kind)).toContain("create_vault");
  });

  it("adds a schedule to an unfunded Vault without asking, since nothing is overwritten", () => {
    const actions = propose("save 5000 every week", RENT_NO_SCHEDULE);
    expect(actions.map((a) => a.kind)).toEqual(["create_auto_fund"]);
    expect(actions[0]!.label).toBe("Save into Rent");
  });
});

describe("the new Vault proposal discloses everything it decided", () => {
  const create = propose("I want a new save of 5,000 every week", RENT_WITH_SCHEDULE).find(
    (a) => a.kind === "create_vault",
  )!;

  it("states the target and where it came from", () => {
    // 5,000 a week for a year. Disclosed in the confirmation rather than hidden in a payload, so the
    // customer approves a figure they can see.
    expect(create.summary).toContain("₦260,000.00 target");
    expect(create.summary).toMatch(/a year at this rate/i);
    expect(create.payload.targetAmount).toBe(260_000);
  });

  it("states the cadence, including the day it chose", () => {
    expect(create.summary).toContain("every week, on a Monday");
  });

  it("says the Vault starts empty and nothing is taken today", () => {
    expect(create.summary).toMatch(/starts empty/i);
    expect(create.summary).toMatch(/nothing is taken today/i);
  });

  it("requires the PIN, because it carries a debit mandate", () => {
    expect(create.requiresPin).toBe(true);
  });

  it("carries the Auto Fund in the same confirmation", () => {
    expect(create.payload.autoFund).toMatchObject({
      amount: 5_000,
      frequency: "weekly",
      executionDay: 1,
    });
  });

  it("derives a yearly target from the stated cadence", () => {
    const daily = propose("new vault saving 1000 every day", []).find((a) => a.kind === "create_vault")!;
    expect(daily.payload.targetAmount).toBe(365_000);
    const monthly = propose("new vault saving 20000 every month", []).find((a) => a.kind === "create_vault")!;
    expect(monthly.payload.targetAmount).toBe(240_000);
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
    const create = propose("new vault saving 5000 weekly for school fees", []).find(
      (a) => a.kind === "create_vault",
    )!;
    expect(create.payload.name).toBe("School fees");
    expect(create.summary).toContain("School fees");
  });
});

describe("a cadence is still required, and still never assumed", () => {
  it("offers a Vault but NO schedule when no cadence was stated", () => {
    // "Save 500k" states a target, not a frequency. A Vault is still offered — it is what appears on
    // the Vault screen and holds the money — but no Auto Fund is attached, because inventing a
    // frequency would arrange debits nobody asked for.
    const actions = propose("I want to save 500k", RENT_NO_SCHEDULE);
    const kinds = actions.map((a) => a.kind);
    expect(kinds).toContain("create_vault");
    expect(kinds).not.toContain("create_auto_fund");
    expect(kinds).not.toContain("update_auto_fund");

    const vault = actions.find((a) => a.kind === "create_vault")!;
    expect(vault.payload.autoFund).toBeUndefined();
    // No mandate, so no PIN.
    expect(vault.requiresPin).toBe(false);
  });

  it("reads the cadences it claims to", () => {
    expect(parseSavingCadence("every week")).toMatchObject({ frequency: "weekly", executionDay: 1 });
    expect(parseSavingCadence("every friday")).toMatchObject({ frequency: "weekly", executionDay: 5 });
    expect(parseSavingCadence("every day")).toMatchObject({ frequency: "daily", executionDay: null });
    expect(parseSavingCadence("on the 3rd of every month")).toMatchObject({
      frequency: "monthly",
      executionDay: 3,
    });
    expect(parseSavingCadence("whenever I feel like it")).toBeNull();
  });
});

describe("the new action keeps every existing guarantee", () => {
  it("is on the allowlist", () => {
    expect(SAFE_FIN_ACTIONS as readonly string[]).toContain("create_vault");
  });

  it("confirms against its own id like every other action", () => {
    for (const a of propose("new vault saving 5000 weekly", [])) {
      expect(a.endpoint).toBe(`/api/fin/actions/${a.id}/confirm`);
      expect(a.body).toEqual({});
    }
  });

  it("carries no credential in the payload", () => {
    const create = propose("new vault saving 5000 weekly", []).find((a) => a.kind === "create_vault")!;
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
