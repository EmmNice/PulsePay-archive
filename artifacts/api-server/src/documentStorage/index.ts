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
