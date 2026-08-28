/**
 * Turn the database's uniqueness refusals into decisions the provisioning code can act
 * on — and make sure the only possible action is "stop", never "reuse".
 *
 * WHY A DEDICATED MODULE
 * ─────────────────────────────────────────────────────────────────────────────
 * Provisioning inserts a row that three different unique constraints can refuse, and
 * the three mean completely different things:
 *
 *   • the NUBAN is already live on another account  → a SERIOUS provider fault. Refuse,
 *                                                     page a human, create nothing.
 *   • this customer already has an active account   → a benign race between two
 *                                                     concurrent provisioning attempts
 *                                                     for the same person. Return theirs.
 *   • the account reference is already used         → the same, seen from the other side:
 *                                                     our idempotency key is per-user and
 *                                                     stable across retries.
 *
 * Collapsing them into one `catch` would either page on a harmless double-click or,
 * far worse, treat a real cross-customer collision as "already provisioned" and hand
 * the customer an account number belonging to somebody else. That is the single outcome
 * this whole change exists to prevent, so the classification is written down once, here,
 * with the constraint names it keys on.
 *
 * WHY SQLSTATE AND NOT MESSAGE TEXT
 * ─────────────────────────────────────────────────────────────────────────────
 * Same reasoning as `isDuplicateCreditMarker` in idempotency.ts: driver message wording
 * is not a stable interface. `23505` is. The constraint name then says WHICH rule was
 * broken, and that name comes from the schema, so it cannot drift silently — if an index
 * is renamed, `UNKNOWN_CONSTRAINT` is returned and the caller fails closed.
 */

/** The unique indexes on `virtual_accounts`, as the database names them. */
export const IDX_ACTIVE_ACCOUNT_NUMBER = "virtual_accounts_active_account_number_idx";
export const IDX_ACTIVE_USER = "virtual_accounts_active_user_idx";
export const IDX_ACCOUNT_REFERENCE_PREFIX = "virtual_accounts_account_reference";

export type VirtualAccountConflictKind =
  /** Another ACTIVE account already holds this account number. Never recoverable here. */
  | "account_number_taken"
  /** This customer already has an active account. A concurrent attempt won the race. */
  | "user_already_has_account"
  /** The provisioning reference is already used — same race, different index. */
  | "reference_already_used"
  /**
   * A unique violation on a constraint this module does not recognise.
   *
   * Returned rather than guessed at. An unrecognised refusal must be treated as the
   * dangerous case, because the alternative is assuming it was benign and continuing.
   */
  | "unknown_constraint";

/**
 * Was this a unique-constraint violation, and if so which rule did it break?
 *
 * Returns null when the error is not a uniqueness failure at all — a connection drop,
 * a not-null violation, a bug — because those must propagate untouched. Swallowing them
 * as "conflict" would report a broken database as a customer-facing collision.
 *
 * Walks `cause` because Drizzle and node-postgres both wrap the driver error.
 */
export function classifyVirtualAccountConflict(err: unknown): VirtualAccountConflictKind | null {
  let e: any = err;
  for (let depth = 0; depth < 5 && e != null; depth++) {
    const isUniqueViolation = e.code === "23505";
    // The constraint/index name can arrive on `constraint`, or only inside the message
    // or `detail` depending on driver and whether the failure came from an index rather
    // than a named constraint.
    const haystack = [
      typeof e.constraint === "string" ? e.constraint : "",
      typeof e.detail === "string" ? e.detail : "",
      typeof e.message === "string" ? e.message : "",
    ].join(" ");

    if (isUniqueViolation || /duplicate key value/i.test(haystack)) {
      if (haystack.includes(IDX_ACTIVE_ACCOUNT_NUMBER)) return "account_number_taken";
      if (haystack.includes(IDX_ACTIVE_USER)) return "user_already_has_account";
      if (haystack.includes(IDX_ACCOUNT_REFERENCE_PREFIX)) return "reference_already_used";
      /*
       * A uniqueness failure we cannot attribute to a known index.
       *
       * `account_number` is deliberately checked before the others above, but if the
       * name is absent entirely we must not guess. Postgres also reports the *column*
       * in `detail` ("Key (account_number)=(…) already exists"), so try that as a
       * secondary signal before giving up.
       */
      if (/\baccount_number\b/.test(haystack)) return "account_number_taken";
      if (/\buser_id\b/.test(haystack)) return "user_already_has_account";
      if (/\baccount_reference\b/.test(haystack)) return "reference_already_used";
      return "unknown_constraint";
    }
    e = e.cause;
  }
  return null;
}

/**
 * A provisioning insert the database refused.
 *
 * Carries the classified `kind` so the caller branches on a value rather than on a
 * string match, and the account number so the alert can name it. Deliberately does NOT
 * carry the conflicting owner's identity: this error travels towards an HTTP response,
 * and telling one customer who holds "their" number would be a data leak. The owner is
 * looked up separately, for the security event only.
 */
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
    // `code` mirrors the convention used by the rest of the provisioning path
    // (GENDER_REQUIRED, DUPLICATE_TRANSACTION), which callers already switch on.
    this.code = CONFLICT_CODE[args.kind];
  }
}

const CONFLICT_CODE: Record<VirtualAccountConflictKind, string> = {
  account_number_taken: "ACCOUNT_NUMBER_COLLISION",
  user_already_has_account: "ACCOUNT_ALREADY_PROVISIONED",
  reference_already_used: "ACCOUNT_ALREADY_PROVISIONED",
  unknown_constraint: "ACCOUNT_PROVISIONING_CONFLICT",
};

/**
 * Customer-facing wording.
 *
 * The collision message says nothing about what went wrong, on purpose. "This account
 * number already belongs to someone else" would confirm to an attacker that a number
 * they supplied is live on the platform, and it would frighten a customer who has done
 * nothing wrong and can do nothing about it. It is a provider fault, so it reads as one
 * and routes them to support, where the security alert has already been raised.
 */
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
