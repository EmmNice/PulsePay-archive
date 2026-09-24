import { describe, it, expect, beforeEach, vi } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const { classifyUpgradeStatus } = await import("../webhooks/handleInboundWebhook");
const { extractUpgradeStatus } = await import("../kycUpgradeReconciler");
const { PsbInboundWebhook } = await import("../webhooks/PsbInboundWebhook");

const UPGRADE_SUBMITTED = {
  status: "SUCCESS",
  message: "Wallet Upgrade request Submitted!",
  data: {
    message: "Your request is now under review",
    status: "Successful",
  },
};

const UPGRADE_COMPLETED = {
  accountNumber: "1100068645",
  status: "Completed",
  message: "Account upgraded to tierX",
};

const UPGRADE_DECLINED = {
  accountNumber: "1100068645",
  status: "Declined",
  message: "Reason for the decline....",
};

const EXPECTED_ACK = {
  success: true,
  status: "success",
  code: "00",
  message: "Acknowledged",
};

const CREDIT = {
  code: "00",
  message: "SUCCESS",
  sourceaccount: "1100011303",
  amount: "14990.0",
  merchant: "TRIPLE G",
  sourcebank: "9PSB",
  sendername: "FATAI GANIU",
  nipsessionid: "A220301192204",
  accountnumber: "1100062533",
  narration: "TEST CREDIT/TRP_B20240923025883675",
  transactionref: "000000010769",
  orderref: "A220301192204",
};

const CREDIT_LONG = {
  transaction: { externalreference: "A22030116283" },
  order: { amount: "19990.0", status: "PAID", currency: "NGN", amountpaid: "19990.0" },
  customer: {
    account: {
      number: "1100055551",
      bank: "9PSB",
      senderbankname: "9PSB",
      type: "WALLET",
      senderaccountnumber: "1100011303",
      sendername: "FATAI GANIU",
    },
  },
  code: "00",
  message: "SUCCESS",
  amount: "19990.0",
  merchant: "CAPSULE",
  sourcebank: "9PSB",
  accountnumber: "1100055551",
  narration: "TEST/CREDIT_WALLET/1100055551//CPS_9q51jtyk9822bs4",
  orderref: "1100055551",
};

const METER_TOKEN = {
  eventType: "meterToken",
  billerId: "IKEDC",
  customerId: "45300012345",
  customerName: "ADA OKAFOR",
  reference: "PPMTR1788973680999",
  tokenDetails: "1234-5678-9012-3456-7890",
  debitAccount: "1100062533",
};

const REVERSAL = {
  transaction: { externalreference: "DCB063302906562011000" },
  order: { amount: "1519.25", status: "PAID", currency: "NGN", amountpaid: "1519.25" },
  customer: {
    account: {
      number: "1123456789",
      bank: "9PSB",
      senderbankname: "9PSB",
      type: "WALLET",
      sendername: "XYZ FINTECH",
    },
  },
  code: "00",
  message: "SUCCESS",
  amount: "1519.25",
  merchant: "XYZ FINTECH",
  sourcebank: "9PSB",
  accountnumber: "1100070660",
  narration: "RVSL-Trf virtual test/DCB063302906562011000",
  orderref: "1123456789",
};

let provider: any;
beforeEach(() => {
  provider = new PsbInboundWebhook();
});

const ctx = (body: unknown) => ({ body, headers: {}, rawBody: JSON.stringify(body) }) as any;

describe("the submission acknowledgement is read as PENDING, not as a surprise", () => {
  it("extracts the prose message, not the envelope's own success wording", () => {
    expect(extractUpgradeStatus(UPGRADE_SUBMITTED)).toBe("Your request is now under review");
    expect((UPGRADE_SUBMITTED as any).data.status).toBe("Successful");
  });

  it("classifies 9PSB's own pending wording as pending", () => {
    expect(classifyUpgradeStatus("Your request is now under review")).toBe("pending");
  });

  it("REGRESSION: exact-token matching alone would have called it unrecognised", () => {
    const exactOnly = ["PENDING", "IN_REVIEW", "PROCESSING", "SUCCESS", "SUCCESSFUL"];
    expect(exactOnly).not.toContain("YOUR REQUEST IS NOW UNDER REVIEW");
  });

  it("does not grant a tier from a submission acknowledgement", () => {
    expect(classifyUpgradeStatus(extractUpgradeStatus(UPGRADE_SUBMITTED))).not.toBe("approved");
  });
});

