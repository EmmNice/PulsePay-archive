import { describe, it, expect } from "vitest";
import {
  intendedStatusAfter,
  isSwervInProgressStatus,
  mapSwervCardStatus,
  mapSwervFundingStatus,
  mapSwervTransactionStatus,
  mapSwervTransactionType,
} from "../status.js";
import type { SwervVirtualCard } from "../types.js";

const card = (over: Partial<SwervVirtualCard> = {}): SwervVirtualCard => ({
  id: "card_123456789",
  currency: "USD",
  issuer: "VISA",
  status: "ACTIVE",
  freeze: false,
  ...over,
});

describe("the freeze boolean is authoritative for frozen-ness", () => {
  it("maps ACTIVE + freeze:true to frozen, not active", () => {
    expect(mapSwervCardStatus(card({ status: "ACTIVE", freeze: true }))).toBe("frozen");
  });

  it("maps ACTIVE + freeze:false to active", () => {
    expect(mapSwervCardStatus(card({ status: "ACTIVE", freeze: false }))).toBe("active");
  });

  it("treats an absent freeze flag as not frozen", () => {
    expect(mapSwervCardStatus(card({ status: "ACTIVE", freeze: undefined }))).toBe("active");
  });

  it("honours an issuer-reported frozen status even when freeze is false", () => {
    expect(mapSwervCardStatus(card({ status: "BLOCKED", freeze: false }))).toBe("frozen");
    expect(mapSwervCardStatus(card({ status: "SUSPENDED", freeze: false }))).toBe("frozen");
  });
});

describe("termination outranks everything", () => {
  it("maps a terminated card to terminated even when freeze is true", () => {
    expect(mapSwervCardStatus(card({ status: "TERMINATED", freeze: true }))).toBe("terminated");
  });

  it.each(["TERMINATED", "CLOSED", "CANCELLED", "canceled", "REVOKED", "EXPIRED", "DELETED"])(
    "recognises %o as terminated",
    (status) => {
      expect(mapSwervCardStatus(card({ status }))).toBe("terminated");
    },
  );
});

describe("cards still being issued", () => {
  it.each(["PENDING", "PROCESSING", "IN_PROGRESS", "in-progress", "CREATING", "QUEUED", "PROVISIONING"])(
    "maps %o to pending, because Swerv issuance is asynchronous",
    (status) => {
      expect(mapSwervCardStatus(card({ status }))).toBe("pending");
    },
  );

  it("exposes the same vocabulary check for the webhook handler", () => {
    expect(isSwervInProgressStatus("PENDING")).toBe(true);
    expect(isSwervInProgressStatus("in progress")).toBe(true);
    expect(isSwervInProgressStatus("ACTIVE")).toBe(false);
    expect(isSwervInProgressStatus(undefined)).toBe(false);
    expect(isSwervInProgressStatus(42)).toBe(false);
  });
});

describe("unknown vocabulary is never guessed", () => {
  it.each(["WOBBLE", "", "   ", "STATUS", undefined, null, 7, {}])(
    "returns null for %o so the caller logs and changes nothing",
    (status) => {
      expect(mapSwervCardStatus(card({ status: status as string }))).toBeNull();
    },
  );

  it("still reports frozen for an unknown status when freeze is true", () => {
    expect(mapSwervCardStatus(card({ status: "WOBBLE", freeze: true }))).toBe("frozen");
  });

  it("never maps an unknown status to active", () => {
    for (const status of ["WOBBLE", "STATUS", "???"]) {
      expect(mapSwervCardStatus(card({ status }))).not.toBe("active");
    }
  });
});

describe("intendedStatusAfter", () => {
  it("names the settled state each operation is trying to reach", () => {
    expect(intendedStatusAfter("freeze")).toBe("frozen");
    expect(intendedStatusAfter("unfreeze")).toBe("active");
    expect(intendedStatusAfter("terminate")).toBe("terminated");
  });
});

describe("transaction status mapping", () => {
  it("maps Swerv's REVERSE spelling to REVERSED", () => {
    expect(mapSwervTransactionStatus("REVERSE")).toBe("REVERSED");
    expect(mapSwervTransactionStatus("REVERSED")).toBe("REVERSED");
    expect(mapSwervTransactionStatus("reversal")).toBe("REVERSED");
  });

  it.each([
    ["APPROVED", "SUCCESS"],
    ["COMPLETED", "SUCCESS"],
    ["DECLINED", "DECLINED"],
    ["FAILED", "FAILED"],
    ["PENDING", "PENDING"],
  ])("maps %o to %o", (raw, expected) => {
    expect(mapSwervTransactionStatus(raw)).toBe(expected);
  });

  it("distinguishes DECLINED from FAILED rather than collapsing them", () => {
    expect(mapSwervTransactionStatus("DECLINED")).not.toBe(
      mapSwervTransactionStatus("FAILED"),
    );
  });

  it("maps anything unrecognised to UNKNOWN, never to SUCCESS", () => {
    for (const raw of ["WOBBLE", "", undefined, null, 5]) {
      expect(mapSwervTransactionStatus(raw)).toBe("UNKNOWN");
    }
  });
});

describe("funding settlement status mapping", () => {
  it("keeps authorization and in-progress states pending", () => {
    for (const raw of ["APPROVED", "AUTHORIZED", "AUTHORISED", "PENDING", "PROCESSING"]) {
      expect(mapSwervFundingStatus(raw), raw).toBe("PENDING");
    }
  });

  it("settles only definitive completion wording", () => {
    for (const raw of ["COMPLETED", "SUCCESS", "SUCCESSFUL", "SETTLED"]) {
      expect(mapSwervFundingStatus(raw), raw).toBe("SUCCESS");
    }
  });
});

describe("transaction type mapping", () => {
  it("treats FUNDING as a credit to the card whatever the type says", () => {
    expect(mapSwervTransactionType("DEBIT", "FUNDING")).toBe("CREDIT");
    expect(mapSwervTransactionType("CREDIT", "FUNDING")).toBe("CREDIT");
  });

  it("treats WITHDRAW as a debit from the card", () => {
    expect(mapSwervTransactionType("CREDIT", "WITHDRAW")).toBe("DEBIT");
  });

  it("maps ordinary card spend to DEBIT", () => {
    expect(mapSwervTransactionType("DEBIT", "Transaction")).toBe("DEBIT");
  });

  it("falls back to the type when the category is unhelpful", () => {
    expect(mapSwervTransactionType("CREDIT", undefined)).toBe("CREDIT");
    expect(mapSwervTransactionType("DEBIT", "")).toBe("DEBIT");
  });

  it("defaults an entirely unknown pairing to DEBIT", () => {
    expect(mapSwervTransactionType(undefined, undefined)).toBe("DEBIT");
    expect(mapSwervTransactionType("WOBBLE", "WOBBLE")).toBe("DEBIT");
  });
});

describe("the provisioning status is modelled locally", () => {
  it("names 'pending' as a first-class local status", async () => {
    const {
      PROVISIONING_STATUS,
      isProvisioningStatus,
      isPendingStatus,
      isUsable,
      customerLabel,
      customerStatusMessage,
    } = await import("../../../../cards/status.js");

    expect(PROVISIONING_STATUS).toBe("pending");
    expect(isProvisioningStatus("pending")).toBe(true);
    expect(isProvisioningStatus("active")).toBe(false);

    expect(isPendingStatus("pending")).toBe(false);

    expect(isUsable("pending")).toBe(false);

    expect(customerLabel("pending")).toBe("Activating…");
    expect(customerStatusMessage("pending")).toMatch(/activat/i);
  });
});
