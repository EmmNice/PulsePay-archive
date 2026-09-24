export interface CardBalanceSnapshot {
  providerBalance: number | null;
  storedBalance: number;
  ledgerBalance: number;
  pendingWithdrawalAmount: number;
  feeTotal: number;
  currency: string;
}

export type DriftKind =
  | "STORED_ABOVE_PROVIDER"
  | "STORED_BELOW_PROVIDER"
  | "LEDGER_DISAGREES_WITH_STORED";

export type DriftVerdict =
  | {
      drifted: false;
      reason: "AGREES" | "PROVIDER_UNREADABLE" | "IN_FLIGHT_EXPLAINS_IT";
    }
  | {
      drifted: true;
      kinds: DriftKind[];
      severity: "critical" | "high";
      storedMinusProvider: number;
      storedMinusLedger: number;
      ledgerMinusProvider: number;
      detail: string;
    };

function minor(amount: number): number {
  return Math.round(amount * 100);
}

function diff(aMinor: number, bMinor: number): number {
  return (aMinor - bMinor) / 100;
}

export function classifyCardBalanceDrift(snapshot: CardBalanceSnapshot): DriftVerdict {
  const stored = minor(snapshot.storedBalance);
  const ledger = minor(snapshot.ledgerBalance);
  const pending = minor(snapshot.pendingWithdrawalAmount);

  if (snapshot.providerBalance === null) {
    return { drifted: false, reason: "PROVIDER_UNREADABLE" };
  }
  const provider = minor(snapshot.providerBalance);

  const storedVsProvider = stored - provider;
  const storedVsLedger = stored - ledger;

  if (storedVsProvider === -pending && pending > 0 && storedVsLedger === 0) {
    return { drifted: false, reason: "IN_FLIGHT_EXPLAINS_IT" };
  }

  if (storedVsProvider === 0 && storedVsLedger === 0) {
    return { drifted: false, reason: "AGREES" };
  }

  const kinds: DriftKind[] = [];
  if (storedVsProvider > 0) kinds.push("STORED_ABOVE_PROVIDER");
  if (storedVsProvider < 0) kinds.push("STORED_BELOW_PROVIDER");
  if (storedVsLedger !== 0) kinds.push("LEDGER_DISAGREES_WITH_STORED");

  const parts: string[] = [];
  if (storedVsProvider !== 0) {
    parts.push(
      `PulsePay holds ${snapshot.storedBalance} ${snapshot.currency} against the issuer's ` +
        `${snapshot.providerBalance} — a difference of ${diff(stored, provider)}`,
    );
  }
  if (storedVsLedger !== 0) {
    parts.push(
      `the card's own ledger implies ${snapshot.ledgerBalance}, a difference of ` +
        `${diff(stored, ledger)} from the stored figure`,
    );
  }
  if (pending > 0) {
    parts.push(`${snapshot.pendingWithdrawalAmount} is in an authorised, unsettled withdrawal`);
  }
  if (minor(snapshot.feeTotal) !== 0) {
    parts.push(
      `fee rows total ${snapshot.feeTotal} and are excluded from the derived figure — ` +
        `this schema does not record which side funded each fee`,
    );
  }

  return {
    drifted: true,
    kinds,
    severity: kinds.includes("STORED_ABOVE_PROVIDER") ? "critical" : "high",
    storedMinusProvider: diff(stored, provider),
    storedMinusLedger: diff(stored, ledger),
    ledgerMinusProvider: diff(ledger, provider),
    detail: parts.join("; "),
  };
}
