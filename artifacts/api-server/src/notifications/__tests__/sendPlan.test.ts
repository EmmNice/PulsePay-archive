import { describe, expect, it } from "vitest";
import {
  buildSendPlan,
  planOutcomes,
  type DeviceLike,
  type OutboxRowLike,
  type TicketLike,
} from "../sendPlan";

function row(overrides: Partial<OutboxRowLike> = {}): OutboxRowLike {
  return {
    id: 1,
    userId: "user-a",
    title: "Card Spend 💳",
    body: "$4.20 deducted",
    data: { url: "/cards" },
    channelId: "transactions",
    attempts: 0,
    ...overrides,
  };
}

const devices = (...tokens: string[]): DeviceLike[] =>
  tokens.map((token) => ({ token, platform: "android" }));

describe("expanding rows into messages", () => {
  it("sends one message per device, per row", () => {
    const plan = buildSendPlan(
      [row({ id: 1, userId: "user-a" })],
      new Map([["user-a", devices("ExponentPushToken[a]", "ExponentPushToken[b]")]]),
    );

    expect(plan.messages).toHaveLength(2);
    expect(plan.messages.map((m) => m.to)).toEqual([
      "ExponentPushToken[a]",
      "ExponentPushToken[b]",
    ]);
    // Not duplication: one customer, two handsets, both should be told.
    expect(plan.origins.every((o) => o.outboxId === 1)).toBe(true);
  });

  it("keeps origins positionally aligned with messages", () => {
    /*
     * The alignment planOutcomes depends on. Lose it and a DeviceNotRegistered is
     * attributed to the wrong token, which disables a device that was working.
     */
    const plan = buildSendPlan(
      [row({ id: 1, userId: "a" }), row({ id: 2, userId: "b" })],
      new Map([
        ["a", devices("tok-a1", "tok-a2")],
        ["b", devices("tok-b1")],
      ]),
    );

    expect(plan.messages).toHaveLength(3);
    for (let i = 0; i < plan.messages.length; i += 1) {
      expect(plan.origins[i].token).toBe(plan.messages[i].to);
    }
  });

  it("reports a row with no live device instead of queueing it", () => {
    // Five attempts against a customer who has never installed the app are five
    // certain failures; the in-app row was written regardless.
    const plan = buildSendPlan([row({ id: 9, userId: "nobody" })], new Map());
    expect(plan.messages).toHaveLength(0);
    expect(plan.rowsWithoutDevice).toEqual([9]);
  });

  it("raises priority for money and security but not for general", () => {
    const map = new Map([["user-a", devices("tok")]]);
    expect(buildSendPlan([row({ channelId: "transactions" })], map).messages[0].priority).toBe("high");
    expect(buildSendPlan([row({ channelId: "security" })], map).messages[0].priority).toBe("high");
    expect(buildSendPlan([row({ channelId: "general" })], map).messages[0].priority).toBe("default");
  });

  it("tolerates a data column that is null or not an object", () => {
    const map = new Map([["user-a", devices("tok")]]);
    for (const data of [null, undefined, "string", 42]) {
      const plan = buildSendPlan([row({ data })], map);
      expect(plan.messages[0].data).toEqual({});
    }
  });
});

