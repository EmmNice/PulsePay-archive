/**
 * The duplicate-refund classifier, and the bug that made it necessary.
 * ─────────────────────────────────────────────────────────────────────────────
 * `bills.ts` worked out years ago that Drizzle wraps driver errors, so a unique violation cannot be
 * recognised from `err.code` or `err.message` — it has to be found on `err.cause`. It wrote that
 * down and fixed `refundUnvended`.
 *
 * The three provider modules never got the fix. Each carried:
 *
 *   if (err?.code === "23505" || /duplicate key|unique constraint/i.test(msg)) return false;
 *
 * against an error whose `code` is undefined and whose message is only "Failed query: insert into
 * …". So a correctly prevented double refund threw, and the damage depended on the caller: a
 * reconciler logged the safety net working as "Error reconciling bill tx N", while `deliverBill`
 * let it propagate — `runProviderChain` does not catch — giving the customer a 500 for a top-up
 * whose money had already been returned to them.
 *
 * These tests use the error SHAPE Drizzle actually produces, which is the part the old code got
 * wrong.
 */
import { describe, it, expect } from "vitest";
import {
  BILL_REFUND_CONSTRAINT,
  TRANSFER_REFUND_CONSTRAINT,
  isDuplicateRefund,
} from "../refundGuard";

/** What Drizzle hands up: a generic message, with the real error nested on `cause`. */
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

  /*
   * ── The transfer refund constraint ─────────────────────────────────────────
   *
   * `uniq_transfer_refund_ref` is the bank-transfer equivalent of the bill index. These cases carry
   * the constraint name and NO `code`, which is the only shape that actually exercises the
   * constraint-name branch — a driver error carrying `code: 23505` is recognised before the name is
   * ever consulted, so a test that supplies both proves nothing about the name list.
   *
   * That distinction matters: dropping the transfer constraint from the list is invisible to every
   * test that goes through Postgres, because Postgres always supplies the code.
   */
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
    // A guard that knows only one index silently rethrows the other's correct refusal as a 500.
    expect(BILL_REFUND_CONSTRAINT).toBe("uniq_bill_refund_ref");
    expect(TRANSFER_REFUND_CONSTRAINT).toBe("uniq_transfer_refund_ref");
  });

  it("is NOT fooled by the old shallow check's assumptions", () => {
    /*
     * The regression this file exists for. The wrapper has no `code` and its message says only
     * "Failed query: insert into …" — so the previous `err?.code === "23505" || /duplicate key/`
     * test returned false and the error was rethrown.
     */
    const err = drizzleWrapped({ code: "23505" });
    expect((err as any).code, "the wrapper has no code — that was the bug").toBeUndefined();
    expect(/duplicate key|unique constraint/i.test(err.message), "nor does its message mention it").toBe(false);
    // And yet:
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
    /*
     * A false positive is worse than a false negative here: it would report a refund as already
     * done when no credit exists, and the customer's money would stay with us silently.
     */
    expect(isDuplicateRefund(Object.assign(new Error("deadlock detected"), { code: "40P01" }))).toBe(false);
    expect(isDuplicateRefund(new Error("connection terminated unexpectedly"))).toBe(false);
  });

  it("rejects a different constraint's violation", () => {
    // A unique violation elsewhere is not evidence this refund already happened... except that a
    // bare 23505 on the refund insert can only come from this index, which is why the code check
    // stays. What must not pass is a NON-unique error naming another constraint.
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

/** Source with comments removed, so prose describing a bug is not mistaken for the bug. */
const code = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

describe("every bill provider uses the shared classifier", () => {
  /*
   * Source-level, because the failure mode is "one module keeps its own copy" — which is exactly
   * what happened last time. `bills.ts` had the correct version for years while three provider
   * modules next to it did not.
   */
  it.each(["psb-bills.ts", "flutterwave-bills.ts", "vtpass-bills.ts", "bills.ts"])(
    "%s imports isDuplicateRefund rather than reimplementing it",
    async (file) => {
      const src = await read(file);
      expect(src).toMatch(/isDuplicateRefund/);
      /*
       * Comments stripped first. The fixes deliberately QUOTE the broken predicate to explain what
       * went wrong, and matching prose about a bug as though it were the bug is how a source-level
       * test starts lying — this one caught its own author doing it.
       */
      expect(code(src), `${file} still has the shallow duplicate check`).not.toMatch(
        /err\?\.code === "23505" \|\| \/duplicate key/,
      );
    },
  );
});

describe("the self-heal pass is not gated on something else being broken", () => {
  /**
   * `if (!stale.length) return;` sat ABOVE the self-heal pass, so the pass that re-issues a missing
   * refund credit only ran when there also happened to be a stuck `processing` bill. In the steady
   * state it never ran — a safety net reachable only while something else was already wrong.
   */
  it.each(["psb-bills.ts", "vtpass-bills.ts"])("%s reaches its self-heal on every pass", async (file) => {
    const src = code(await read(file));
    const selfHeal = src.indexOf("NOT EXISTS");
    expect(selfHeal, `${file} has no self-heal pass`).toBeGreaterThan(-1);

    const reconciler = src.indexOf("export async function reconcilePendingBills");
    const body = src.slice(reconciler, selfHeal);
    /*
     * No unconditional `return` between entering the reconciler and reaching the self-heal. The
     * credential guard at the top is allowed — with no credentials there is nothing to heal
     * against — so only a bare `return;` on the stale-rows check is what this forbids.
     */
    expect(body, `${file} still returns early before its self-heal`).not.toMatch(
      /if \(!stale\.length\) return;/,
    );
  });
});
