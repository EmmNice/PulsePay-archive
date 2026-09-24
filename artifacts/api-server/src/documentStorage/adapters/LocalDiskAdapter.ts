import fs from "fs";
import path from "path";
import type { IStorageProvider, PutOptions, StoredObject } from "../types/IStorageProvider.js";
import { StorageError } from "../types/IStorageProvider.js";
import { storageConfig, KYC_KEY_PREFIX } from "../config/StorageConfig.js";

export function localStorageRoot(): string {
  return storageConfig.localRoot;
}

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