describe("attributing tickets back to rows", () => {
  const origins = [
    { outboxId: 1, attempts: 0, token: "tok-1" },
    { outboxId: 1, attempts: 0, token: "tok-2" },
    { outboxId: 2, attempts: 2, token: "tok-3" },
  ];

  it("stores a ticket per accepted message", () => {
    const tickets: TicketLike[] = [
      { status: "ok", id: "tk-1" },
      { status: "ok", id: "tk-2" },
      { status: "ok", id: "tk-3" },
    ];
    const plan = planOutcomes(tickets, origins);

    expect(plan.ticketRows).toEqual([
      { ticketId: "tk-1", outboxId: 1, token: "tok-1" },
      { ticketId: "tk-2", outboxId: 1, token: "tok-2" },
      { ticketId: "tk-3", outboxId: 2, token: "tok-3" },
    ]);
    expect(plan.rowOutcomes.every((r) => !r.retry)).toBe(true);
  });

  it("does not retry a row whose only failure was a dead token", () => {
    /*
     * Resending would go to the same dead token. The row is finished, and the token is
     * disabled instead.
     */
    const tickets: TicketLike[] = [
      { status: "error", message: "gone", details: { error: "DeviceNotRegistered" } },
      { status: "ok", id: "tk-2" },
      { status: "ok", id: "tk-3" },
    ];
    const plan = planOutcomes(tickets, origins);

    const rowOne = plan.rowOutcomes.find((r) => r.outboxId === 1)!;
    expect(rowOne.retry).toBe(false);
    expect(plan.tokenActions).toEqual([
      { token: "tok-1", disposition: { action: "disable_token", reason: "DeviceNotRegistered" } },
    ]);
  });

  it("retries the row when any device failed retryably", () => {
    const tickets: TicketLike[] = [
      { status: "ok", id: "tk-1" },
      { status: "error", message: "slow down", details: { error: "MessageRateExceeded" } },
      { status: "ok", id: "tk-3" },
    ];
    const plan = planOutcomes(tickets, origins);

    const rowOne = plan.rowOutcomes.find((r) => r.outboxId === 1)!;
    expect(rowOne.retry).toBe(true);
    // The successful ticket is still recorded, so its receipt is collected.
    expect(plan.ticketRows.map((t) => t.ticketId)).toContain("tk-1");
  });

  it("carries the row's existing attempt count through for the backoff", () => {
    const tickets: TicketLike[] = [
      { status: "ok", id: "tk-1" },
      { status: "ok", id: "tk-2" },
      { status: "error", message: "boom", details: { error: "MessageRateExceeded" } },
    ];
    const plan = planOutcomes(tickets, origins);
    const rowTwo = plan.rowOutcomes.find((r) => r.outboxId === 2)!;
    expect(rowTwo.attempts).toBe(2);
    expect(rowTwo.retry).toBe(true);
  });

  it("records why nothing arrived even when it will not retry", () => {
    const tickets: TicketLike[] = [
      { status: "error", message: "too big", details: { error: "MessageTooBig" } },
      { status: "error", message: "too big", details: { error: "MessageTooBig" } },
      { status: "ok", id: "tk-3" },
    ];
    const plan = planOutcomes(tickets, origins);
    const rowOne = plan.rowOutcomes.find((r) => r.outboxId === 1)!;
    expect(rowOne.retry).toBe(false);
    expect(rowOne.error).toContain("MessageTooBig");
  });

  it("flags a config fault for retry and leaves every token alone", () => {
    const tickets: TicketLike[] = [
      { status: "error", message: "bad sender", details: { error: "MismatchSenderId" } },
      { status: "error", message: "bad sender", details: { error: "MismatchSenderId" } },
      { status: "error", message: "bad creds", details: { error: "InvalidCredentials" } },
    ];
    const plan = planOutcomes(tickets, origins);

    expect(plan.rowOutcomes.every((r) => r.retry)).toBe(true);
    expect(
      plan.tokenActions.every((a) => a.disposition.action === "retry_config_fault"),
    ).toBe(true);
    // Nothing disabled. This is the case that would otherwise empty the table.
    expect(plan.tokenActions.some((a) => a.disposition.action === "disable_token")).toBe(false);
  });

  it("ignores a ticket with no matching origin rather than guessing", () => {
    // A misattributed failure disables a device that was fine.
    const plan = planOutcomes(
      [{ status: "ok", id: "tk-1" }, { status: "ok", id: "tk-extra" }],
      [{ outboxId: 1, attempts: 0, token: "tok-1" }],
    );
    expect(plan.ticketRows).toHaveLength(1);
    expect(plan.ticketRows[0].ticketId).toBe("tk-1");
  });

  it("returns nothing for nothing", () => {
    const plan = planOutcomes([], []);
    expect(plan.ticketRows).toEqual([]);
    expect(plan.rowOutcomes).toEqual([]);
    expect(plan.tokenActions).toEqual([]);
  });
});
