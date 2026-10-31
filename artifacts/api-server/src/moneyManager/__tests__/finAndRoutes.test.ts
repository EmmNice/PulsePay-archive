import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const { parseBillRequest, proposeActions, nextDueOnDay } = await import("../../fin/actions.js");
const { proposeDestinations } = await import("../../fin/destinations.js");
const { SAFE_FIN_ACTIONS } = await import("../../fin/actionSafety.js");
const { buildFinSystemPrompt } = await import("../../ai/prompts/fin.js");
const { salaryMessage, billReminderText, isDaytimeInLagos, isSummaryTime } = await import("../sweep.js");

const SRC = join(import.meta.dirname, "..", "..");
const read = (...p: string[]) => readFileSync(join(SRC, ...p), "utf8");
const lagos = (iso: string) => new Date(Date.parse(`${iso}+01:00`));
const now = lagos("2026-11-10T12:00:00");

describe("Fin tracking a bill", () => {
  it("reads the bill, amount, how often and the day", () => {
    expect(parseBillRequest("Remind me to pay my rent of ₦150k on the 25th every month", now)).toEqual({
      name: "Rent",
      category: "rent",
      amount: 150_000,
      frequency: "monthly",
      nextDueDate: "2026-11-25",
    });
    expect(parseBillRequest("track my DStv 15,700 monthly on the 3rd", now)).toMatchObject({
      name: "DStv",
      category: "cable",
      amount: 15_700,
      nextDueDate: "2026-12-03",
    });
    expect(parseBillRequest("I pay school fees 450k every 3 months on the 5th", now)).toMatchObject({
      name: "School fees",
      frequency: "quarterly",
    });
  });

  it("does not guess what was not said", () => {
    expect(parseBillRequest("remind me to pay rent 150k", now)).toBeNull(); // no day, no frequency
    expect(parseBillRequest("remind me to pay rent on the 25th monthly", now)).toBeNull(); // no amount
    expect(parseBillRequest("how much did I spend on data?", now)).toBeNull();
  });

  it("works out the next due date on that day, today included", () => {
    expect(nextDueOnDay(10, now)).toBe("2026-11-10");
    expect(nextDueOnDay(31, now)).toBe("2026-11-30");
    expect(nextDueOnDay(5, lagos("2026-12-20T09:00:00"))).toBe("2027-01-05");
  });

  it("offers a confirm button that needs no PIN, and not for a bill already tracked", () => {
    const msg = "remind me to pay my rent of 150k on the 25th every month";
    const offered = proposeActions({ message: msg, now, makeId: () => "fa_1" });
    expect(offered).toHaveLength(1);
    expect(offered[0]).toMatchObject({ kind: "track_bill", requiresPin: false, endpoint: "/api/fin/actions/fa_1/confirm" });
    expect(offered[0]!.summary).toContain("Nothing is paid automatically");
    expect(proposeActions({ message: msg, now, existingBillNames: ["rent"] })).toEqual([]);
  });

  it("is on the allowlist and writes only the bills table", () => {
    expect(SAFE_FIN_ACTIONS).toContain("track_bill");
    const executor = read("fin", "actionExecutor.ts");
    const body = executor.slice(executor.indexOf("async function execTrackBill"), executor.indexOf("export async function executeFinAction"));
    expect(body).toContain("createBill(");
    expect(body).not.toMatch(/wallets|transactions|vault_deposit|transfer/);
  });
});

describe("Fin and the salary plan", () => {
  it("hands planning a salary split to the salary screen, where the PIN is asked", () => {
    expect(proposeDestinations({ message: "help me split my salary when it comes" })).toEqual([
      expect.objectContaining({ destination: "money_manager_salary" }),
    ]);
    expect(proposeDestinations({ message: "Abeg plan my salary make I fit save" })[0]?.destination).toBe("money_manager_salary");
    expect(proposeDestinations({ message: "what is my balance" })).toEqual([]);
  });
});

