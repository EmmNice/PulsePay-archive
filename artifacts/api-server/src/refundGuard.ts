const UNIQUE_VIOLATION = "23505";

const MAX_CAUSE_DEPTH = 5;

export const BILL_REFUND_CONSTRAINT = "uniq_bill_refund_ref";

export const TRANSFER_REFUND_CONSTRAINT = "uniq_transfer_refund_ref";

const REFUND_CONSTRAINTS = [BILL_REFUND_CONSTRAINT, TRANSFER_REFUND_CONSTRAINT];

export function isDuplicateRefund(err: unknown): boolean {
  let e: any = err;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && e != null; depth++) {
    if (e.code === UNIQUE_VIOLATION) return true;
    if (
      typeof e.constraint === "string" &&
      REFUND_CONSTRAINTS.some((name) => e.constraint.includes(name))
    ) {
      return true;
    }
    if (
      typeof e.message === "string" &&
      (/duplicate key|unique constraint/i.test(e.message) ||
        REFUND_CONSTRAINTS.some((name) => e.message.includes(name)))
    ) {
      return true;
    }
    e = e.cause;
  }
  return false;
}
