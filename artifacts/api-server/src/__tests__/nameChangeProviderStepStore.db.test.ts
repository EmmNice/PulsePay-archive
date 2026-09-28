// The provider-step store, executed against a real table rather than described.
//
// Earlier in this codebase a mirroring function shipped with no execution test because the test
// fixture had no such table — every query threw straight into a catch and the function had never once
// run. These are the SQL guarantees the approval gate depends on, so they run for real here.

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const client = new PGlite();

vi.mock("../db", () => ({
  get pool() {
    return {
      query: (sql: string, params?: unknown[]) => client.query(sql, params as any[]),
    };
  },
  db: {},
}));

const { CREATE_TABLE_SQL, INDEXES_SQL } = await import("../migrate_name_change_provider_steps");
const {
  confirmBankStepFromLiveEnquiry,
  ensureSteps,
  markStepSent,
  recordStepOutcome,
  stepsForRequest,
} = await import("../nameChangeProviderStepStore");

beforeAll(async () => {
  await client.exec(CREATE_TABLE_SQL);
  for (const sql of INDEXES_SQL) await client.exec(sql);
});

beforeEach(async () => {
  await client.exec(`DELETE FROM name_change_provider_steps`);
});

afterAll(async () => {
  await client.close();
});

describe("creating the steps a request needs", () => {
  it("creates one row per partner", async () => {
    const steps = await ensureSteps(1, ["BANK", "CARD"]);
    expect(steps.map((s) => s.provider)).toEqual(["BANK", "CARD"]);
    expect(steps.every((s) => s.state === "REQUIRED")).toBe(true);
  });

  it("never resets a confirmation somebody already recorded", async () => {
    /*
     * The review packet is opened repeatedly, and by more than one admin. If re-opening it wiped a
     * recorded confirmation, approval would silently start waiting again for work already done.
     */
    await ensureSteps(1, ["BANK"]);
    await recordStepOutcome(1, "BANK", { state: "CONFIRMED", by: "admin-1", reference: "TICKET-9" });

    const again = await ensureSteps(1, ["BANK"]);
    expect(again).toHaveLength(1);
    expect(again[0]!.state).toBe("CONFIRMED");
    expect(again[0]!.reference).toBe("TICKET-9");
  });

  it("keeps two requests apart", async () => {
    await ensureSteps(1, ["BANK"]);
    await ensureSteps(2, ["BANK"]);
    await recordStepOutcome(1, "BANK", { state: "CONFIRMED", by: "admin-1", note: "confirmed by email" });
    expect((await stepsForRequest(2))[0]!.state).toBe("REQUIRED");
  });
});

describe("marking a step sent", () => {
  it("moves it from required to sent and records who sent it", async () => {
    await ensureSteps(1, ["BANK"]);
    const sent = await markStepSent(1, "BANK", { by: "admin-1", reference: "CASE-4" });
    expect(sent?.state).toBe("SENT");
    expect(sent?.sentBy).toBe("admin-1");
    expect(sent?.sentAt).toBeInstanceOf(Date);
    expect(sent?.reference).toBe("CASE-4");
  });

  it("refuses to re-send a step that has already been answered", async () => {
    // Otherwise a stray click would walk a confirmed step backwards and re-block the request.
    await ensureSteps(1, ["BANK"]);
    await recordStepOutcome(1, "BANK", { state: "CONFIRMED", by: "admin-1", reference: "X" });
    expect(await markStepSent(1, "BANK", { by: "admin-2" })).toBeNull();
    expect((await stepsForRequest(1))[0]!.state).toBe("CONFIRMED");
  });
});

