import {
  normalizeProviderCardStatus,
  type SettledCardStatus,
} from "../../../cards/status.js";
import type { VirtualCardStatus } from "../../types/dtos.js";
import type { SwervVirtualCard } from "./types.js";

const IN_PROGRESS = new Set([
  "pending",
  "approved",
  "processing",
  "inprogress",
  "initiated",
  "initiating",
  "creating",
  "created",
  "queued",
  "new",
  "awaitingactivation",
  "provisioning",
]);

function canonical(raw: unknown): string {
  return typeof raw === "string" ? raw.trim().toLowerCase().replace(/[^a-z0-9]/g, "") : "";
}

export function isSwervInProgressStatus(raw: unknown): boolean {
  return IN_PROGRESS.has(canonical(raw));
}

export function mapSwervCardStatus(card: SwervVirtualCard): VirtualCardStatus | null {
  const settled = normalizeProviderCardStatus(card.status);

  if (settled === "terminated") return "terminated";

  if (card.freeze === true) return "frozen";

  if (settled) return settled;

  if (isSwervInProgressStatus(card.status)) return "pending";

  return null;
}

export function intendedStatusAfter(
  operation: "freeze" | "unfreeze" | "terminate",
): SettledCardStatus {
  switch (operation) {
    case "freeze":
      return "frozen";
    case "unfreeze":
      return "active";
    case "terminate":
      return "terminated";
  }
}

export type SwervFundingStatus =
  | "SUCCESS"
  | "PENDING"
  | "DECLINED"
  | "FAILED"
  | "REVERSED"
  | "UNKNOWN";

export function mapSwervFundingStatus(raw: unknown): SwervFundingStatus {
  switch (canonical(raw)) {
    case "completed":
    case "success":
    case "successful":
    case "settled":
      return "SUCCESS";
    case "approved":
    case "authorized":
    case "authorised":
    case "pending":
    case "processing":
      return "PENDING";
    case "declined":
    case "rejected":
      return "DECLINED";
    case "failed":
    case "cancelled":
    case "canceled":
    case "expired":
      return "FAILED";
    case "reverse":
    case "reversed":
    case "reversal":
      return "REVERSED";
    default:
      return "UNKNOWN";
  }
}

export function mapSwervTransactionStatus(raw: unknown): string {
  switch (canonical(raw)) {
    case "approved":
    case "completed":
    case "success":
    case "successful":
      return "SUCCESS";
    case "declined":
      return "DECLINED";
    case "failed":
      return "FAILED";
    case "reverse":
    case "reversed":
    case "reversal":
      return "REVERSED";
    case "pending":
    case "processing":
      return "PENDING";
    default:
      return "UNKNOWN";
  }
}

export function mapSwervTransactionType(rawType: unknown, rawCategory: unknown): string {
  const category = canonical(rawCategory);
  const type = canonical(rawType);

  if (category === "funding") return "CREDIT";
  if (category === "withdraw" || category === "withdrawal") return "DEBIT";

  if (type === "credit") return "CREDIT";
  if (type === "debit") return "DEBIT";

  return "DEBIT";
}

export function isSwervWithdrawalCategory(rawCategory: unknown): boolean {
  const category = canonical(rawCategory);
  return category === "withdraw" || category === "withdrawal";
}

export function isFundingCategory(rawCategory: unknown): boolean {
  const category = canonical(rawCategory);
  return category === "funding" || category === "fund";
}

export function describesAlreadyInTargetState(
  operation: "freeze" | "unfreeze" | "terminate",
  message: string | null | undefined,
): boolean {
  const text = String(message ?? "").toLowerCase();
  if (!text.includes("already")) return false;

  switch (operation) {
    case "freeze":
      return /already\s+(?:been\s+)?(?:frozen|blocked|locked|suspended|inactive)/.test(text);
    case "unfreeze":
      return /already\s+(?:been\s+)?(?:unfrozen|unblocked|active|activated|enabled)/.test(text);
    case "terminate":
      return /already\s+(?:been\s+)?(?:terminated|deleted|closed|cancelled|canceled)/.test(text);
  }
}

export function describesAcceptedNotConfirmed(message: string | null | undefined): boolean {
  const text = String(message ?? "").toLowerCase();
  if (!text) return false;
  return /\b(is |being |currently )?(processing|queued|in progress|in-progress|pending|scheduled|submitted)\b/.test(
    text,
  );
}