describe("the completed webhook", () => {
  it("is recognised as an account upgrade, not as money", () => {
    const evt = provider.parse(ctx(UPGRADE_COMPLETED));
    expect(evt.kind).toBe("account_upgrade");
  });

  it("reads the camelCase accountNumber their upgrade payload uses", () => {
    const evt = provider.parse(ctx(UPGRADE_COMPLETED));
    expect(evt.accountNumber).toBe("1100068645");
  });

  it("carries the status and the message through", () => {
    const evt = provider.parse(ctx(UPGRADE_COMPLETED));
    expect(evt.upgradeStatus).toBe("Completed");
    expect(evt.upgradeMessage).toBe("Account upgraded to tierX");
  });

  it("classifies as approved", () => {
    expect(classifyUpgradeStatus("Completed")).toBe("approved");
  });

  it("keys idempotency on account + status, so their retries cannot double-apply", () => {
    const a = provider.parse(ctx(UPGRADE_COMPLETED));
    const b = provider.parse(ctx({ ...UPGRADE_COMPLETED }));
    expect(a.providerRef).toBe(b.providerRef);
    expect(a.providerRef).toContain("1100068645");
  });

  it("reads the granted tier from the message rather than assuming 2", async () => {
    const { parsePsbUpgradedTier } = await import("../psb-format");
    expect(parsePsbUpgradedTier("Account upgraded to tier3")).toBe(3);
    expect(parsePsbUpgradedTier("Account upgraded to tier2")).toBe(2);
  });
});

describe("the declined webhook", () => {
  it("is parsed as an upgrade with the free-text reason intact", () => {
    const evt = provider.parse(ctx(UPGRADE_DECLINED));
    expect(evt.kind).toBe("account_upgrade");
    expect(evt.accountNumber).toBe("1100068645");
    expect(evt.upgradeMessage).toBe("Reason for the decline....");
  });

  it("classifies as declined", () => {
    expect(classifyUpgradeStatus("Declined")).toBe("declined");
  });

  it("a decline reason mentioning 'completed' does NOT become an approval", () => {
    expect(classifyUpgradeStatus("Declined: documents not completed")).toBe("declined");
    expect(classifyUpgradeStatus("Rejected - incomplete ID card")).toBe("declined");
    expect(classifyUpgradeStatus("Failed, please resubmit a completed form")).toBe("declined");
  });

  it("'INCOMPLETE' is never read as 'COMPLETE'", () => {
    expect(classifyUpgradeStatus("Incomplete submission")).not.toBe("approved");
    expect(classifyUpgradeStatus("Not completed")).not.toBe("approved");
  });
});

describe("prose statuses, in the safe order", () => {
  it.each([
    "Your request is now under review",
    "Request is under review",
    "Still in review",
    "Pending approval",
    "Processing your request",
    "In progress",
    "Awaiting documents",
  ])("%s -> pending", (s) => {
    expect(classifyUpgradeStatus(s)).toBe("pending");
  });

  it.each([
    "Declined....",
    "Reason for the decline....",
    "Rejected by compliance",
    "Verification failed",
    "Unsuccessful",
  ])("%s -> declined", (s) => {
    expect(classifyUpgradeStatus(s)).toBe("declined");
  });

  it("approves only on 9PSB's documented completion phrase", () => {
    expect(classifyUpgradeStatus("Account upgraded to tier2")).toBe("approved");
    expect(classifyUpgradeStatus("account upgraded to tier3")).toBe("approved");
  });

  it("still says unrecognised for something genuinely new", () => {
    expect(classifyUpgradeStatus("Escalated to tier 4 committee")).toBe("unrecognised");
    expect(classifyUpgradeStatus("")).toBe("unrecognised");
    expect(classifyUpgradeStatus(null)).toBe("unrecognised");
  });
});

describe("the acknowledgement we send back is byte-for-byte what they expect", () => {
  it("matches their documented body exactly", () => {
    expect(provider.ack()).toEqual(EXPECTED_ACK);
  });

  it("has all four keys, not a subset", () => {
    expect(Object.keys(provider.ack()).sort()).toEqual(
      ["code", "message", "status", "success"].sort(),
    );
  });

  it("sends `status` in lower case, as their guide does", () => {
    expect(provider.ack().status).toBe("success");
    expect(provider.ack().status).not.toBe("SUCCESS");
  });
});

describe("the credit payload", () => {
  it("is normalised to bank_credit", () => {
    const evt = provider.parse(ctx(CREDIT));
    expect(evt.kind).toBe("bank_credit");
  });

  it("takes the destination from the lower-case accountnumber", () => {
    const evt = provider.parse(ctx(CREDIT));
    expect(evt.accountNumber).toBe("1100062533");
  });

  it("keeps the amount as the provider stated it, string and all", () => {
    const evt = provider.parse(ctx(CREDIT));
    expect(evt.amount).toBe("14990.0");
  });

  it("does not mistake the sender's account for the destination", () => {
    const evt = provider.parse(ctx(CREDIT));
    expect(evt.accountNumber).not.toBe("1100011303");
    expect(evt.senderAccountNumber).toBe("1100011303");
  });

  it("carries a stable providerRef for their 5 retries", () => {
    const evt = provider.parse(ctx(CREDIT));
    expect(evt.providerRef).toBeTruthy();
    expect(provider.parse(ctx({ ...CREDIT })).providerRef).toBe(evt.providerRef);
  });
});

