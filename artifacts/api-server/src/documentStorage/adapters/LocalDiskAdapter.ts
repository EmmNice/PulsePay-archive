import fs from "fs";
import path from "path";
import type { IStorageProvider, PutOptions, StoredObject } from "../types/IStorageProvider.js";
import { StorageError } from "../types/IStorageProvider.js";
import { storageConfig, KYC_KEY_PREFIX } from "../config/StorageConfig.js";

/**
 * Local-filesystem document storage.
 *
 * This is the development provider, and the reason the S3 work exists: on
 * Railway the container filesystem is ephemeral, so every identity document
 * written here is destroyed on the next deploy or restart. It is kept rather
 * than deleted because (a) local development should not require an AWS account
 * to exercise the KYC flow, and (b) it is what reads the documents that were
 * already written to disk before the migration.
 *
 * It is never chosen silently in production without being reported: see the
 * `documentStorage` readiness check and `storageMode` in computeSecurityConfig.
 */

/**
 * Root of local document storage, resolved on every call.
 *
 * Delegates to the config layer so it can be redirected by
 * `DOCUMENT_STORAGE_LOCAL_ROOT` — see the note there for why a hardcoded
 * `process.cwd()/uploads` was not merely inflexible but actively misleading under
 * test.
 *
 * The directory itself is created on first write, never at import. The old
 * import-time `mkdirSync` ran in every process that imported kyc.ts — including
 * `verify-bundle.mjs` — and would throw outright on a read-only filesystem.
 */
export function localStorageRoot(): string {
  return storageConfig.localRoot;
}

/** Where documents lived before keys had a prefix. Read-only, for migration. */
export function legacyKycUploadDir(): string {
  return path.join(storageConfig.localRoot, KYC_KEY_PREFIX);
}

const CONTENT_TYPES: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".pdf": "application/pdf",
};

export function contentTypeForKey(key: string): string {
  return CONTENT_TYPES[path.extname(key).toLowerCase()] ?? "application/octet-stream";
}

/**
 * Resolve a storage key to an absolute path, refusing to escape the root.
 *
 * Keys are generated server-side from a UUID, so traversal should be
 * impossible — but this function is also reached with a key that came out of the
 * database, and "the database can only contain keys we generated" is exactly the
 * assumption that stops being true after one bad migration.
 */
function resolveKey(key: string): string {
  const root = path.resolve(localStorageRoot());
  const full = path.resolve(root, key);
  if (full !== root && !full.startsWith(root + path.sep)) {
    throw new StorageError(`Refusing to resolve "${key}" outside the storage root.`, "DOWNLOAD_FAILED");
  }
  return full;
}

export class LocalDiskAdapter implements IStorageProvider {
  readonly name = "local-disk" as const;

  async put({ key, body }: PutOptions): Promise<void> {
    const full = resolveKey(key);
    try {
      await fs.promises.mkdir(path.dirname(full), { recursive: true });
      await fs.promises.writeFile(full, body);
    } catch (err) {
      throw new StorageError(
        `Could not write document to ${path.dirname(full)}: ${(err as Error).message}`,
        "UPLOAD_FAILED",
        err,
      );
    }
  }

  async get(key: string): Promise<StoredObject | null> {
    const full = resolveKey(key);
    try {
      const body = await fs.promises.readFile(full);
      return { body, contentType: contentTypeForKey(key), size: body.length };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw new StorageError(
        `Could not read document ${key}: ${(err as Error).message}`,
        "DOWNLOAD_FAILED",
        err,
      );
    }
  }

  async exists(key: string): Promise<boolean> {
    try {
      await fs.promises.access(resolveKey(key), fs.constants.R_OK);
      return true;
    } catch {
      return false;
    }
  }

  async delete(key: string): Promise<void> {
    try {
      await fs.promises.unlink(resolveKey(key));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
      throw new StorageError(
        `Could not delete document ${key}: ${(err as Error).message}`,
        "UPLOAD_FAILED",
        err,
      );
    }
  }
}
