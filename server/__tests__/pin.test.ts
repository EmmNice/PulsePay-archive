import { describe, it, expect, vi, beforeEach } from "vitest";
import bcrypt from "bcryptjs";

// Mock DB
const mockWhere = vi.fn();
const mockSet = vi.fn(() => ({ where: mockWhere }));
const mockUpdate = vi.fn(() => ({ set: mockSet }));
const mockSelectFrom = vi.fn(() => ({ where: mockWhere }));
const mockSelectFields = vi.fn(() => ({ from: mockSelectFrom }));

vi.mock("../db", () => ({
  db: {
    select: (fields: any) => mockSelectFields(fields),
    update: (table: any) => mockUpdate(table),
  },
}));

vi.mock("@shared/models/auth", () => ({
  users: { id: "id", transferPinHash: "transfer_pin_hash", pinAttempts: "pin_attempts", accountLockedUntil: "account_locked_until", isManuallyLocked: "is_manually_locked", forcesPinReset: "forces_pin_reset" },
}));

vi.mock("drizzle-orm", () => ({
  eq: vi.fn((a, b) => ({ field: a, value: b })),
}));

import { verifyTransferPin, checkLockout } from "../pin";
import type { PinVerifyResult } from "../pin";

describe("PIN Module", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("verifyTransferPin", () => {
    it("should return { valid: false, locked: false } for non-existent user", async () => {
      mockWhere.mockResolvedValue([]);
      const result = await verifyTransferPin("nonexistent", "1234");
      expect(result.valid).toBe(false);
      expect(result.locked).toBe(false);
    });

    it("should return locked=true when account is manually locked", async () => {
      mockWhere.mockResolvedValue([{
        transferPinHash: "some_hash",
        pinAttempts: 0,
        accountLockedUntil: null,
        isManuallyLocked: true,
      }]);
      const result = await verifyTransferPin("user1", "1234");
      expect(result.valid).toBe(false);
      expect(result.locked).toBe(true);
    });

    it("should return locked=true when account is time-locked", async () => {
      const futureDate = new Date(Date.now() + 60 * 60 * 1000); // 1 hour from now
      mockWhere.mockResolvedValue([{
        transferPinHash: "some_hash",
        pinAttempts: 0,
        accountLockedUntil: futureDate,
        isManuallyLocked: false,
      }]);
      const result = await verifyTransferPin("user1", "1234");
      expect(result.valid).toBe(false);
      expect(result.locked).toBe(true);
      expect(result.lockedUntil).toEqual(futureDate);
    });

    it("should return noPinSet=true when no PIN hash exists", async () => {
      mockWhere.mockResolvedValue([{
        transferPinHash: null,
        pinAttempts: 0,
        accountLockedUntil: null,
        isManuallyLocked: false,
      }]);
      const result = await verifyTransferPin("user1", "1234");
      expect(result.valid).toBe(false);
      expect(result.locked).toBe(false);
      expect(result.noPinSet).toBe(true);
    });

    it("should return valid=true for correct PIN", async () => {
      const pinHash = await bcrypt.hash("1234", 12);
      mockWhere.mockResolvedValue([{
        transferPinHash: pinHash,
        pinAttempts: 1,
        accountLockedUntil: null,
        isManuallyLocked: false,
      }]);
      // Mock the update after successful verify
      mockSet.mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) });

      const result = await verifyTransferPin("user1", "1234");
      expect(result.valid).toBe(true);
      expect(result.locked).toBe(false);
    });

    it("should return attemptsLeft for wrong PIN (not yet locked)", async () => {
      const pinHash = await bcrypt.hash("1234", 12);
      mockWhere.mockResolvedValue([{
        transferPinHash: pinHash,
        pinAttempts: 2,
        accountLockedUntil: null,
        isManuallyLocked: false,
      }]);
      mockSet.mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) });

      const result = await verifyTransferPin("user1", "9999"); // wrong PIN
      expect(result.valid).toBe(false);
      expect(result.locked).toBe(false);
      expect(result.attemptsLeft).toBe(1); // 4 - (2+1) = 1
    });

    it("should lock account after 4th failed attempt", async () => {
      const pinHash = await bcrypt.hash("1234", 12);
      mockWhere.mockResolvedValue([{
        transferPinHash: pinHash,
        pinAttempts: 3, // This will be the 4th attempt
        accountLockedUntil: null,
        isManuallyLocked: false,
      }]);
      mockSet.mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) });

      const result = await verifyTransferPin("user1", "9999"); // wrong PIN
      expect(result.valid).toBe(false);
      expect(result.locked).toBe(true);
      expect(result.lockedUntil).toBeDefined();
      // Lock should be ~24 hours from now
      const lockDuration = result.lockedUntil!.getTime() - Date.now();
      expect(lockDuration).toBeGreaterThan(23 * 60 * 60 * 1000);
      expect(lockDuration).toBeLessThanOrEqual(24 * 60 * 60 * 1000);
    });

    it("should not be locked when accountLockedUntil is in the past", async () => {
      const pastDate = new Date(Date.now() - 60 * 60 * 1000); // 1 hour ago
      const pinHash = await bcrypt.hash("5678", 12);
      mockWhere.mockResolvedValue([{
        transferPinHash: pinHash,
        pinAttempts: 0,
        accountLockedUntil: pastDate,
        isManuallyLocked: false,
      }]);
      mockSet.mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) });

      const result = await verifyTransferPin("user1", "5678");
      expect(result.valid).toBe(true);
      expect(result.locked).toBe(false);
    });
  });

  describe("checkLockout", () => {
    it("should return locked=false for non-existent user", async () => {
      mockWhere.mockResolvedValue([]);
      const result = await checkLockout("nonexistent");
      expect(result.locked).toBe(false);
    });

    it("should return locked=true when manually locked", async () => {
      mockWhere.mockResolvedValue([{
        accountLockedUntil: null,
        isManuallyLocked: true,
      }]);
      const result = await checkLockout("user1");
      expect(result.locked).toBe(true);
      expect(result.isManuallyLocked).toBe(true);
    });

    it("should return locked=true when time-locked (future)", async () => {
      const futureDate = new Date(Date.now() + 60 * 60 * 1000);
      mockWhere.mockResolvedValue([{
        accountLockedUntil: futureDate,
        isManuallyLocked: false,
      }]);
      const result = await checkLockout("user1");
      expect(result.locked).toBe(true);
      expect(result.lockedUntil).toEqual(futureDate);
    });

    it("should return locked=false when lock has expired", async () => {
      const pastDate = new Date(Date.now() - 60 * 60 * 1000);
      mockWhere.mockResolvedValue([{
        accountLockedUntil: pastDate,
        isManuallyLocked: false,
      }]);
      const result = await checkLockout("user1");
      expect(result.locked).toBe(false);
    });

    it("should return locked=false for normal unlocked user", async () => {
      mockWhere.mockResolvedValue([{
        accountLockedUntil: null,
        isManuallyLocked: false,
      }]);
      const result = await checkLockout("user1");
      expect(result.locked).toBe(false);
    });
  });
});
