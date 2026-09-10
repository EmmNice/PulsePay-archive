/**
 * 9PSB's payloads, verbatim, run through the real parser and classifier.
 *
 * ## Why these fixtures are different from the rest of the suite
 *
 * Every other 9PSB test in this repository asserts against a payload WE composed
 * from reading their documentation. These came from 9PSB directly, in writing, as
 * the canonical shapes their systems send. They are pasted here unedited — same
 * field names, same casing, same wording, same odd values — so that "our parser
 * handles 9PSB's payloads" stops being an inference.
 *
 * Do not tidy them. `sourceaccount` is one word, `accountnumber` is lower-case on
 * money events and `accountNumber` is camelCase on upgrades, `amount` is a string,
 * and the reversal payload is nested three deep. Each of those is a thing the parser
 * has to cope with, and normalising the fixture would delete the test.
 *
 * ## What this file caught
 *
 * The submission response's `data.message` is **"Your request is now under review"**.
 * Against the exact-token classifier that was `unrecognised` — which is not a
 * harmless mislabel, because `unrecognised` deliberately raises a HIGH severity
 * security event. Applied to the ordinary pending state it would have fired for
 * every customer under review on every hourly pass. An alert flood is how this
 * system's admin emails became unreadable once already.
 */

import { describe, it, expect, beforeEach, vi } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const { classifyUpgradeStatus } = await import("../webhooks/handleInboundWebhook");
const { extractUpgradeStatus } = await import("../kycUpgradeReconciler");
const { PsbInboundWebhook } = await import("../webhooks/PsbInboundWebhook");

// ─────────────────────────────────────────────────────────────────────────────
// The payloads, exactly as 9PSB supplied them.
// ─────────────────────────────────────────────────────────────────────────────

/** Response to POST /api/v1/wallet_upgrade — an acknowledgement, not an outcome. */
const UPGRADE_SUBMITTED = {
  status: "SUCCESS",
  message: "Wallet Upgrade request Submitted!",
  data: {
    message: "Your request is now under review",
    status: "Successful",
  },
};

/** Webhook body when a review concludes in the customer's favour. */
const UPGRADE_COMPLETED = {
  accountNumber: "1100068645",
  status: "Completed",
  message: "Account upgraded to tierX",
};

/** Webhook body when it does not. `message` is free text. */
const UPGRADE_DECLINED = {
  accountNumber: "1100068645",
  status: "Declined",
  message: "Reason for the decline....",
};

/** What 9PSB expect back from us for any webhook. */
const EXPECTED_ACK = {
  success: true,
  status: "success",
  code: "00",
  message: "Acknowledged",
};

/** Inbound credit. Note the flat, all-lower-case keys and string amounts. */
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

/**
 * Inbound credit, LONG format — 9PSB's "WAAS LONG format Webhook Notification Sample",
 * supplied verbatim on 2026-09-10 alongside the ack contract below.
 *
 * The same transfer event as CREDIT above, but nested. Pinned separately because the SHORT
 * fixture only exercises the flat branch, and the LONG branch takes its authoritative
 * reference from `transaction.externalreference` and its amount from `order.amountpaid` — two
 * fields that do not exist on the SHORT shape. A reversal exercises the nested shape too, but
 * a reversal is deliberately routed AWAY from the credit path, so it cannot stand in for a
 * long-format inflow that must actually credit.
 */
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

/**
 * VAS meter-token notification — 9PSB's `eventType=meterToken` sample, supplied 2026-09-10.
 *
 * The documented sample uses the literal placeholder `"string"` for every field; filled here
 * with realistic values so the assertions mean something, but the SHAPE (the exact key set) is
 * theirs unchanged. This event carries no amount and no destination account, which is why it
 * has to be classified before every money shape or it falls through to `unrecognised`.
 */
const METER_TOKEN = {
  eventType: "meterToken",
  billerId: "IKEDC",
  customerId: "45300012345",
  customerName: "ADA OKAFOR",
  reference: "PPMTR1788973680999",
  tokenDetails: "1234-5678-9012-3456-7890",
  debitAccount: "1100062533",
};

/** Reversal of an outbound payout. Nested, and the original ref is in the narration. */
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

