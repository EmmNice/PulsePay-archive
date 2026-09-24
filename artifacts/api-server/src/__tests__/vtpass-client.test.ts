import { describe, it, expect } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const {
  classifyVtpass,
  costOf,
  isVtpassRequestId,
  lagosStamp,
  transactionStatusOf,
  vtpassRequestId,
} = await import("../vtpass");

const reply = (code: string | null, status?: string, extra: Record<string, unknown> = {}) => ({
  httpStatus: 200,
  envelope: {
    ...(code === null ? {} : { code }),
    content: status || Object.keys(extra).length ? { transactions: { ...(status ? { status } : {}), ...extra } } : undefined,
  },
});

const verdictOf = (code: string | null, status?: string) => classifyVtpass(reply(code, status)).verdict;

describe("code 000 is not success on its own", () => {
  it("is DELIVERED only when the nested status says delivered", () => {
    expect(verdictOf("000", "delivered")).toBe("DELIVERED");
  });

  it("is INDETERMINATE when the nested status is pending or initiated", () => {
    expect(verdictOf("000", "pending")).toBe("INDETERMINATE");
    expect(verdictOf("000", "initiated")).toBe("INDETERMINATE");
  });

  it("is INDETERMINATE when there is no nested status at all", () => {
    expect(verdictOf("000")).toBe("INDETERMINATE");
  });

  it("is INDETERMINATE for a status nobody has documented", () => {
    expect(verdictOf("000", "quantum")).toBe("INDETERMINATE");
  });

  it("is FAILED when the nested status itself states failure", () => {
    expect(verdictOf("000", "failed")).toBe("FAILED");
    expect(verdictOf("000", "reversed")).toBe("FAILED");
  });

  it("reads the status case- and whitespace-insensitively", () => {
    expect(classifyVtpass({ httpStatus: 200, envelope: { code: "000", content: { transactions: { status: " Delivered " } } } }).verdict)
      .toBe("DELIVERED");
  });
});

describe("the four codes the brief named must never look like failure", () => {
  it.each([
    ["099", "transaction is processing"],
    ["014", "request id already exists — a previous attempt was accepted"],
    ["019", "likely duplicate within 30 seconds"],
    ["089", "previous request still processing"],
  ])("code %s is INDETERMINATE (%s)", (code) => {
    expect(verdictOf(code)).toBe("INDETERMINATE");
  });

  it("and none of them is treated as retryable-with-a-new-id either", () => {
    for (const code of ["099", "014", "019", "089"]) {
      expect(verdictOf(code)).not.toBe("FAILED");
      expect(verdictOf(code)).not.toBe("NO_ATTEMPT");
    }
  });
});

describe("codes where the provider states a verdict are safe to refund", () => {
  it.each([
    ["016", "transaction failed"],
    ["091", "not processed — the doc says you will not be charged"],
    ["040", "reversed to our wallet"],
    ["013", "below minimum amount"],
    ["017", "above maximum amount"],
    ["031", "below minimum quantity"],
    ["032", "above maximum quantity"],
  ])("code %s is FAILED (%s)", (code) => {
    expect(verdictOf(code)).toBe("FAILED");
  });
});

describe("codes where the request was rejected before any vend permit a fallback", () => {
  it.each([
    ["010", "variation code does not exist — our map is wrong"],
    ["011", "invalid arguments — our payload is wrong"],
    ["012", "product does not exist"],
    ["018", "LOW WALLET BALANCE — VTpass could not fund the vend"],
    ["021", "account locked"],
    ["022", "account suspended"],
    ["023", "API access not enabled"],
    ["024", "account inactive"],
    ["027", "IP not whitelisted"],
    ["028", "product not whitelisted"],
    ["034", "service suspended"],
    ["035", "service inactive"],
    ["085", "improper request id — rejected on validation"],
    ["087", "invalid credentials"],
  ])("code %s is NO_ATTEMPT (%s)", (code) => {
    expect(verdictOf(code)).toBe("NO_ATTEMPT");
  });

  it("treats an unauthorised HTTP status with no code as nothing-attempted", () => {
    expect(classifyVtpass({ httpStatus: 401, envelope: {} }).verdict).toBe("NO_ATTEMPT");
    expect(classifyVtpass({ httpStatus: 403, envelope: {} }).verdict).toBe("NO_ATTEMPT");
  });
});

