import { encryptPii, decryptPii } from "../piiCrypto";
import crypto from "crypto";
import type { NormalizedInboundEvent } from "./InboundWebhookProvider";

export const QUEUE_PAYLOAD_VERSION = 2;

interface SensitiveSection {
  senderName?: string | null;
  senderAccountNumber?: string | null;
  senderBank?: string | null;
  narration?: string | null;
  meterToken?: string | null;
  meterCustomerName?: string | null;
}

export interface DecodedQueuePayload {
  version: number;
  ref: string;
  kind: NormalizedInboundEvent["kind"];
  claimedAmount: string | null;
  accountNumber: string | null;
  merchantRef: string | null;
  upgradeStatus: string | null;
  reversalOriginalRef: string | null;
  meterCustomerId: string | null;
  meterBillerId: string | null;
  hasSensitive: boolean;
  sensitiveReadable: boolean;
}

export function meterTokenFingerprint(token: string | null | undefined): string {
  const t = String(token ?? "");
  if (!t) return "none";
  const digest = crypto.createHash("sha256").update(t, "utf8").digest("hex").slice(0, 12);
  return `sha256:${digest}/${t.length}c`;
}

export function encodeQueuePayload(evt: NormalizedInboundEvent): string {
  const sensitive: SensitiveSection = {
    senderName: evt.senderName ?? null,
    senderAccountNumber: evt.senderAccountNumber ?? null,
    senderBank: evt.senderBank ?? null,
    narration: evt.narration ?? null,
    meterToken: evt.meterToken ?? null,
    meterCustomerName: evt.meterCustomerName ?? null,
  };

  const anySensitive = Object.values(sensitive).some((v) => v !== null && v !== undefined && v !== "");

  return JSON.stringify({
    v: QUEUE_PAYLOAD_VERSION,
    ref: evt.providerRef,
    kind: evt.kind,
    amount: evt.amount ?? null,
    accountNumber: evt.accountNumber ?? null,
    merchantRef: evt.merchantRef ?? null,
    upgradeStatus: evt.upgradeStatus ?? null,
    reversalOriginalRef: evt.reversalOriginalRef ?? null,
    meterCustomerId: evt.meterCustomerId ?? null,
    meterBillerId: evt.meterBillerId ?? null,
    sensEnc: anySensitive ? encryptPii(JSON.stringify(sensitive)) : null,
  });
}

export function decodeQueuePayload(raw: string | null | undefined): DecodedQueuePayload | null {
  if (!raw) return null;
  let obj: any;
  try {
    obj = JSON.parse(raw);
  } catch {
    return null;
  }
  const ref = String(obj?.ref ?? "").trim();
  const kind = String(obj?.kind ?? "").trim();
  if (!ref || !kind) return null;

  const hasSensitive = typeof obj?.sensEnc === "string" && obj.sensEnc.length > 0;

  return {
    version: Number(obj?.v ?? 1),
    ref,
    kind: kind as NormalizedInboundEvent["kind"],
    claimedAmount: obj?.amount ?? null,
    accountNumber: obj?.accountNumber ?? null,
    merchantRef: obj?.merchantRef ?? null,
    upgradeStatus: obj?.upgradeStatus ?? null,
    reversalOriginalRef: obj?.reversalOriginalRef ?? null,
    meterCustomerId: obj?.meterCustomerId ?? null,
    meterBillerId: obj?.meterBillerId ?? null,
    hasSensitive,
    sensitiveReadable: hasSensitive && Object.keys(revealSensitiveSection(raw)).length > 0,
  };
}

export function revealSensitiveSection(raw: string | null | undefined): SensitiveSection {
  if (!raw) return {};
  try {
    const obj = JSON.parse(raw);
    if (typeof obj?.sensEnc !== "string" || !obj.sensEnc) return {};
    return JSON.parse(decryptPii(obj.sensEnc)) as SensitiveSection;
  } catch {
    return {};
  }
}

export function queuePayloadToEvent(decoded: DecodedQueuePayload, storedRaw: string): NormalizedInboundEvent {
  const sensitive = revealSensitiveSection(storedRaw);
  return {
    kind: decoded.kind,
    providerRef: decoded.ref,
    merchantRef: decoded.merchantRef ?? undefined,
    accountNumber: decoded.accountNumber ?? undefined,
    amount: decoded.claimedAmount ?? undefined,
    senderName: sensitive.senderName ?? undefined,
    senderAccountNumber: sensitive.senderAccountNumber ?? undefined,
    senderBank: sensitive.senderBank ?? undefined,
    narration: sensitive.narration ?? undefined,
    upgradeStatus: decoded.upgradeStatus ?? undefined,
    reversalOriginalRef: decoded.reversalOriginalRef ?? undefined,
    meterToken: sensitive.meterToken ?? undefined,
    meterCustomerId: decoded.meterCustomerId ?? undefined,
    meterCustomerName: sensitive.meterCustomerName ?? undefined,
    meterBillerId: decoded.meterBillerId ?? undefined,
    raw: { replayedFrom: "webhook_queue", ref: decoded.ref },
  };
}
