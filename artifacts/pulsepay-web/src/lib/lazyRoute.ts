import { lazy, type ComponentType, type LazyExoticComponent } from "react";
import { BUILD_ID, isChunkLoadError, reportClientError } from "./clientErrorReport";
import { readSession, writeSession } from "./safeStorage";

const RELOAD_GUARD_KEY = `pulsepay_chunk_reload:${BUILD_ID}`;

const RETRY_DELAY_MS = 400;

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function hasAlreadyReloadedForChunk(): boolean {
  return readSession(RELOAD_GUARD_KEY) === "1";
}

function claimReload(): boolean {
  return writeSession(RELOAD_GUARD_KEY, "1");
}

export function lazyRoute<T extends ComponentType<any>>(
  name: string,
  factory: () => Promise<{ default: T }>,
): LazyExoticComponent<T> {
  return lazy(async () => {
    try {
      return await factory();
    } catch (firstError) {
      if (!isChunkLoadError(firstError)) throw firstError;

      try {
        await wait(RETRY_DELAY_MS);
        return await factory();
      } catch (secondError) {
        reportClientError({
          kind: "chunk_load",
          error: secondError,
          componentStack: `route: ${name} (build ${BUILD_ID})`,
        });

        if (!hasAlreadyReloadedForChunk() && claimReload()) {
          window.location.reload();
          return new Promise<{ default: T }>(() => {});
        }

        throw secondError;
      }
    }
  });
}