describe("anything unrecognised defaults to not touching the money", () => {
  it("is INDETERMINATE for an unknown code", () => {
    expect(verdictOf("777")).toBe("INDETERMINATE");
  });

  it("is INDETERMINATE for a missing code", () => {
    expect(verdictOf(null)).toBe("INDETERMINATE");
  });

  it("is INDETERMINATE for an empty or unparseable envelope", () => {
    expect(classifyVtpass({ httpStatus: 200, envelope: {} }).verdict).toBe("INDETERMINATE");
    expect(classifyVtpass({ httpStatus: 500, envelope: undefined }).verdict).toBe("INDETERMINATE");
    expect(classifyVtpass({ httpStatus: 200, envelope: "<html>oops</html>" }).verdict).toBe("INDETERMINATE");
  });

  it("treats 015 INVALID REQUEST ID as indeterminate, not as never-happened", () => {
    expect(verdictOf("015")).toBe("INDETERMINATE");
  });

  it("treats 030 BILLER NOT REACHABLE as indeterminate", () => {
    expect(verdictOf("030")).toBe("INDETERMINATE");
  });

  it("gives every verdict a human reason, so a log line explains itself", () => {
    for (const code of ["000", "016", "018", "099", "777"]) {
      expect(classifyVtpass(reply(code)).reason.length).toBeGreaterThan(8);
    }
  });
});

describe("the request id satisfies VTpass's rule", () => {
  const AT = new Date("2026-09-05T09:30:00Z");

  it("starts with 12 digits of Lagos date and time", () => {
    expect(lagosStamp(AT)).toBe("202609051030");
    expect(vtpassRequestId("airtime", 42, AT)).toMatch(/^202609051030/);
  });

  it("is at least 12 characters and numeric for the first 12", () => {
    const id = vtpassRequestId("data", 7, AT);
    expect(id.length).toBeGreaterThanOrEqual(12);
    expect(id.slice(0, 12)).toMatch(/^\d{12}$/);
  });

  it("converts UTC to Lagos rather than assuming they are the same", () => {
    expect(lagosStamp(new Date("2026-09-05T23:30:00Z"))).toBe("202609060030");
  });

  it("renders Lagos midnight as 00, never 24", () => {
    expect(lagosStamp(new Date("2026-09-05T23:00:00Z"))).toBe("202609060000");
  });

  it("carries our marker and the transaction id, because it cannot be recomputed", () => {
    expect(vtpassRequestId("airtime", 42, AT)).toBe("202609051030VTA0000000042");
    expect(vtpassRequestId("data", 42, AT)).toBe("202609051030VTD0000000042");
  });

  it("pairs the credential with the HTTP verb, GET→public and POST→secret", async () => {
    const src = (await import("node:fs")).readFileSync(
      (await import("node:path")).join(import.meta.dirname, "..", "vtpass.ts"),
      "utf8",
    );
    expect(src).toContain(
      '...(method === "POST"\n          ? { "secret-key": cfg.secretKey, "Content-Type": "application/json" }\n          : { "public-key": cfg.publicKey }),',
    );
    const fn = src.slice(src.indexOf("export async function walletBalance"));
    expect(fn.slice(0, fn.indexOf("\n}"))).toContain('"/api/balance", "GET"');
  });

  it("recognises its own references and rejects the other providers'", () => {
    expect(isVtpassRequestId("202609051030VTA0000000042")).toBe(true);
    expect(isVtpassRequestId("9PA000000000000042")).toBe(false);
    expect(isVtpassRequestId("FWA42")).toBe(false);
    expect(isVtpassRequestId("REFUND-42")).toBe(false);
    expect(isVtpassRequestId(null)).toBe(false);
    expect(isVtpassRequestId("")).toBe(false);
  });

  it("distinguishes airtime from data, so a reference names its own product", () => {
    expect(vtpassRequestId("airtime", 1, AT)).not.toBe(vtpassRequestId("data", 1, AT));
  });
});

describe("the real cost is read from the provider's own numbers", () => {
  const airtime = {
    content: {
      transactions: {
        amount: "20",
        commission: 0.7000000000000001,
        total_amount: 19.3,
        commission_details: { rate: "3.50", rate_type: "percent" },
      },
    },
  };

  it("extracts face value, commission and what we were actually charged", () => {
    const cost = costOf(airtime)!;
    expect(cost.faceValue).toBe(20);
    expect(cost.totalCharged).toBe(19.3);
    expect(cost.commission).toBeCloseTo(0.7, 5);
    expect(cost.rate).toBe("3.50");
  });

  it("parses the numbers whether they arrive as strings or numbers", () => {
    const asNumbers = { content: { transactions: { amount: 100, commission: 4, total_amount: 96 } } };
    expect(costOf(asNumbers)!.faceValue).toBe(100);
    expect(costOf(asNumbers)!.totalCharged).toBe(96);
  });

  it("returns null rather than a guess when total_amount is absent", () => {
    expect(costOf({ content: { transactions: { amount: "20", commission: 0.7 } } })).toBeNull();
    expect(costOf({ content: {} })).toBeNull();
    expect(costOf({})).toBeNull();
    expect(costOf(null)).toBeNull();
  });

  it("defaults a missing commission to zero rather than dropping the row", () => {
    const cost = costOf({ content: { transactions: { amount: "20", total_amount: 20 } } })!;
    expect(cost.commission).toBe(0);
    expect(cost.totalCharged).toBe(20);
  });

  it("reads the transaction status helper independently", () => {
    expect(transactionStatusOf({ content: { transactions: { status: "delivered" } } })).toBe("delivered");
    expect(transactionStatusOf({})).toBeNull();
  });
});
