import { describe, it, expect } from "vitest";
import {
  BILL_REFUND_CONSTRAINT,
  TRANSFER_REFUND_CONSTRAINT,
  isDuplicateRefund,
} from "../refundGuard";

const drizzleWrapped = (inner: Record<string, unknown>) =>
  Object.assign(new Error('Failed query: insert into "transactions" ... params: REFUND-1,...'), {
    cause: Object.assign(new Error("duplicate key value violates unique constraint"), inner),
  });

describe("a prevented double refund is recognised, not thrown", () => {
  it("finds the unique violation on the cause, where Drizzle puts it", () => {
    expect(isDuplicateRefund(drizzleWrapped({ code: "23505" }))).toBe(true);
  });

  it("finds it by constraint name too", () => {
    expect(isDuplicateRefund(drizzleWrapped({ constraint: BILL_REFUND_CONSTRAINT }))).toBe(true);
  });

  it("recognises the transfer refund constraint by name, with no error code", () => {
    expect(
      isDuplicateRefund(
        Object.assign(new Error("could not create unique index"), {
          constraint: TRANSFER_REFUND_CONSTRAINT,
        }),
      ),
    ).toBe(true);
  });

  it("recognises it wrapped, by name alone", () => {
    const wrapped = Object.assign(new Error("Failed query: insert into transactions ..."), {
      cause: Object.assign(new Error("insert failed"), { constraint: TRANSFER_REFUND_CONSTRAINT }),
    });
    expect((wrapped as any).code, "no code anywhere — name is the only signal").toBeUndefined();
    expect(isDuplicateRefund(wrapped)).toBe(true);
  });

  it("recognises it from the message when that is all there is", () => {
    expect(isDuplicateRefund(new Error(`index ${TRANSFER_REFUND_CONSTRAINT} violated`))).toBe(true);
  });

  it("names both refund constraints, so neither family is left out", () => {
    expect(BILL_REFUND_CONSTRAINT).toBe("uniq_bill_refund_ref");
    expect(TRANSFER_REFUND_CONSTRAINT).toBe("uniq_transfer_refund_ref");
  });

  it("is NOT fooled by the old shallow check's assumptions", () => {
    const err = drizzleWrapped({ code: "23505" });
    expect((err as any).code, "the wrapper has no code — that was the bug").toBeUndefined();
    expect(/duplicate key|unique constraint/i.test(err.message), "nor does its message mention it").toBe(false);
    expect(isDuplicateRefund(err)).toBe(true);
  });

  it("still recognises a bare driver error, for callers that do not wrap", () => {
    expect(isDuplicateRefund(Object.assign(new Error("x"), { code: "23505" }))).toBe(true);
    expect(isDuplicateRefund(new Error("duplicate key value violates unique constraint"))).toBe(true);
  });

  it("walks more than one level of nesting", () => {
    const deep = new Error("outer");
    (deep as any).cause = drizzleWrapped({ code: "23505" });
    expect(isDuplicateRefund(deep)).toBe(true);
  });
});

describe("it does not swallow errors that need a human", () => {
  it("rejects an unrelated database failure", () => {
    expect(isDuplicateRefund(Object.assign(new Error("deadlock detected"), { code: "40P01" }))).toBe(false);
    expect(isDuplicateRefund(new Error("connection terminated unexpectedly"))).toBe(false);
  });

  it("rejects a different constraint's violation", () => {
    expect(isDuplicateRefund(Object.assign(new Error("nope"), { constraint: "wallets_user_id_key" }))).toBe(false);
  });

  it("handles nothing, null and a cycle without hanging", () => {
    expect(isDuplicateRefund(null)).toBe(false);
    expect(isDuplicateRefund(undefined)).toBe(false);
    expect(isDuplicateRefund("a string")).toBe(false);
    const cyclic: any = new Error("loop");
    cyclic.cause = cyclic;
    expect(isDuplicateRefund(cyclic)).toBe(false);
  });
});

const read = async (f: string) =>
  (await import("node:fs")).readFileSync(
    (await import("node:path")).join(import.meta.dirname, "..", f),
    "utf8",
  );

const code = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

describe("every bill provider uses the shared classifier", () => {
  it.each(["psb-bills.ts", "flutterwave-bills.ts", "vtpass-bills.ts", "bills.ts"])(
    "%s imports isDuplicateRefund rather than reimplementing it",
    async (file) => {
      const src = await read(file);
      expect(src).toMatch(/isDuplicateRefund/);
      expect(code(src), `${file} still has the shallow duplicate check`).not.toMatch(
        /err\?\.code === "23505" \|\| \/duplicate key/,
      );
    },
  );
});

describe("the self-heal pass is not gated on something else being broken", () => {
  it.each(["psb-bills.ts", "vtpass-bills.ts"])("%s reaches its self-heal on every pass", async (file) => {
    const src = code(await read(file));
    const selfHeal = src.indexOf("NOT EXISTS");
    expect(selfHeal, `${file} has no self-heal pass`).toBeGreaterThan(-1);

    const reconciler = src.indexOf("export async function reconcilePendingBills");
    const body = src.slice(reconciler, selfHeal);
    expect(body, `${file} still returns early before its self-heal`).not.toMatch(
      /if \(!stale\.length\) return;/,
    );
  });
});
