export const IDX_ACTIVE_ACCOUNT_NUMBER = "virtual_accounts_active_account_number_idx";
export const IDX_ACTIVE_USER = "virtual_accounts_active_user_idx";
export const IDX_ACCOUNT_REFERENCE_PREFIX = "virtual_accounts_account_reference";

export type VirtualAccountConflictKind =
  | "account_number_taken"
  | "user_already_has_account"
  | "reference_already_used"
  | "unknown_constraint";

export function classifyVirtualAccountConflict(err: unknown): VirtualAccountConflictKind | null {
  let e: any = err;
  for (let depth = 0; depth < 5 && e != null; depth++) {
    const isUniqueViolation = e.code === "23505";
    const haystack = [
      typeof e.constraint === "string" ? e.constraint : "",
      typeof e.detail === "string" ? e.detail : "",
      typeof e.message === "string" ? e.message : "",
    ].join(" ");

    if (isUniqueViolation || /duplicate key value/i.test(haystack)) {
      if (haystack.includes(IDX_ACTIVE_ACCOUNT_NUMBER)) return "account_number_taken";
      if (haystack.includes(IDX_ACTIVE_USER)) return "user_already_has_account";
      if (haystack.includes(IDX_ACCOUNT_REFERENCE_PREFIX)) return "reference_already_used";
      if (/\baccount_number\b/.test(haystack)) return "account_number_taken";
      if (/\buser_id\b/.test(haystack)) return "user_already_has_account";
      if (/\baccount_reference\b/.test(haystack)) return "reference_already_used";
      return "unknown_constraint";
    }
    e = e.cause;
  }
  return null;
}

export class VirtualAccountConflictError extends Error {
  readonly code: string;
  readonly kind: VirtualAccountConflictKind;
  readonly accountNumber: string;
  readonly userId: string;

  constructor(args: {
    kind: VirtualAccountConflictKind;
    accountNumber: string;
    userId: string;
    message?: string;
  }) {
    super(args.message ?? VIRTUAL_ACCOUNT_CONFLICT_MESSAGE[args.kind]);
    this.name = "VirtualAccountConflictError";
    this.kind = args.kind;
    this.accountNumber = args.accountNumber;
    this.userId = args.userId;
    this.code = CONFLICT_CODE[args.kind];
  }
}

const CONFLICT_CODE: Record<VirtualAccountConflictKind, string> = {
  account_number_taken: "ACCOUNT_NUMBER_COLLISION",
  user_already_has_account: "ACCOUNT_ALREADY_PROVISIONED",
  reference_already_used: "ACCOUNT_ALREADY_PROVISIONED",
  unknown_constraint: "ACCOUNT_PROVISIONING_CONFLICT",
};

const VIRTUAL_ACCOUNT_CONFLICT_MESSAGE: Record<VirtualAccountConflictKind, string> = {
  account_number_taken:
    "We could not finish opening your account because our banking partner returned " +
    "details that conflict with an existing account. Nothing has been charged and no " +
    "account was created. Our team has been alerted — please contact support.",
  user_already_has_account:
    "Your account has already been set up. Please refresh to see your account number.",
  reference_already_used:
    "Your account has already been set up. Please refresh to see your account number.",
  unknown_constraint:
    "We could not finish opening your account. Nothing has been charged and no account " +
    "was created. Our team has been alerted — please contact support.",
};
