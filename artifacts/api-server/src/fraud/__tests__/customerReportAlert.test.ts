import { describe, expect, it } from "vitest";

import { REVIEW_THRESHOLD } from "../thresholds.js";
import {
  buildCustomerReportAlert,
  CUSTOMER_REPORT_RULE,
  isFraudReport,
} from "../customerReportAlert.js";

describe("isFraudReport", () => {
  it("is true only for a security fraud or unauthorised-transaction report", () => {
    expect(isFraudReport("security", "fraud")).toBe(true);
    expect(isFraudReport("security", "unauthorised_transaction")).toBe(true);
  });
  it("is false for other security issues and for non-security categories", () => {
    expect(isFraudReport("security", "pin_locked")).toBe(false);
    expect(isFraudReport("security", "password_reset")).toBe(false);
    expect(isFraudReport("transfer", "money_not_received")).toBe(false);
    expect(isFraudReport("card", "fraud")).toBe(false);
  });
});

describe("buildCustomerReportAlert", () => {
  const base = {
    userId: "user-1",
    ticketReference: "PP-123456",
    issueType: "unauthorised_transaction",
    description: "Someone used my card without permission",
    transactionReference: "3e55a061-e853-468b-aaa3-9681c952e7d8",
    amount: 25000,
  };

  it("records at REVIEW, never BLOCK — a report is a reason to look, not a confirmed outcome", () => {
    const a = buildCustomerReportAlert(base);
    expect(a.decision).toBe("REVIEW");
    expect(a.score).toBe(REVIEW_THRESHOLD);
    expect(a.score).toBeLessThan(70); // below the block threshold
  });

  it("tags the alert as a customer report and carries the case + transaction link", () => {
    const a = buildCustomerReportAlert(base);
    expect(a.action).toBe(CUSTOMER_REPORT_RULE);
    expect(JSON.parse(a.ruleCodes)).toEqual([CUSTOMER_REPORT_RULE]);
    const signals = JSON.parse(a.signals);
    expect(signals.source).toBe("support");
    expect(signals.ticketReference).toBe("PP-123456");
    expect(signals.transactionReference).toBe(base.transactionReference);
    expect(signals.issueType).toBe("unauthorised_transaction");
  });

  it("does not tie the alert to a wallet action and formats the amount", () => {
    const a = buildCustomerReportAlert(base);
    expect(a.walletId).toBeNull();
    expect(a.amount).toBe("25000.00");
    expect(a.ipAddress).toBeNull();
  });

  it("tolerates a report with no transaction and no amount", () => {
    const a = buildCustomerReportAlert({
      userId: "user-2",
      ticketReference: "PP-999999",
      issueType: "fraud",
    });
    expect(a.amount).toBe("0.00");
    expect(JSON.parse(a.signals).transactionReference).toBeNull();
  });

  it("truncates a very long description", () => {
    const a = buildCustomerReportAlert({ ...base, description: "x".repeat(2000) });
    expect(JSON.parse(a.signals).note.length).toBeLessThanOrEqual(500);
  });
});
