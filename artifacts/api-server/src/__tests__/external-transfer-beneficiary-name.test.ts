import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "fs";
import path from "path";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
process.env.PSB_BASE_URL ??= "https://sandbox.example.invalid";
process.env.PSB_WAAS_USERNAME ??= "test-user";
process.env.PSB_WAAS_PASSWORD ??= "test-pass";
process.env.PSB_WAAS_CLIENT_ID ??= "test-client";
process.env.PSB_WAAS_CLIENT_SECRET ??= "test-secret";

const SRC = path.resolve(__dirname, "..");
const ROUTES = fs.readFileSync(path.join(SRC, "routes", "routes.ts"), "utf8");
const PSB_WAAS = fs.readFileSync(path.join(SRC, "psb-waas.ts"), "utf8");
const PSB_TRANSFERS = fs.readFileSync(path.join(SRC, "psb-transfers.ts"), "utf8");
const IPAYMENT = fs.readFileSync(path.join(SRC, "payment", "types", "IPaymentProvider.ts"), "utf8");

const codeOnly = (s: string): string =>
  s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/^\s*\/\/.*$/gm, " ");

type Reply = { httpStatus: number; body: unknown };

let reply: Reply = { httpStatus: 200, body: { status: "SUCCESS", responseCode: "00" } };
const calls: { url: string; body: any }[] = [];

const dispatchCalls = () => calls.filter((c) => c.url.includes("wallet_other_banks"));

