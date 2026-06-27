import { describe, it, expect, vi, beforeEach } from "vitest";

// Mock DB
vi.mock("../db", () => ({
  db: {
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => []),
        leftJoin: vi.fn(() => ({
          where: vi.fn(() => []),
        })),
      })),
    })),
  },
}));

vi.mock("@shared/schema", () => ({
  transactions: { id: "id", fromWalletId: "from_wallet_id", status: "status" },
  wallets: { id: "id", userId: "user_id" },
}));

import {
  TERMINAL_TX_STATUSES,
  TerminalStateError,
  OwnershipError,
  requireMutableTx,
} from "../tx-guard";

describe("Transaction Guard Module", () => {
  describe("TERMINAL_TX_STATUSES", () => {
    it("should contain 'completed' and 'failed'", () => {
      expect(TERMINAL_TX_STATUSES.has("completed")).toBe(true);
      expect(TERMINAL_TX_STATUSES.has("failed")).toBe(true);
    });

    it("should not contain intermediate states", () => {
      expect(TERMINAL_TX_STATUSES.has("pending")).toBe(false);
      expect(TERMINAL_TX_STATUSES.has("processing")).toBe(false);
    });

    it("should have exactly 2 terminal states", () => {
      expect(TERMINAL_TX_STATUSES.size).toBe(2);
    });
  });

  describe("TerminalStateError", () => {
    it("should create error with correct message", () => {
      const err = new TerminalStateError(42, "completed");
      expect(err.message).toBe("Transaction 42 is in terminal state 'completed' and cannot be modified.");
      expect(err.name).toBe("TerminalStateError");
    });

    it("should store txId and currentStatus", () => {
      const err = new TerminalStateError(99, "failed");
      expect(err.txId).toBe(99);
      expect(err.currentStatus).toBe("failed");
    });

    it("should be instanceof Error", () => {
      const err = new TerminalStateError(1, "completed");
      expect(err).toBeInstanceOf(Error);
    });
  });

  describe("OwnershipError", () => {
    it("should create error with access denied message", () => {
      const err = new OwnershipError("wallet 123");
      expect(err.message).toBe("Access denied: you do not own wallet 123.");
      expect(err.name).toBe("OwnershipError");
    });

    it("should be instanceof Error", () => {
      const err = new OwnershipError("transaction 456");
      expect(err).toBeInstanceOf(Error);
    });
  });

  describe("requireMutableTx middleware", () => {
    it("should return a function (middleware factory)", () => {
      const middleware = requireMutableTx();
      expect(typeof middleware).toBe("function");
    });

    it("should return 404 when transaction is not found", async () => {
      const { db } = await import("../db");
      (db.select as any).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([]),
        }),
      });

      const middleware = requireMutableTx();
      const req = { params: { txId: "999" } } as any;
      const res = {
        status: vi.fn().mockReturnThis(),
        json: vi.fn(),
      } as any;
      const next = vi.fn();

      await middleware(req, res, next);
      expect(res.status).toHaveBeenCalledWith(404);
      expect(next).not.toHaveBeenCalledWith();
    });

    it("should return 409 when transaction is in terminal state", async () => {
      const { db } = await import("../db");
      (db.select as any).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([{ id: 1, status: "completed" }]),
        }),
      });

      const middleware = requireMutableTx();
      const req = { params: { txId: "1" } } as any;
      const res = {
        status: vi.fn().mockReturnThis(),
        json: vi.fn(),
      } as any;
      const next = vi.fn();

      await middleware(req, res, next);
      expect(res.status).toHaveBeenCalledWith(409);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          code: "TERMINAL_STATE",
          currentStatus: "completed",
        })
      );
    });

    it("should call next() when transaction is mutable", async () => {
      const { db } = await import("../db");
      (db.select as any).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([{ id: 1, status: "pending" }]),
        }),
      });

      const middleware = requireMutableTx();
      const req = { params: { txId: "1" } } as any;
      const res = {
        status: vi.fn().mockReturnThis(),
        json: vi.fn(),
      } as any;
      const next = vi.fn();

      await middleware(req, res, next);
      expect(next).toHaveBeenCalled();
    });
  });
});
