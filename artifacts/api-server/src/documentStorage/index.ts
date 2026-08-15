/**
 * Document storage layer — object storage for KYC identity documents.
 *
 * Feature code imports from here and calls `StorageService`. Adapters are
 * exported only for tests and the migration script.
 *
 * NOT to be confused with `src/storage.ts`, which is the database repository
 * (`DatabaseStorage`, `storage.getAllControls()` and friends). This directory is
 * deliberately named `documentStorage` rather than `storage` because a `storage/`
 * directory next to a `storage.ts` file resolves to the FILE, so every existing
 * `import { storage } from "./storage"` would have silently kept working while
 * new imports from the directory failed to resolve at all.
 */

export { StorageService, documentKey, resolveStoredKey, isLegacyStoredValue, resetStorageProvider } from "./StorageService.js";
export { storageConfig, KYC_KEY_PREFIX, type StorageProviderName } from "./config/StorageConfig.js";
export { StorageError, type IStorageProvider, type StoredObject } from "./types/IStorageProvider.js";
export {
  LocalDiskAdapter,
  legacyKycUploadDir,
  localStorageRoot,
  contentTypeForKey,
} from "./adapters/LocalDiskAdapter.js";
export { S3Adapter, resetS3Client } from "./adapters/S3Adapter.js";
