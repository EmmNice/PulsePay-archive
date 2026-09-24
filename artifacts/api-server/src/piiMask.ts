export function maskAccountNumber(accountNumber: string | null | undefined): string | null {
  const raw = String(accountNumber ?? "").trim();
  if (!raw) return null;
  const digits = raw.replace(/\D/g, "");
  if (digits.length <= 4) return "•".repeat(Math.max(3, digits.length));
  return `${"•".repeat(digits.length - 4)}${digits.slice(-4)}`;
}

export function maskEmail(email: string | null | undefined): string | null {
  const raw = String(email ?? "").trim();
  if (!raw || !raw.includes("@")) return raw || null;
  const [local, ...rest] = raw.split("@");
  const domain = rest.join("@");
  const head = (local ?? "").slice(0, 1);
  return `${head}${"•".repeat(Math.max(2, (local ?? "").length - 1))}@${domain}`;
}

export const MASKED_ADMIN_FIELDS = ["accountNumber", "recipientAccountNumber"] as const;

export function maskAdminUser<T extends Record<string, any>>(user: T): Record<string, any> {
  const out: Record<string, any> = { ...user };
  if ("accountNumber" in out) out.accountNumber = maskAccountNumber(out.accountNumber);
  out.piiMasked = true;
  return out;
}

export function maskAdminTransfer<T extends Record<string, any>>(row: T): Record<string, any> {
  const out: Record<string, any> = { ...row };
  if ("recipientAccountNumber" in out) {
    out.recipientAccountNumber = maskAccountNumber(out.recipientAccountNumber);
  }
  out.piiMasked = true;
  return out;
}

export function describePayloadShape(payload: unknown, depth = 1): string {
  if (payload === undefined) return "<omitted>";
  if (payload === null) return "<null>";
  if (Array.isArray(payload)) return `<array, ${payload.length} items>`;
  if (typeof payload !== "object") return describeScalar(payload);

  const entries = Object.entries(payload as Record<string, unknown>);
  if (entries.length === 0) return "<empty object>";

  const parts = entries.map(([key, value]) => {
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      return depth > 0 ? `${key}={${describePayloadShape(value, depth - 1)}}` : `${key}=<object>`;
    }
    return `${key}=${describePayloadShape(value, 0)}`;
  });

  return parts.join(" ");
}

function describeScalar(value: unknown): string {
  if (typeof value === "boolean") return String(value);
  if (typeof value === "number") return String(value);
  const s = String(value);
  if (s === "") return "<empty string>";
  if (/^\d+$/.test(s)) return `<${s.length} digits>`;
  return `<string, ${s.length} chars>`;
}