describe("recording a partner's answer", () => {
  it("captures who recorded it and when, because that is the evidence", async () => {
    await ensureSteps(1, ["BANK"]);
    const out = await recordStepOutcome(1, "BANK", {
      state: "CONFIRMED",
      by: "admin-7",
      reference: "9PSB-CASE-221",
      note: "Confirmed by email from their ops desk",
    });
    expect(out?.state).toBe("CONFIRMED");
    expect(out?.confirmedBy).toBe("admin-7");
    expect(out?.confirmedAt).toBeInstanceOf(Date);
    expect(out?.note).toMatch(/ops desk/);
  });

  it("records that a replacement card is needed", async () => {
    await ensureSteps(1, ["CARD"]);
    const out = await recordStepOutcome(1, "CARD", {
      state: "REPLACEMENT_REQUIRED",
      by: "admin-7",
      note: "Issuer has no rename operation",
    });
    expect(out?.state).toBe("REPLACEMENT_REQUIRED");
  });

  it("accepts a confirmation even if nobody marked it sent first", async () => {
    // A partner who confirms before our bookkeeping caught up is still a confirmation.
    await ensureSteps(1, ["BANK"]);
    const out = await recordStepOutcome(1, "BANK", { state: "CONFIRMED", by: "admin-1", reference: "Z" });
    expect(out?.state).toBe("CONFIRMED");
  });

  it("returns null for a step that does not exist", async () => {
    expect(
      await recordStepOutcome(99, "BANK", { state: "CONFIRMED", by: "admin-1", reference: "Q" }),
    ).toBeNull();
  });

  it("keeps the earlier reference when a later write omits one", async () => {
    await ensureSteps(1, ["BANK"]);
    await markStepSent(1, "BANK", { by: "admin-1", reference: "CASE-4" });
    const out = await recordStepOutcome(1, "BANK", { state: "CONFIRMED", by: "admin-2", note: "done" });
    expect(out?.reference).toBe("CASE-4");
  });
});

describe("a live enquiry recording its own observation", () => {
  it("confirms the bank step and attributes it to the system, not to a person", async () => {
    // An audit trail that credits an admin for a machine's observation is worse than one that says
    // nothing, because it invents a human decision that was never made.
    await ensureSteps(1, ["BANK"]);
    const out = await confirmBankStepFromLiveEnquiry(1, "PP / Chukwuemeka Godson");
    expect(out?.state).toBe("CONFIRMED");
    expect(out?.confirmedBy).toBe("system:live-enquiry");
    expect(out?.note).toMatch(/live name enquiry/i);
    expect(out?.note).toMatch(/PP \/ Chukwuemeka Godson/);
  });

  it("does not overwrite an answer a person already recorded", async () => {
    await ensureSteps(1, ["CARD", "BANK"]);
    await recordStepOutcome(1, "BANK", { state: "CONFIRMED", by: "admin-3", reference: "HUMAN-1" });
    expect(await confirmBankStepFromLiveEnquiry(1, "PP / Someone")).toBeNull();
    const bank = (await stepsForRequest(1)).find((s) => s.provider === "BANK")!;
    expect(bank.confirmedBy).toBe("admin-3");
  });

  it("never touches the card step", async () => {
    await ensureSteps(1, ["BANK", "CARD"]);
    await confirmBankStepFromLiveEnquiry(1, "PP / Someone");
    const card = (await stepsForRequest(1)).find((s) => s.provider === "CARD")!;
    expect(card.state).toBe("REQUIRED");
  });
});

describe("the table refuses nonsense", () => {
  it("rejects an unknown partner", async () => {
    await expect(
      client.query(
        `INSERT INTO name_change_provider_steps (request_id, provider) VALUES (1, 'TELCO')`,
      ),
    ).rejects.toThrow();
  });

  it("rejects an unknown state", async () => {
    await expect(
      client.query(
        `INSERT INTO name_change_provider_steps (request_id, provider, state) VALUES (1, 'BANK', 'MAYBE')`,
      ),
    ).rejects.toThrow();
  });

  it("rejects a second row for the same partner on the same request", async () => {
    // Two rows would let two admins record contradictory answers, and approval would depend on which
    // one it happened to read.
    await ensureSteps(1, ["BANK"]);
    await expect(
      client.query(
        `INSERT INTO name_change_provider_steps (request_id, provider) VALUES (1, 'BANK')`,
      ),
    ).rejects.toThrow();
  });
});