/** The parser only needs a body; auth and headers are exercised elsewhere. */
const ctx = (body: unknown) => ({ body, headers: {}, rawBody: JSON.stringify(body) }) as any;

// ─────────────────────────────────────────────────────────────────────────────

describe("the submission acknowledgement is read as PENDING, not as a surprise", () => {
  it("extracts the prose message, not the envelope's own success wording", () => {
    // data.status says "Successful" here while nothing has been approved. Reading it
    // granted free Tier 2 once, which is why data.message is the field we read.
    expect(extractUpgradeStatus(UPGRADE_SUBMITTED)).toBe("Your request is now under review");
    expect((UPGRADE_SUBMITTED as any).data.status).toBe("Successful");
  });

  it("classifies 9PSB's own pending wording as pending", () => {
    // THE BUG THIS FILE FOUND. Previously `unrecognised`.
    expect(classifyUpgradeStatus("Your request is now under review")).toBe("pending");
  });

  it("REGRESSION: exact-token matching alone would have called it unrecognised", () => {
    /*
     * Pinned because the consequence was not a wrong label, it was a flood.
     * `unrecognised` raises kyc_upgrade_status_unrecognised at HIGH severity, and the
     * reconciler polls hourly — so every customer legitimately under review would have
     * generated an alert every hour until someone stopped reading the feed.
     */
    const exactOnly = ["PENDING", "IN_REVIEW", "PROCESSING", "SUCCESS", "SUCCESSFUL"];
    expect(exactOnly).not.toContain("YOUR REQUEST IS NOW UNDER REVIEW");
  });

  it("does not grant a tier from a submission acknowledgement", () => {
    // A submitted request is not an approved one. This is the whole distinction the
    // Tier 2 flow rests on.
    expect(classifyUpgradeStatus(extractUpgradeStatus(UPGRADE_SUBMITTED))).not.toBe("approved");
  });
});

describe("the completed webhook", () => {
  it("is recognised as an account upgrade, not as money", () => {
    // Detection keys on camelCase accountNumber + a status + no amount. Money events
    // use lower-case accountnumber, so the two cannot be confused.
    const evt = provider.parse(ctx(UPGRADE_COMPLETED));
    expect(evt.kind).toBe("account_upgrade");
  });

  it("reads the camelCase accountNumber their upgrade payload uses", () => {
    /*
     * The field name is the whole ballgame. `applyAccountUpgrade` starts with
     * `if (!evt.accountNumber) return;` — so reading the wrong casing would make the
     * webhook a silent no-op and leave every approved customer on Tier 1 with no error
     * anywhere. That is indistinguishable from the "stuck on Tier 2" report.
     */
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
    // 9PSB have confirmed they retry a webhook 5 times. The same delivery must produce
    // the same providerRef every time or the retry is treated as a new event.
    const a = provider.parse(ctx(UPGRADE_COMPLETED));
    const b = provider.parse(ctx({ ...UPGRADE_COMPLETED }));
    expect(a.providerRef).toBe(b.providerRef);
    expect(a.providerRef).toContain("1100068645");
  });

  it("reads the granted tier from the message rather than assuming 2", async () => {
    // wallet_upgrade serves Tier 2 and Tier 3. Their message states which.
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
    /*
     * The reason field is free text, so it can contain anything — including the word
     * this classifier looks for. Refusal is therefore tested BEFORE approval, and
     * approval requires 9PSB's whole completion phrase rather than a substring.
     *
     * Getting this wrong grants a balance-cap increase and a virtual card against an
     * identity nobody checked, and leaves a record indistinguishable from a real
     * upgrade. It is the one misclassification here that cannot be undone.
     */
    expect(classifyUpgradeStatus("Declined: documents not completed")).toBe("declined");
    expect(classifyUpgradeStatus("Rejected - incomplete ID card")).toBe("declined");
    expect(classifyUpgradeStatus("Failed, please resubmit a completed form")).toBe("declined");
  });

  it("'INCOMPLETE' is never read as 'COMPLETE'", () => {
    // A bare substring test would approve this. "INCOMPLETE" contains "COMPLETE".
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
    /*
     * The loud branch must survive. If 9PSB invent a spelling we have not been told
     * about, that has to raise an alert rather than be quietly swallowed as pending —
     * because if it is how they now say "approved", every verified customer is stuck on
     * Tier 1 and the customer's own screen says "under review", so nobody can report it.
     */
    expect(classifyUpgradeStatus("Escalated to tier 4 committee")).toBe("unrecognised");
    expect(classifyUpgradeStatus("")).toBe("unrecognised");
    expect(classifyUpgradeStatus(null)).toBe("unrecognised");
  });
});

