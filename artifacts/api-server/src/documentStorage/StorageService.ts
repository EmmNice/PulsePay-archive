import crypto from "crypto";
import path from "path";
import type { IStorageProvider, StoredObject } from "./types/IStorageProvider.js";
import { StorageError } from "./types/IStorageProvider.js";
import { storageConfig, KYC_KEY_PREFIX, type StorageProviderName } from "./config/StorageConfig.js";
import { S3Adapter } from "./adapters/S3Adapter.js";
import { LocalDiskAdapter, contentTypeForKey } from "./adapters/LocalDiskAdapter.js";

/**
 * Document storage facade.
 *
 * Feature code calls this, never an adapter directly — the same rule the payment
 * layer follows. It owns three things the adapters deliberately do not:
 *
 *   1. Key generation, so every document in the system is named the same way.
 *   2. Reading documents stored under the OLD naming scheme, which is what makes
 *      the switch to S3 safe to deploy before the migration script has run.
 *   3. Choosing the provider, which is a config question and not an adapter's
 *      business.
 */

const ALLOWED_EXTENSIONS = [".jpg", ".jpeg", ".png", ".pdf", ".webp"];

/**
 * Build the storage key for a new identity document.
 *
 * Shape: `kyc-docs/<userId>/<uuid>.<ext>`
 *
 * The customer id is in the key on purpose. It makes an S3 listing answer "which
 * documents belong to this customer" — needed for a data-subject access request
 * and for erasure — without a database round trip, and it lets an IAM policy or
 * lifecycle rule be scoped per-prefix later. It is NOT an authorisation
 * mechanism: the route still checks ownership against the database, because a
 * key is a name and names are guessable.
 *
 * The extension comes from the original filename, matching the multer
 * fileFilter, and is sanitised to a short alphanumeric run so a hostile upload
 * name cannot shape the key.
 */
export function documentKey(userId: string, originalName: string): string {
  const rawExt = path
    .extname(originalName)
    .replace(/[^a-z0-9.]/gi, "")
    .toLowerCase()
    .slice(0, 5);
  const ext = ALLOWED_EXTENSIONS.includes(rawExt) ? rawExt : ".bin";
  // The customer id reaches this from the session, but it is interpolated into a
  // path, so it gets the same treatment as any other untrusted segment.
  const safeUser = userId.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64) || "unknown";
  return `${KYC_KEY_PREFIX}/${safeUser}/${crypto.randomUUID()}${ext}`;
}

/**
 * Normalise whatever is in `users.kyc_doc_path` into a storage key.
 *
 * Two generations of value exist in that column and both must keep working:
 *
 *   - NEW: a full key, `kyc-docs/<userId>/<uuid>.jpg` — contains a slash.
 *   - OLD: a bare multer filename, `<uuid>.jpg` — no slash. Those files were
 *     written to `uploads/kyc-docs/`, so prefixing gives exactly the right key
 *     for both providers: on local disk it resolves to the original location,
 *     and on S3 it is where the migration script uploads them to.
 *
 * Doing this here rather than in a migration means the deploy does not have to
 * be sequenced with the backfill.
 */
export function resolveStoredKey(storedValue: string): string {
  const trimmed = storedValue.trim();
  if (trimmed.includes("/")) return trimmed.replace(/^\/+/, "");
  return `${KYC_KEY_PREFIX}/${trimmed}`;
}

/** True when the column still holds a pre-migration bare filename. */
export function isLegacyStoredValue(storedValue: string): boolean {
  return !storedValue.trim().includes("/");
}

function buildProvider(name: StorageProviderName): IStorageProvider {
  return name === "s3" ? new S3Adapter() : new LocalDiskAdapter();
}

let cached: { name: StorageProviderName; provider: IStorageProvider } | null = null;

/** The active provider, rebuilt when configuration changes. */
function active(): IStorageProvider {
  const name = storageConfig.provider;
  if (!cached || cached.name !== name) {
    cached = { name, provider: buildProvider(name) };
  }
  return cached.provider;
}

/** Test seam — the provider is cached per-process. */
export function resetStorageProvider(): void {
  cached = null;
}

export const StorageService = {
  /** Which provider is serving documents right now. Diagnostic. */
  get providerName(): StorageProviderName {
    return storageConfig.provider;
  },

  /**
   * True when documents survive a redeploy.
   *
   * This is the question that matters operationally, and it is not the same as
   * "is a provider selected" — local disk is always available and always loses
   * the data on Railway.
   */
  get isDurable(): boolean {
    return storageConfig.provider === "s3" && storageConfig.s3.configured;
  },

  /**
   * Store a customer's identity document and return the key to persist.
   *
   * Returns the key rather than writing it to the database: the caller owns the
   * transaction, and a storage layer that also updated `users` would be able to
   * mark a KYC application as submitted for a document it failed to store.
   */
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
      // Trust the extension over the browser-supplied mime type: the extension
      // is what the fileFilter validated, and it is what the admin UI branches
      // on when deciding whether to render an <img> or offer a download.
      contentType: contentTypeForKey(key) !== "application/octet-stream"
        ? contentTypeForKey(key)
        : contentType ?? "application/octet-stream",
    });
    return key;
  },

  /**
   * Fetch a stored document by whatever is in the database column.
   *
   * When S3 is active and the object is absent, this falls back to reading local
   * disk. That read-through is what makes the cutover safe: documents uploaded
   * before this deploy are still on the old volume until the backfill runs, and
   * an admin opening one must not get a 404 in the meantime. It is a read-only
   * fallback — nothing is ever written back to disk.
   */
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

  /** Delete a stored document. See the note on IStorageProvider.delete. */
  async deleteDocument(storedValue: string): Promise<void> {
    await active().delete(resolveStoredKey(storedValue));
  },

  /**
   * Prove the configured bucket is actually usable.
   *
   * Writes a tiny object under a reserved prefix, reads it back, and deletes it.
   * Configuration diagnostics can only report which variables are present; they
   * cannot tell a correct key pair from one whose IAM policy omits PutObject,
   * and that distinction is the entire difference between "documents are safe"
   * and "documents are silently being lost". Admin-triggered, never automatic.
   */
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