describe("what Fin is told", () => {
  const ctx: any = {
    currency: "NGN",
    balance: 200_000,
    periodLabel: "November to date",
    transactionCount: 0,
    totalIncome: 0,
    totalExpenses: 0,
    spendingByCategory: [],
    spendingByMerchant: [],
    recentTransactions: [],
    asOf: { iso: now.toISOString(), date: "2026-11-10", human: "10 November 2026" },
    periods: [],
    moneyManager: {
      safeToSpend: {
        amount: 140_000,
        perDay: 9_333.33,
        daysLeft: 15,
        windowEnds: "2026-11-25",
        endsAtPayday: true,
        reserved: { bills: 15_000, subscriptions: 5_000, savings: 10_000, setAside: 30_000, total: 60_000 },
        shortfall: 0,
      },
      salary: {
        hasPlan: true,
        employerName: "Acme",
        expectedAmount: 300_000,
        expectedDay: 25,
        automatic: true,
        nextPayday: "2026-11-25",
        splits: [{ label: "Savings", destination: "vault", amount: 60_000 }],
        leftToSpend: 240_000,
        lastSalary: {
          amount: 302_500,
          receivedAt: "2026-10-25",
          status: "allocated",
          splits: [
            { label: "Savings", destination: "vault", amount: 60_500, status: "moved" },
            { label: "Rent", destination: "set_aside", amount: 50_000, status: "set_aside" },
          ],
          leftToSpend: 192_000,
        },
        suggestion: null,
      },
      bills: [{ name: "DStv", amount: 15_000, dueDate: "2026-11-12", state: "due_soon", frequency: "monthly" }],
      customBudgets: [{ name: "Food", limit: 50_000, spent: 42_000 }],
      insights: [{ title: "Fees this month", body: "You have paid ₦600 in fees." }],
      categoryHistory: {
        months: ["August 2026", "September 2026", "October 2026"],
        rows: [{ label: "Data", byMonth: [8_000, 8_000, 23_000], total: 39_000 }],
      },
    },
  };

  it("gets the calculated figures in figures, never in words", () => {
    const text = buildFinSystemPrompt(ctx);
    expect(text).toContain("## MONEY MANAGER");
    expect(text).toContain("Safe to spend: ₦140,000.00 until 2026-11-25");
    expect(text).toContain("DStv: ₦15,000.00 monthly, next due 2026-11-12");
    expect(text).toContain("Food: spent ₦42,000.00 of a ₦50,000.00 budget");
    expect(text).toContain("Automatic splitting is ON");
    expect(text).toContain("Never say you have changed it");
    expect(text).not.toMatch(/thousand naira/);
  });

  it("gets what actually happened to the last salary, and category totals it must not re-add", () => {
    const text = buildFinSystemPrompt(ctx);
    expect(text).toContain("Last salary, ACTUAL: ₦302,500.00 received 2026-10-25");
    expect(text).toContain("Savings ₦60,500.00 moved into a Vault, Rent ₦50,000.00 kept aside in the wallet");
    expect(text).toContain("Left to spend from it: ₦192,000.00");
    expect(text).toContain(
      "- Data: August 2026 ₦8,000.00, September 2026 ₦8,000.00, October 2026 (this month so far) ₦23,000.00; total for the three months ₦39,000.00",
    );
    expect(text).toContain("never present the total as one month");
    expect(text).toContain("Never add the months up yourself");
  });
});

describe("Fin answers in the customer's language", () => {
  it("replies in Pidgin to Pidgin, typed or spoken", async () => {
    const { buildFinVoiceStandard } = await import("../../ai/prompts/finVoice.js");
    expect(buildFinVoiceStandard()).toContain("your whole reply is in simple, respectful Nigerian Pidgin");
    expect(buildFinVoiceStandard()).toContain("Never switch to Pidgin because a word looks like Pidgin");
  });

  it("recognises Pidgin, and does not mistake English for it", async () => {
    const { looksLikePidgin } = await import("../../fin/language.js");
    for (const m of ["Abeg, how much I fit spend till my next salary?", "wetin I spend for data", "I don pay my DStv?", "how far, my money dey ok?"]) {
      expect(looksLikePidgin(m), m).toBe(true);
    }
    for (const m of [
      "How much can I spend until payday?",
      "What did I spend on data in October?",
      "Is my Dangote shares payment done?",
      // Each of these used to be answered in Pidgin.
      "I don't know how much I spent last week",
      "I don't think I can go to the market, am I over budget?",
      "How far can my money go this month?",
      "I am going to pay my rent, can I afford it?",
      "Don't send anything, just tell me my balance",
      "You don't need to explain, I just want plenty of savings",
      "Can I fit a new phone into my budget?",
      "I am not sure if I should go ahead with the loan",
      "Please go over my spending for me",
      "What am I spending the most on?",
      "How I go about saving for a car is my question",
      "Should I go to the bank or pay online?",
      "I suppose I should save more",
      "That makes sense, thanks",
      "I want 50k for a new phone",
      "Where did all my money go?",
      "If I go ahead with the loan, can I still pay rent?",
    ]) {
      expect(looksLikePidgin(m), m).toBe(false);
    }
    for (const m of ["I dey owe Carbon 50k", "my money dey reach month end?", "make I save small small", "na how much I spend for October?", "e go reach?", "no vex, show me my balance", "I wan gather 200k for my wedding", "How I go take manage my salary of 70k?", "my salary na 95k for month, I go pay tax?", "I fit afford 70k shoe this month?", "My money go reach month end?"]) {
      expect(looksLikePidgin(m), m).toBe(true);
    }
    const { languageInstruction, PIDGIN_TURN_INSTRUCTION, ENGLISH_TURN_INSTRUCTION } = await import("../../fin/language.js");
    expect(languageInstruction("wetin I spend?", [])).toBe(PIDGIN_TURN_INSTRUCTION);
    // Back to English after a Pidgin exchange.
    expect(languageInstruction("What bills do I have?", ["abeg how much I fit spend"])).toBe(ENGLISH_TURN_INSTRUCTION);
    // English is always stated, so the model never chooses Pidgin by itself.
    expect(languageInstruction("What bills do I have?", ["How much can I spend?"])).toBe(ENGLISH_TURN_INSTRUCTION);
    const routes = read("routes", "routes.ts");
    expect(routes).toContain("turnInstructions.push(language);");
    const { replyLanguageFor } = await import("../../fin/language.js");
    expect(replyLanguageFor("abeg wetin I spend", [])).toBe("pidgin");
    expect(replyLanguageFor("What bills do I have?", ["wetin I spend"])).toBe("english");
    expect(replyLanguageFor("What bills do I have?", [])).toBe("english");
    expect(replyLanguageFor("I don't know what I spent", [])).toBe("english");
    const ai = read("ai", "AIService.ts");
    expect(ai).toContain('`${safeMessage}\\n\\n(Reply in Nigerian Pidgin.)`');
    expect(ai).toContain('`${safeMessage}\\n\\n(Reply in English.)`');
  });
});