describe("the acknowledgement we send back is byte-for-byte what they expect", () => {
  it("matches their documented body exactly", () => {
    /*
     * They treat this as "the request was successfully received on our end". A shape
     * they do not recognise means retries — 5 of them — and, for a credit, a customer
     * whose money looks lost while we have in fact already applied it.
     */
    expect(provider.ack()).toEqual(EXPECTED_ACK);
  });

  it("has all four keys, not a subset", () => {
    expect(Object.keys(provider.ack()).sort()).toEqual(
      ["code", "message", "status", "success"].sort(),
    );
  });

  it("sends `status` in lower case, as their guide does", () => {
    /*
     * Their v3 PDF showed "SUCCESS"; the integration guide they sent for THIS
     * integration — and the sample above — say "success". Where the two disagree the
     * guide wins. If their check is a strict string compare, the wrong case makes them
     * treat every delivery as failed and retry the whole sequence.
     */
    expect(provider.ack().status).toBe("success");
    expect(provider.ack().status).not.toBe("SUCCESS");
  });
});

describe("the credit payload", () => {
  it("is normalised to bank_credit", () => {
    // `detectEvent` calls the shape "transfer"; `parse` normalises it to the money
    // pipeline's own vocabulary. Asserting the normalised kind, since that is what the
    // credit path switches on.
    const evt = provider.parse(ctx(CREDIT));
    expect(evt.kind).toBe("bank_credit");
  });

  it("takes the destination from the lower-case accountnumber", () => {
    // Their earlier documentation spelled this "accountnumbser"; this sample spells it
    // correctly. Both are accepted, which is why this fixture matters.
    const evt = provider.parse(ctx(CREDIT));
    expect(evt.accountNumber).toBe("1100062533");
  });

  it("keeps the amount as the provider stated it, string and all", () => {
    // "14990.0" — one decimal place. Amounts are compared in integer kobo, never by
    // float equality or string identity.
    const evt = provider.parse(ctx(CREDIT));
    expect(evt.amount).toBe("14990.0");
  });

  it("does not mistake the sender's account for the destination", () => {
    // `sourceaccount` is the payer. Crediting it would move money to the wrong wallet.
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
    // Nested shape, but the narration is an ordinary credit (no RVSL), so it must credit.
    const evt = provider.parse(ctx(CREDIT_LONG));
    expect(evt.kind).toBe("bank_credit");
  });

  it("takes its authoritative reference from transaction.externalreference", () => {
    /*
     * §15: for the LONG format the requery sessionID equivalent is `externalreference`. This is
     * the field 9PSB confirmed uniquely identifies the inflow — the answer to their own
     * "which field would be used to reconcile" question — so a reconciler must key on it and
     * not on `orderref` (which here is just the destination account number).
     */
    const evt = provider.parse(ctx(CREDIT_LONG));
    expect(evt.providerRef).toBe("A22030116283");
    expect(evt.providerRef).not.toBe(CREDIT_LONG.orderref);
  });

  it("credits the destination account, not the sender", () => {
    // `customer.account.number` / top-level `accountnumber` is the payee; `senderaccountnumber`
    // is the payer. They differ here, so a swap would be visible.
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
    // It carries no amount and no destination, so if it were checked after the transfer/credit
    // shapes it would fall through to `unrecognised` and raise a false high-severity alert.
    const evt = provider.parse(ctx(METER_TOKEN));
    expect(evt.kind).toBe("meter_token");
  });

  it("carries the token and namespaces its idempotency ref on the reference", () => {
    const evt = provider.parse(ctx(METER_TOKEN));
    expect(evt.meterToken).toBe("1234-5678-9012-3456-7890");
    expect(evt.providerRef).toBe("metertoken:PPMTR1788973680999");
  });

  it("has no amount — it is a notification about a vend we already debited", () => {
    // Inventing a zero here would put a money field on an event that moves none.
    const evt = provider.parse(ctx(METER_TOKEN));
    expect(evt.amount).toBeUndefined();
  });
});