beforeEach(() => {
  calls.length = 0;
  reply = { httpStatus: 200, body: { status: "SUCCESS", responseCode: "00" } };
  vi.stubGlobal("fetch", async (input: any, init?: any) => {
    const url = String(typeof input === "string" ? input : input?.url ?? input);
    if (/authenticate|token/i.test(url)) {
      return new Response(JSON.stringify({ accessToken: "stub-token", expiresIn: 3600 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    let body: any;
    try {
      body = init?.body ? JSON.parse(String(init.body)) : undefined;
    } catch {
      body = String(init?.body ?? "");
    }
    calls.push({ url, body });
    return new Response(JSON.stringify(reply.body), {
      status: reply.httpStatus,
      headers: { "content-type": "application/json" },
    });
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const sendMoney = async (overrides: Record<string, unknown> = {}) => {
  const transfers = await import("../psb-transfers");
  return transfers.sendMoney({
    amount: 1_050,
    reference: "PP-XFER-3",
    narration: "PulsePay Transfer",
    destinationBankCode: "000014",
    destinationAccountNumber: "0123456789",
    destinationAccountName: "PULSEPAY/LORD XALLY",
    sourceAccountNumber: "1100000001",
    ...overrides,
  } as any);
};

describe("the dispatch puts the beneficiary name on the wire", () => {
  it("sends the name it was given, where 9PSB read it", async () => {
    await sendMoney();
    expect(dispatchCalls()).toHaveLength(1);
    expect(dispatchCalls()[0]!.body?.customer?.account?.name).toBe("PULSEPAY/LORD XALLY");
  });

  it("trims the name rather than sending 9PSB whitespace", async () => {
    await sendMoney({ destinationAccountName: "  PULSEPAY/LORD XALLY  " });
    expect(dispatchCalls()[0]!.body?.customer?.account?.name).toBe("PULSEPAY/LORD XALLY");
  });

  it("refuses a nameless dispatch WITHOUT contacting the provider", async () => {
    await expect(sendMoney({ destinationAccountName: "   " })).rejects.toThrow(/name/i);
    expect(dispatchCalls(), "a nameless transfer was sent to 9PSB anyway").toHaveLength(0);
  });

  it("marks that refusal as provably pre-dispatch, so the debit can be returned", async () => {
    const waas = await import("../psb-waas");
    const err = await sendMoney({ destinationAccountName: "" }).catch((e) => e);
    expect(err.code).toBe("BENEFICIARY_NAME_REQUIRED");
    expect(waas.isRefusedBeforeDispatch(err)).toBe(true);
  });

  it("still reaches the provider when the name is present (the guard is not a wall)", async () => {
    const result = await sendMoney();
    expect(result.status).toBe("SUCCESS");
    expect(result.providerResponseCode).toBe("00");
  });
});

describe("the name cannot become optional again", () => {
  it("WalletToOtherBankParams requires it", () => {
    const decl = PSB_WAAS.slice(
      PSB_WAAS.indexOf("export interface WalletToOtherBankParams {"),
      PSB_WAAS.indexOf("\n}", PSB_WAAS.indexOf("export interface WalletToOtherBankParams {")),
    );
    expect(decl).toMatch(/destinationAccountName:\s*string/);
    expect(decl).not.toMatch(/destinationAccountName\?/);
  });

  it("sendMoney requires it", () => {
    const decl = PSB_TRANSFERS.slice(
      PSB_TRANSFERS.indexOf("export async function sendMoney("),
      PSB_TRANSFERS.indexOf("}): Promise<DisbursementResult>"),
    );
    expect(decl).toMatch(/destinationAccountName:\s*string/);
    expect(decl).not.toMatch(/destinationAccountName\?/);
  });

  it("the provider-agnostic contract has somewhere to put it, and requires it", () => {
    const decl = IPAYMENT.slice(
      IPAYMENT.indexOf("disburseFunds(params: {"),
      IPAYMENT.indexOf("}): Promise<DisbursementDTO>"),
    );
    expect(decl).toMatch(/destinationAccountName:\s*string/);
    expect(decl).not.toMatch(/destinationAccountName\?/);
  });

  it("no dispatch path defaults the name to an empty string", async () => {
    const live = codeOnly(PSB_WAAS);
    expect(live).not.toMatch(/destinationAccountName\s*\?\?\s*""/);
  });
});

describe("isRefusedBeforeDispatch draws the line money moves across", () => {
  const classify = async (err: unknown) => (await import("../psb-waas")).isRefusedBeforeDispatch(err);

  it("says yes to 9PSB's real validation refusal (HTTP 400, no responseCode)", async () => {
    expect(
      await classify(
        Object.assign(new Error("name is required"), {
          httpStatus: 400,
          raw: { status: "FAILED", message: "name is required" },
        }),
      ),
    ).toBe(true);
  });

  it("says no to a 4xx that CARRIES a response code", async () => {
    expect(
      await classify(
        Object.assign(new Error("system malfunction"), {
          httpStatus: 400,
          raw: { status: "FAILED", responseCode: "96" },
        }),
      ),
    ).toBe(false);
  });

  it("says no to a nested response code, which is where 9PSB usually put it", async () => {
    expect(
      await classify(
        Object.assign(new Error("declined"), {
          httpStatus: 400,
          raw: { status: "FAILED", data: { responseCode: "05" } },
        }),
      ),
    ).toBe(false);
  });

  it("says no to a 5xx, a timeout and a socket error — all unknown outcomes", async () => {
    expect(await classify(Object.assign(new Error("bad gateway"), { httpStatus: 502, raw: {} }))).toBe(false);
    expect(await classify(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }))).toBe(false);
    expect(await classify(Object.assign(new Error("econnreset"), { code: "ECONNRESET" }))).toBe(false);
  });

  it("says no to things that are not errors at all", async () => {
    expect(await classify(undefined)).toBe(false);
    expect(await classify("name is required")).toBe(false);
  });
});

describe("a TSQ's answer is read, not thrown away", () => {
  const requery = async () => {
    const transfers = await import("../psb-transfers");
    return transfers.getDisbursementStatus("PP-XFER-3");
  };

  it("reads 'Transaction not found' (43) as FAILED", async () => {
    reply = {
      httpStatus: 200,
      body: {
        status: "FAILED",
        message: "Transaction not found",
        data: { isSuccessful: false, responseCode: "43", status: "FAILED" },
      },
    };
    const result = await requery();
    expect(result.status).toBe("FAILED");
    expect(result.providerResponseCode).toBe("43");
    expect(result.providerMessage).toBe("Transaction not found");
  });

  it("still reads an approved transfer as SUCCESS", async () => {
    reply = {
      httpStatus: 200,
      body: {
        status: "SUCCESS",
        message: "Approved by Financial Institution",
        data: { isSuccessful: true, responseCode: "00", status: "SUCCESS" },
      },
    };
    expect((await requery()).status).toBe("SUCCESS");
  });

  it("reads a failure envelope with NO response code as PENDING, not FAILED", async () => {
    reply = { httpStatus: 200, body: { status: "FAILED", message: "Service unavailable" } };
    expect((await requery()).status).toBe("PENDING");
  });

  it("still throws when the provider did not answer the question (HTTP 5xx)", async () => {
    reply = { httpStatus: 500, body: { status: "FAILED", message: "Internal Server Error" } };
    await expect(requery()).rejects.toThrow();
  });

  it("does not swallow failures on the OTHER waas endpoints", async () => {
    reply = { httpStatus: 200, body: { status: "FAILED", message: "name is required" } };
    await expect(sendMoney()).rejects.toThrow(/name is required/);
    const requeryFlagSites = codeOnly(PSB_WAAS).match(/answerIncludesFailure:\s*true/g) ?? [];
    expect(requeryFlagSites).toHaveLength(1);
  });
});

describe("POST /api/transfers/external", () => {
  const block = (() => {
    const start = ROUTES.indexOf('app.post("/api/transfers/external"');
    expect(start, "the external transfer route was not found").toBeGreaterThan(-1);
    const end = ROUTES.indexOf('app.get("/api/transfers/history"', start);
    expect(end, "could not find the end of the external transfer handler").toBeGreaterThan(start);
    // The debit, dispatch and reversal now live in transfers/externalCore.ts, shared with
    // scheduled transfers; the route calls it. Read both as one handler.
    const core = require("node:fs").readFileSync(require("node:path").join(__dirname, "..", "transfers", "externalCore.ts"), "utf8");
    return codeOnly(ROUTES.slice(start, end)) + codeOnly(core);
  })();

  it("passes the resolved account name to the disbursement", () => {
    const call = block.slice(block.indexOf("transfers.sendMoney({"));
    expect(call).toMatch(/destinationAccountName:\s*accountName/);
  });

  it("validates the beneficiary name BEFORE the wallet is debited", () => {
    const trimIdx = block.search(/const accountName = String\(req\.body\?\.accountName \?\? ""\)\.trim\(\)/);
    expect(trimIdx, "the beneficiary name is not trimmed in the handler").toBeGreaterThan(-1);

    const refusalIdx = block.indexOf("account name, and amount are required");
    expect(refusalIdx).toBeGreaterThan(trimIdx);

    for (const moneyMove of ["db.transaction(async (tx)", "update(wallets)", "transfers.sendMoney({"]) {
      const idx = block.indexOf(moneyMove);
      expect(idx, `${moneyMove} not found in the handler`).toBeGreaterThan(-1);
      expect(
        idx,
        `${moneyMove} runs before the beneficiary name is validated — a transfer can be debited and then refused`,
      ).toBeGreaterThan(refusalIdx);
    }
  });

  it("asks the provider what happened when a dispatch throws, instead of assuming", () => {
    const catchIdx = block.indexOf("catch (mErr: any)");
    expect(catchIdx).toBeGreaterThan(-1);
    const handler = block.slice(catchIdx, catchIdx + 3000);
    expect(handler).toContain("transfers.isRefusedBeforeDispatch(mErr)");
    expect(handler).toContain("transfers.getDisbursementStatus(");
    expect(handler).toMatch(/verdict\?\.status === "FAILED"/);
    expect(handler).toContain("autoReverseFailedTransfer");
    expect(handler).not.toContain("flagTransferForRefund");
  });

  it("never credits the wallet directly on that path — one audited path still owns that", () => {
    const catchIdx = block.indexOf("catch (mErr: any)");
    const handler = block.slice(catchIdx, catchIdx + 3000);
    expect(handler).not.toContain("approveTransferRefund");
    expect(handler).not.toMatch(/update\(wallets\)/);
    expect(handler).not.toMatch(/creditWallet/);
  });

  it("tells a human immediately, because flagging removes it from the reconciler's sweep", () => {
    const catchIdx = block.indexOf("catch (mErr: any)");
    expect(block.slice(catchIdx, catchIdx + 3000)).toContain("notifyAdminsTransferNeedsRefund");
  });

  it("uses distinct HTTP and business outcomes for completed, pending, and failed transfers", () => {
    expect(block).toMatch(/status:\s*settled === "failed" \? 502 : settled === "pending" \? 202 : 200/);
    expect(block).toMatch(/success:\s*settled === "completed"/);
    expect(block).toContain('"pending_confirmation"');
    expect(block).toMatch(/settled === "pending" \? \{ accepted: true \}/);
  });

  it("persists the terminal 502 idempotency result so a retry cannot create another transfer", () => {
    const idempotencyCall = block.slice(
      block.indexOf("withIdempotency({"),
      block.indexOf("handler: async", block.indexOf("withIdempotency({")),
    );
    expect(idempotencyCall).toContain("persistStatuses: [502]");
  });

  it("does not email 'Transfer Initiated' for a transfer that was refused", () => {
    const emailIdx = block.indexOf("Initiated`");
    expect(emailIdx, "the initiated-transfer email was not found").toBeGreaterThan(-1);
    const guard = block.lastIndexOf("if (user?.email", emailIdx);
    expect(block.slice(guard, emailIdx)).toContain('settled !== "failed"');
  });
});

describe("the refusal message survives the clients that render it", () => {
  const MESSAGE_BUDGET = 180;

  const refusalMessage = (() => {
    const at = ROUTES.indexOf('"The receiving bank refused this transfer');
    expect(at, "the refusal message was not found in the route").toBeGreaterThan(-1);
    const tail = ROUTES.slice(at, ROUTES.indexOf("\n", ROUTES.indexOf('to your balance."', at)));
    return (tail.match(/"([^"]*)"/g) ?? []).map((s) => s.slice(1, -1)).join("");
  })();

  it("is within the budget both clients enforce", () => {
    expect(refusalMessage.length).toBeLessThanOrEqual(MESSAGE_BUDGET);
  });

  it("has real headroom, not four characters of luck", () => {
    expect(refusalMessage.length).toBeLessThanOrEqual(MESSAGE_BUDGET - 40);
  });

  it("still says the two things that matter", () => {
    expect(refusalMessage).toMatch(/refused/i);
    expect(refusalMessage).toMatch(/no money has left/i);
    expect(refusalMessage).toMatch(/returning the amount/i);
  });

  it("names no provider, per the vendor-names rule", () => {
    expect(refusalMessage).not.toMatch(/9psb|swerv|vtpass|flutterwave/i);
  });

  it("is pinned against the clients' actual limit, so the budget cannot drift", () => {
    for (const rel of [
      ["pulsepay-mobile", "lib", "errors.ts"],
      ["pulsepay-web", "src", "lib", "errors.ts"],
    ]) {
      const clientPath = path.join(SRC, "..", "..", ...rel);
      expect(fs.existsSync(clientPath), `${clientPath} does not exist`).toBe(true);
      const client = fs.readFileSync(clientPath, "utf8");
      const cap = client.match(/message\.length\s*>\s*(\d+)/);
      expect(cap, `no message-length cap found in ${clientPath}`).not.toBeNull();
      expect(
        Number(cap![1]),
        `${rel.join("/")} caps messages shorter than this route's copy`,
      ).toBeGreaterThanOrEqual(refusalMessage.length);
    }
  });
});

describe("the reconciler hands the approver the provider's own words", () => {
  const block = (() => {
    const start = ROUTES.indexOf("function startTransferReconciliation()");
    expect(start).toBeGreaterThan(-1);
    return codeOnly(ROUTES.slice(start, start + 6000));
  })();

  it("puts the response code and message into the refund reason", () => {
    expect(block).toMatch(/providerResponseCode/);
    expect(block).toContain("autoReverseFailedTransfer(");
    expect(block).toMatch(/The provider reported the transfer failed\.\$\{providerEvidence\}/);
  });

  it("keeps exactly one wording for 'a refund needs your decision'", () => {
    const code = codeOnly(ROUTES);
    const guarantee = code.match(/No money moves until an admin approves\./g) ?? [];
    expect(guarantee, "the approval guarantee must be written exactly once").toHaveLength(1);

    const notifier = code.match(/async function notifyAdminsTransferNeedsRefund\(/g) ?? [];
    expect(notifier, "one notifier, or the copy can drift again").toHaveLength(1);

    // One call site moved into transfers/externalCore.ts with the dispatch; the route injects it.
    const core = codeOnly(require("node:fs").readFileSync(require("node:path").join(__dirname, "..", "transfers", "externalCore.ts"), "utf8"));
    const calls = (code + core).match(/notifyAdminsTransferNeedsRefund\(/g) ?? [];
    expect(calls.length, "declaration plus both call sites").toBe(3);

    const fn = code.slice(
      code.indexOf("async function notifyAdminsTransferNeedsRefund("),
      code.indexOf("function formatAmount("),
    );
    expect(fn).toContain('logSecurityEvent("transfer_refund_awaiting_approval"');
    expect(fn, "sendEmail here is what caused the flood").not.toContain("sendEmail");
  });
});
