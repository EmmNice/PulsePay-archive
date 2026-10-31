import crypto from "crypto";
import path from "path";
import type { IStorageProvider, StoredObject } from "./types/IStorageProvider.js";
import { StorageError } from "./types/IStorageProvider.js";
import { storageConfig, KYC_KEY_PREFIX, type StorageProviderName } from "./config/StorageConfig.js";
import { S3Adapter } from "./adapters/S3Adapter.js";
import { LocalDiskAdapter, contentTypeForKey } from "./adapters/LocalDiskAdapter.js";

const ALLOWED_EXTENSIONS = [".jpg", ".jpeg", ".png", ".pdf", ".webp"];

export function documentKey(userId: string, originalName: string): string {
  const rawExt = path
    .extname(originalName)
    .replace(/[^a-z0-9.]/gi, "")
    .toLowerCase()
    .slice(0, 5);
  const ext = ALLOWED_EXTENSIONS.includes(rawExt) ? rawExt : ".bin";
  const safeUser = userId.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64) || "unknown";
  return `${KYC_KEY_PREFIX}/${safeUser}/${crypto.randomUUID()}${ext}`;
}

/** Where a customer's report attachments live — apart from KYC documents, under their own prefix. */
export const SUPPORT_KEY_PREFIX = "support-attachments";

export function supportAttachmentKey(userId: string, originalName: string): string {
  return documentKey(userId, originalName).replace(/^[^/]+\//, `${SUPPORT_KEY_PREFIX}/`);
}

export function resolveStoredKey(storedValue: string): string {
  const trimmed = storedValue.trim();
  if (trimmed.includes("/")) return trimmed.replace(/^\/+/, "");
  return `${KYC_KEY_PREFIX}/${trimmed}`;
}

export function isLegacyStoredValue(storedValue: string): boolean {
  return !storedValue.trim().includes("/");
}

function buildProvider(name: StorageProviderName): IStorageProvider {
  return name === "s3" ? new S3Adapter() : new LocalDiskAdapter();
}

let cached: { name: StorageProviderName; provider: IStorageProvider } | null = null;

function active(): IStorageProvider {
  const name = storageConfig.provider;
  if (!cached || cached.name !== name) {
    cached = { name, provider: buildProvider(name) };
  }
  return cached.provider;
}

export function resetStorageProvider(): void {
  cached = null;
}

export const StorageService = {
  get providerName(): StorageProviderName {
    return storageConfig.provider;
  },

  get isDurable(): boolean {
    return storageConfig.provider === "s3" && storageConfig.s3.configured;
  },

  async putKycDocument(
    userId: string,
    body: Buffer,
    originalName: string,
    contentType?: string,
  ): Promise<string> {
    const key = documentKey(userId, originalName);
    await active().put({
      key,
      body,
      contentType: contentTypeForKey(key) !== "application/octet-stream"
        ? contentTypeForKey(key)
        : contentType ?? "application/octet-stream",
    });
    return key;
  },

  async putSupportAttachment(
    userId: string,
    body: Buffer,
    originalName: string,
    contentType: string,
  ): Promise<string> {
    const key = supportAttachmentKey(userId, originalName);
    await active().put({ key, body, contentType });
    return key;
  },

  /** Home-screen content images. `key` is chosen by the caller under `marketing/`. */
  async putMarketingImage(key: string, body: Buffer, contentType: string): Promise<void> {
    if (!/^marketing\/[0-9a-f-]{36}\.(png|jpg|webp)$/.test(key)) throw new StorageError("Invalid marketing image key", "UPLOAD_FAILED");
    await active().put({ key, body, contentType });
  },

  async getDocument(storedValue: string): Promise<StoredObject | null> {
    const key = resolveStoredKey(storedValue);
    const primary = active();
    const found = await primary.get(key);
    if (found) return found;

    if (primary.name === "s3") {
      const fromDisk = await new LocalDiskAdapter().get(key);
      if (fromDisk) return fromDisk;
    }
    return null;
  },

  async deleteDocument(storedValue: string): Promise<void> {
    await active().delete(resolveStoredKey(storedValue));
  },

  async selfTest(): Promise<{
    ok: boolean;
    provider: StorageProviderName;
    durable: boolean;
    steps: Array<{ step: "put" | "get" | "delete"; ok: boolean; error?: string }>;
  }> {
    const provider = storageConfig.provider;
    const steps: Array<{ step: "put" | "get" | "delete"; ok: boolean; error?: string }> = [];
    const key = `${KYC_KEY_PREFIX}/_selftest/${crypto.randomUUID()}.bin`;
    const payload = Buffer.from(`pulsepay-storage-selftest ${new Date().toISOString()}`);

    const store = active();
    try {
      await store.put({ key, body: payload, contentType: "application/octet-stream" });
      steps.push({ step: "put", ok: true });
    } catch (err) {
      steps.push({ step: "put", ok: false, error: describe(err) });
      return { ok: false, provider, durable: this.isDurable, steps };
    }

    try {
      const back = await store.get(key);
      const ok = !!back && back.body.equals(payload);
      steps.push({
        step: "get",
        ok,
        error: ok ? undefined : "object was written but read back empty or altered",
      });
    } catch (err) {
      steps.push({ step: "get", ok: false, error: describe(err) });
    }

    try {
      await store.delete(key);
      steps.push({ step: "delete", ok: true });
    } catch (err) {
      steps.push({ step: "delete", ok: false, error: describe(err) });
    }

    return { ok: steps.every((s) => s.ok), provider, durable: this.isDurable, steps };
  },
};

function describe(err: unknown): string {
  if (err instanceof StorageError) return `${err.code}: ${err.message}`;
  return (err as Error)?.message ?? String(err);
}