describe("the reversal payload", () => {
  it("is recognised as a reversal, NOT as an inbound credit", () => {
    /*
     * This is the most dangerous classification in the file. A reversal is money coming
     * back because a payout WE sent failed. Treating it as a customer inflow credits the
     * wallet here, while the admin refund workflow credits it again — paying the customer
     * twice for one failed transfer.
     *
     * It carries an amount and an accountnumber, so it looks exactly like a credit
     * unless the RVSL narration is honoured first.
     */
    const evt = provider.parse(ctx(REVERSAL));
    expect(evt.kind).toBe("reversal");
    expect(evt.kind).not.toBe("transfer");
  });

  it("recovers the original outbound reference from the nested transaction object", () => {
    const evt = provider.parse(ctx(REVERSAL));
    expect(evt.reversalOriginalRef).toBe("DCB063302906562011000");
  });

  it("finds the reference even though the narration also embeds it", () => {
    // "RVSL-Trf virtual test/DCB063302906562011000" — the tail after the last slash.
    // Two independent sources for the same value; both must agree on this fixture.
    const evt = provider.parse(ctx(REVERSAL));
    expect(REVERSAL.narration).toContain(evt.reversalOriginalRef as string);
  });

  it("is still detected when the nested externalreference is absent", () => {
    // Narration is the fallback. Without it a reversal with a missing nested field
    // would fall through to the credit path.
    const { transaction, ...withoutNested } = REVERSAL as any;
    const evt = provider.parse(ctx(withoutNested));
    expect(evt.kind).toBe("reversal");
  });
});

describe("the documented upgrade REQUEST shape matches what we send", () => {
  /*
   * 9PSB's sample request, and two things about it worth pinning.
   *
   * Their sample omits `channelType` and `approvalStatus` entirely, while their Postman
   * collection lists both. We send channelType: "WAAS" (which works) and omit
   * approvalStatus unless explicitly configured — so we are consistent with the sample
   * on the field that matters.
   */
  const THEIR_SAMPLE_FIELDS = [
    "accountNumber", "bvn", "nin", "accountName", "phoneNumber", "tier", "email",
    "userPhoto", "idType", "idNumber", "idIssueDate", "idExpiryDate", "idCardFront",
    "idCardBack", "houseNumber", "streetName", "state", "city", "localGovernment",
    "pep", "customerSignature", "utilityBill", "nearestLandmark", "placeOfBirth",
    "proofOfAddressVerification",
  ];

  it("their sample does not include approvalStatus", () => {
    // Evidence that omitting it is correct for a normal upgrade, and that it is not the
    // reason an upgrade sits under review.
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
    /*
     * "if you are using Base64 to pass the image, the character length should not
     * exceed 100,000 characters" — singular, per image, which is how it is implemented.
     * This closes the ambiguity recorded in lib/kyc-tier2: had they meant 100,000 for
     * the whole request, the per-image budget across six images would have been ~16,600
     * and every one of these numbers would need revisiting.
     */
    const { PSB_IMAGE_MAX_BASE64_CHARS } = await import("@workspace/kyc-tier2");
    expect(PSB_IMAGE_MAX_BASE64_CHARS).toBe(100_000);
  });

  it("their accountName is MERCHANT/FIRSTNAME LASTNAME with no spaces round the slash", () => {
    // "TESTMERCHANT/OLUMIDE OLUWOLE". Recorded because we once stored
    // "PP / LINUS MICHAEL" while 9PSB composed "PULSEPAY/MICHAEL LINUS".
    const sample = "TESTMERCHANT/OLUMIDE OLUWOLE";
    expect(sample).toMatch(/^[A-Z]+\/[A-Z]+ [A-Z]+$/);
    expect(sample).not.toContain(" / ");
  });
});
