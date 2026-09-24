export interface StoredObject {
  body: Buffer;
  contentType: string;
  size: number;
}

export interface PutOptions {
  key: string;
  body: Buffer;
  contentType: string;
}

export interface IStorageProvider {
  readonly name: "s3" | "local-disk";

  put(options: PutOptions): Promise<void>;

  get(key: string): Promise<StoredObject | null>;

  exists(key: string): Promise<boolean>;

  delete(key: string): Promise<void>;
}

export class StorageError extends Error {
  constructor(
    message: string,
    readonly code:
      | "NOT_CONFIGURED"
      | "ACCESS_DENIED"
      | "NO_SUCH_BUCKET"
      | "UPLOAD_FAILED"
      | "DOWNLOAD_FAILED",
    readonly cause?: unknown,
  ) {
    super(message);
    this.name = "StorageError";
  }
}
