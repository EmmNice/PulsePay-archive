export const MAX_DEVICE_MODEL_LENGTH = 32;

const ALLOWED_MODEL_CHARACTERS = /[^A-Za-z0-9 \-+.]/g;

export function sanitiseDeviceModel(claimed: unknown): string | null {
  if (typeof claimed !== "string") return null;
  const cleaned = claimed
    .replace(ALLOWED_MODEL_CHARACTERS, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_DEVICE_MODEL_LENGTH)
    .trim();
  return cleaned || null;
}

export function deviceModelFromHeaders(headers: Record<string, unknown>): string | null {
  const raw = headers["x-device-model"];
  return sanitiseDeviceModel(Array.isArray(raw) ? raw[0] : raw);
}
