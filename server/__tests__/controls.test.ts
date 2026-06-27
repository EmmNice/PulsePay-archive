import { describe, it, expect, vi, beforeEach } from "vitest";

// Mock DB
const mockWhere = vi.fn();
const mockFrom = vi.fn(() => ({ where: mockWhere }));
const mockSelectFields = vi.fn(() => ({ from: mockFrom }));
const mockInsertValues = vi.fn();
const mockInsert = vi.fn(() => ({ values: mockInsertValues }));

vi.mock("../db", () => ({
  db: {
    select: (fields: any) => mockSelectFields(fields),
    insert: (table: any) => mockInsert(table),
  },
}));

vi.mock("@shared/schema", () => ({
  bankControls: { id: "id", key: "key", value: "value", description: "description" },
}));

vi.mock("drizzle-orm", () => ({
  eq: vi.fn((a, b) => ({ field: a, value: b })),
}));

import { getControl, getControlBool, getControlNumber } from "../controls";
import type { BankControlDefaults } from "../controls";

describe("Controls Module", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("getControl", () => {
    it("should return value from DB when it exists", async () => {
      mockWhere.mockResolvedValue([{ value: "false" }]);
      const result = await getControl("transfers_enabled");
      expect(result).toBe("false");
    });

    it("should return default value when DB row is missing", async () => {
      mockWhere.mockResolvedValue([]);
      const result = await getControl("transfers_enabled");
      expect(result).toBe("true");
    });

    it("should return default for transfer_fee_percent", async () => {
      mockWhere.mockResolvedValue([]);
      const result = await getControl("transfer_fee_percent");
      expect(result).toBe("0.5");
    });

    it("should return default maintenance_message when not set", async () => {
      mockWhere.mockResolvedValue([]);
      const result = await getControl("maintenance_message");
      expect(result).toContain("PulsePay is under maintenance");
    });
  });

  describe("getControlBool", () => {
    it("should return true for 'true' value", async () => {
      mockWhere.mockResolvedValue([{ value: "true" }]);
      const result = await getControlBool("transfers_enabled");
      expect(result).toBe(true);
    });

    it("should return true for '1' value", async () => {
      mockWhere.mockResolvedValue([{ value: "1" }]);
      const result = await getControlBool("transfers_enabled");
      expect(result).toBe(true);
    });

    it("should return false for 'false' value", async () => {
      mockWhere.mockResolvedValue([{ value: "false" }]);
      const result = await getControlBool("transfers_enabled");
      expect(result).toBe(false);
    });

    it("should return false for '0' value", async () => {
      mockWhere.mockResolvedValue([{ value: "0" }]);
      const result = await getControlBool("transfers_enabled");
      expect(result).toBe(false);
    });

    it("should return false for any other string", async () => {
      mockWhere.mockResolvedValue([{ value: "maybe" }]);
      const result = await getControlBool("transfers_enabled");
      expect(result).toBe(false);
    });
  });

  describe("getControlNumber", () => {
    it("should return parsed number from DB value", async () => {
      mockWhere.mockResolvedValue([{ value: "250000" }]);
      const result = await getControlNumber("max_daily_transfer_ngn");
      expect(result).toBe(250000);
    });

    it("should return default when DB value is NaN", async () => {
      mockWhere.mockResolvedValue([{ value: "not_a_number" }]);
      const result = await getControlNumber("max_daily_transfer_ngn");
      expect(result).toBe(1000000); // default for max_daily_transfer_ngn
    });

    it("should return default when no DB row exists", async () => {
      mockWhere.mockResolvedValue([]);
      const result = await getControlNumber("min_transfer_ngn");
      expect(result).toBe(100);
    });

    it("should handle decimal values", async () => {
      mockWhere.mockResolvedValue([{ value: "1.5" }]);
      const result = await getControlNumber("transfer_fee_percent");
      expect(result).toBe(1.5);
    });

    it("should return float_alert_threshold_usd default of 1000", async () => {
      mockWhere.mockResolvedValue([]);
      const result = await getControlNumber("float_alert_threshold_usd");
      expect(result).toBe(1000);
    });
  });

  describe("BankControlDefaults", () => {
    it("should have expected velocity limits", async () => {
      mockWhere.mockResolvedValue([]);
      // Test each limit returns expected default
      expect(await getControlNumber("max_daily_transfer_ngn")).toBe(1000000);
      expect(await getControlNumber("max_single_transfer_ngn")).toBe(500000);
      expect(await getControlNumber("min_transfer_ngn")).toBe(100);
      expect(await getControlNumber("max_add_funds_daily_ngn")).toBe(5000000);
    });
  });
});