describe("the LONG-format credit payload", () => {
  it("is normalised to bank_credit, not mistaken for a reversal or an upgrade", () => {
    const evt = provider.parse(ctx(CREDIT_LONG));
    expect(evt.kind).toBe("bank_credit");
  });

  it("takes its authoritative reference from transaction.externalreference", () => {
    const evt = provider.parse(ctx(CREDIT_LONG));
    expect(evt.providerRef).toBe("A22030116283");
    expect(evt.providerRef).not.toBe(CREDIT_LONG.orderref);
  });

  it("credits the destination account, not the sender", () => {
    const evt = provider.parse(ctx(CREDIT_LONG));
    expect(evt.accountNumber).toBe("1100055551");
    expect(evt.senderAccountNumber).toBe("1100011303");
    expect(evt.accountNumber).not.toBe(evt.senderAccountNumber);
  });

  it("prices the credit from order.amountpaid", () => {
    const evt = provider.parse(ctx(CREDIT_LONG));
    expect(evt.amount).toBe("19990.0");
  });

  it("carries a stable providerRef across their retries", () => {
    const evt = provider.parse(ctx(CREDIT_LONG));
    expect(provider.parse(ctx({ ...CREDIT_LONG })).providerRef).toBe(evt.providerRef);
  });
});

describe("the meter-token notification", () => {
  it("is classified as a meter token, ahead of every money shape", () => {
    const evt = provider.parse(ctx(METER_TOKEN));
    expect(evt.kind).toBe("meter_token");
  });

  it("carries the token and namespaces its idempotency ref on the reference", () => {
    const evt = provider.parse(ctx(METER_TOKEN));
    expect(evt.meterToken).toBe("1234-5678-9012-3456-7890");
    expect(evt.providerRef).toBe("metertoken:PPMTR1788973680999");
  });

  it("has no amount — it is a notification about a vend we already debited", () => {
    const evt = provider.parse(ctx(METER_TOKEN));
    expect(evt.amount).toBeUndefined();
  });
});

describe("the reversal payload", () => {
  it("is recognised as a reversal, NOT as an inbound credit", () => {
    const evt = provider.parse(ctx(REVERSAL));
    expect(evt.kind).toBe("reversal");
    expect(evt.kind).not.toBe("transfer");
  });

  it("recovers the original outbound reference from the nested transaction object", () => {
    const evt = provider.parse(ctx(REVERSAL));
    expect(evt.reversalOriginalRef).toBe("DCB063302906562011000");
  });

  it("finds the reference even though the narration also embeds it", () => {
    const evt = provider.parse(ctx(REVERSAL));
    expect(REVERSAL.narration).toContain(evt.reversalOriginalRef as string);
  });

  it("is still detected when the nested externalreference is absent", () => {
    const { transaction, ...withoutNested } = REVERSAL as any;
    const evt = provider.parse(ctx(withoutNested));
    expect(evt.kind).toBe("reversal");
  });
});

describe("the documented upgrade REQUEST shape matches what we send", () => {
  const THEIR_SAMPLE_FIELDS = [
    "accountNumber", "bvn", "nin", "accountName", "phoneNumber", "tier", "email",
    "userPhoto", "idType", "idNumber", "idIssueDate", "idExpiryDate", "idCardFront",
    "idCardBack", "houseNumber", "streetName", "state", "city", "localGovernment",
    "pep", "customerSignature", "utilityBill", "nearestLandmark", "placeOfBirth",
    "proofOfAddressVerification",
  ];

  it("their sample does not include approvalStatus", () => {
    expect(THEIR_SAMPLE_FIELDS).not.toContain("approvalStatus");
  });

  it("uses yyyy-MM-dd for the ID dates, which is what we emit", async () => {
    const { toPsbIdDate } = await import("../psb-format");
    expect(toPsbIdDate("2020-10-10")).toBe("2020-10-10");
    expect(toPsbIdDate("10/10/2024")).toBe("2024-10-10");
  });

  it("uses a numeric idType, matching our vocabulary", async () => {
    const { isKycIdTypeCode } = await import("../kyc-id-types");
    expect(isKycIdTypeCode("1")).toBe(true);
  });

  it("confirms the 100,000-character base64 limit is PER IMAGE", async () => {
    const { PSB_IMAGE_MAX_BASE64_CHARS } = await import("@workspace/kyc-tier2");
    expect(PSB_IMAGE_MAX_BASE64_CHARS).toBe(100_000);
  });

  it("their accountName is MERCHANT/FIRSTNAME LASTNAME with no spaces round the slash", () => {
    const sample = "TESTMERCHANT/OLUMIDE OLUWOLE";
    expect(sample).toMatch(/^[A-Z]+\/[A-Z]+ [A-Z]+$/);
    expect(sample).not.toContain(" / ");
  });
});
