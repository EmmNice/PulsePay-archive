import { reportClientError } from "./clientErrorReport";

let installed = false;

export function installGlobalErrorReporting(): void {
  if (installed || typeof window === "undefined") return;
  installed = true;

  window.addEventListener("unhandledrejection", (event) => {
    reportClientError({ kind: "unhandled", error: event.reason });
  });

  window.addEventListener("error", (event) => {
    if (!event.error) return;
    reportClientError({ kind: "unhandled", error: event.error });
  });
}
