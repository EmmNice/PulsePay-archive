import { isSwervWithdrawalCategory } from "../payment/adapters/swerv/status";

export function settlementAmountVerdict(args: {
  expected: number;
  reported: number;
  tolerance?: number;
}): { consistent: boolean; expected: number; reported: number; providerFee: number } {
  const tolerance = args.tolerance ?? 0.01;
  const expected = args.expected;
  const reported = Number.isFinite(args.reported) ? args.reported : expected;

  if (reported > expected + tolerance) {
    return { consistent: false, expected, reported, providerFee: 0 };
  }
  return {
    consistent: true,
    expected,
    reported,
    providerFee: parseFloat(Math.max(0, expected - reported).toFixed(4)),
  };
}
export type IssuerLedgerEntry = {
  id?: string;
  status?: string;
  amount?: number;
  category?: string | null;
  date?: string;
  reference?: string | null;
};

export type LedgerEntryVerdict = {
  id: string | null;
  category: string | null;
  status: string | null;
  amount: number | null;
  date: string | null;
  verdict: "match" | "candidate" | "rejected";
  reasons: string[];
};

export type LedgerAnalysis = {
  match: IssuerLedgerEntry | undefined;
  matchedBy: "id" | "category";
  ambiguous: boolean;
  candidates: IssuerLedgerEntry[];
  entries: LedgerEntryVerdict[];
};

export function analyseLedgerForWithdrawal(
  row: {
    amount: unknown;
    createdAt?: Date | string | null;
    providerTransactionId?: string | null;
    providerReference?: string | null;
  },
  ledger: IssuerLedgerEntry[],
): LedgerAnalysis {
  const expected = parseFloat(String(row.amount));
  const authorisedAt = row.createdAt ? new Date(row.createdAt).getTime() : 0;
  const recordedId = row.providerTransactionId ?? null;

  const describe = (t: IssuerLedgerEntry): Omit<LedgerEntryVerdict, "verdict" | "reasons"> => ({
    id: t?.id ?? null,
    category: t?.category ?? null,
    status: t?.status == null ? null : String(t.status).toUpperCase(),
    amount: Number.isFinite(Number(t?.amount)) ? Number(t.amount) : null,
    date: t?.date ?? null,
  });

  if (recordedId) {
    const hit = ledger.find((t) => (t?.id ?? "") === recordedId);
    return {
      match: hit,
      matchedBy: "id",
      ambiguous: false,
      candidates: hit ? [hit] : [],
      entries: ledger.map((t) => {
        const base = describe(t);
        return base.id === recordedId
          ? { ...base, verdict: "match" as const, reasons: [] }
          : {
              ...base,
              verdict: "rejected" as const,
              reasons: [
                `this withdrawal was authorised as issuer transaction ${recordedId}, and that is ` +
                  `what must settle it — an entry with a different id is a different movement`,
              ],
            };
      }),
    };
  }

  const recordedAuthRef = (row.providerReference ?? "").trim() || null;
  if (recordedAuthRef) {
    const matches = (t: IssuerLedgerEntry): boolean =>
      [t?.id, t?.reference]
        .filter((v): v is string => typeof v === "string" && v.trim() !== "")
        .some((v) => v.trim() === recordedAuthRef);
    const hit = ledger.find(matches);
    return {
      match: hit,
      matchedBy: "id",
      ambiguous: false,
      candidates: hit ? [hit] : [],
      entries: ledger.map((t) => {
        const base = describe(t);
        return matches(t)
          ? { ...base, verdict: "match" as const, reasons: [] }
          : {
              ...base,
              verdict: "rejected" as const,
              reasons: [
                `the issuer returned no transaction id for this withdrawal, only reference ` +
                  `${recordedAuthRef} — and that is what must settle it, so an entry carrying a ` +
                  `different reference is a different movement`,
              ],
            };
      }),
    };
  }

  const entries: LedgerEntryVerdict[] = ledger.map((t) => {
    const base = describe(t);
    const reasons: string[] = [];

    if (!isSwervWithdrawalCategory(t?.category)) {
      reasons.push(
        base.category
          ? `category is "${base.category}", not a withdrawal — crediting this would pay the ` +
            `customer for money they spent`
          : `the issuer did not say what kind of movement this is, and absent is "cannot tell"`,
      );
    }

    const amountVerdict = settlementAmountVerdict({ expected, reported: Number(t?.amount) });
    if (!amountVerdict.consistent) {
      reasons.push(
        `amount ${amountVerdict.reported} is not consistent with the ${amountVerdict.expected} ` +
          `that left the card`,
      );
    }

    const at = t?.date ? new Date(t.date).getTime() : NaN;
    if (Number.isFinite(at) && at < authorisedAt - 60_000) {
      reasons.push(`dated before this withdrawal was authorised, so it is an earlier movement`);
    }

    return { ...base, verdict: reasons.length ? ("rejected" as const) : ("candidate" as const), reasons };
  });

  const candidates = ledger.filter((_, i) => entries[i].verdict === "candidate");

  if (candidates.length === 1) {
    const idx = entries.findIndex((e) => e.verdict === "candidate");
    entries[idx] = { ...entries[idx], verdict: "match" };
    return { match: candidates[0], matchedBy: "category", ambiguous: false, candidates, entries };
  }

  return {
    match: undefined,
    matchedBy: "category",
    ambiguous: candidates.length > 1,
    candidates,
    entries,
  };
}
