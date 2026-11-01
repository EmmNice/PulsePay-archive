import { describe, expect, it } from "vitest";

import { proposeDestinations } from "../destinations.js";

const salaryButton = (message: string) =>
  proposeDestinations({ message, vaults: [] } as any).some((d) => d.destination === "money_manager_salary");

describe("a customer asking how to set up or plan Money Manager is offered the salary screen", () => {
  it.each([
    "how do I set up money manager",
    "I don't understand how money manager works",
    "Can you explain money manager to me",
    "help me plan my money manager",
    "what percentage of my income should I save and spend",
    "how do I split my money between saving and spending",
    "how should I divide my pay into savings and spending",
    "how much to save and spend in percent",
  ])("%s", (q) => {
    expect(salaryButton(q)).toBe(true);
  });

  it.each([
    "how much should I save to buy a car by December",
    "what did I spend on food last month",
    "what percent of my spending went on transport",
    "show my balance",
  ])("not for: %s", (q) => {
    expect(salaryButton(q)).toBe(false);
  });
});