describe("Money Manager notifications", () => {
  it("say plainly what happened to a salary", () => {
    const done = salaryMessage({
      eventId: 1,
      userId: "u",
      amount: 300_000,
      status: "allocated",
      splits: [
        { label: "Savings", destination: "vault", amount: 60_000, status: "moved" },
        { label: "Rent", destination: "set_aside", amount: 100_000, status: "set_aside" },
      ],
    });
    expect(done.body).toBe("₦300,000 came in. ₦60,000 moved to your Vaults, ₦100,000 kept aside.");
    const partial = salaryMessage({
      eventId: 1,
      userId: "u",
      amount: 300_000,
      status: "partial",
      splits: [{ label: "Savings", destination: "vault", amount: 60_000, status: "insufficient" }],
    });
    expect(partial.title).toMatch(/not finished/);
    expect(partial.body).toContain("Savings could not be done");
  });

  it("remind about bills by the day, and only in the daytime", () => {
    expect(billReminderText({ name: "Rent", amount: 150_000, nextDueDate: "2026-11-12" }, "2026-11-10")).toBe(
      "Rent (₦150,000) is due in 2 days.",
    );
    expect(billReminderText({ name: "Rent", amount: 150_000, nextDueDate: "2026-11-10" }, "2026-11-10")).toContain("due today");
    expect(isDaytimeInLagos(lagos("2026-11-10T06:30:00"))).toBe(false);
    expect(isDaytimeInLagos(lagos("2026-11-10T09:00:00"))).toBe(true);
    expect(isSummaryTime(lagos("2026-11-09T09:00:00"))).toBe(true); // a Monday
    expect(isSummaryTime(lagos("2026-11-10T09:00:00"))).toBe(false);
  });
});

describe("Money Manager routes", () => {
  const routes = read("moneyManager", "routes.ts");

  it("are all behind sign-in and the service switch", () => {
    const customer = [...routes.matchAll(/app\.(get|post|put|delete)\(\s*"(\/api\/money-manager[^"]*)"/g)];
    expect(customer.length).toBeGreaterThanOrEqual(15);
    for (const m of customer) {
      const at = routes.indexOf(m[0]);
      const line = routes.slice(at, routes.indexOf("async (req", at));
      expect(line, m[2]).toMatch(/\.\.\.base|isAuthenticated[\s\S]*service/);
    }
  });

  it("ask for the PIN before money can move", () => {
    const allocate = routes.slice(routes.indexOf('"/api/money-manager/salary/events/:id/allocate"'));
    expect(allocate.slice(0, 400)).toContain("...moneyMovement");
    expect(allocate.slice(0, 400)).toContain('idempotent("money-manager.salary.allocate"');
    expect(routes).toMatch(/const moneyMovement = \[[\s\S]*requirePinForDebit\(getUserId, "transfer"\)/);
    const save = routes.slice(routes.indexOf('app.put("/api/money-manager/salary"'));
    expect(save.slice(0, 200)).toContain("pinWhenAutomatic");
    expect(routes).toMatch(/if \(req\.body\?\.autoAllocate !== true\) return next\(\);/);
  });

  it("give staff counts only, never a customer's records", () => {
    const admin = routes.slice(routes.indexOf('"/api/admin/money-manager/summary"'));
    expect(admin).toContain("...deps.adminOnly");
    expect(admin).not.toMatch(/SELECT[^;]*\buser_id\b(?!\))/);
    expect(admin).not.toMatch(/employer_name|payer_name|\bname\b,/);
  });

  it("are registered with the staff checks", () => {
    const main = read("routes", "routes.ts");
    expect(main).toMatch(/registerMoneyManagerRoutes\(app, \{[\s\S]*adminOnly: \[isAdminMiddleware, isFinanceAdminMiddleware\]/);
  });
});
