/**
 * Document storage provider contract.
 *
 * Deliberately minimal — four operations, no listing, no copying, no ACLs.
 * The only thing this platform stores as an object is KYC identity evidence,
 * and the smallest surface that satisfies that is the surface least able to
 * grow a way to make a customer's passport public by accident.
 *
 * Every object handled through this interface is a private identity document.
 * No implementation may make one publicly readable, and no implementation may
 * return a URL that a caller could hand to a third party — reads go through
 * `get()` so the ownership check in the route stays on the path.
 */

export interface StoredObject {
  /** Raw bytes. Documents are ≤ 5 MB, so buffering beats a stream here. */
  body: Buffer;
  contentType: string;
  /** Bytes, from the provider's own metadata rather than `body.length`. */
  size: number;
}

export interface PutOptions {
  key: string;
  body: Buffer;
  contentType: string;
}

export interface IStorageProvider {
  /** Provider name, for diagnostics. Never a credential. */
  readonly name: "s3" | "local-disk";

  /**
   * Store an object under `key`, overwriting any object already there.
   *
   * Callers generate keys with `documentKey()`, which embeds a UUID, so an
   * overwrite in practice only happens on a retried request.
   */
  put(options: PutOptions): Promise<void>;

  /** Fetch an object, or null when it does not exist. */
  get(key: string): Promise<StoredObject | null>;

  /** True when the object exists. Cheaper than `get` for an existence check. */
  exists(key: string): Promise<boolean>;

  /**
   * Delete an object.
   *
   * Nothing in the request path calls this today: KYC evidence is retained
   * under an AML obligation (see docs/data-retention.md) and erasure is a
   * deliberate administrative act. It exists so that when the erasure path is
   * built it does not have to reach around this interface.
   */
  delete(key: string): Promise<void>;
}

/** Thrown when a document operation fails for a reason the caller can act on. */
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
