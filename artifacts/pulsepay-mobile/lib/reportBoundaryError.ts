import { newErrorRef, reportClientError } from './clientErrorReport';

let lastRef: string | null = null;

export function reportBoundaryError(error: Error, componentStack: string): void {
  lastRef = newErrorRef();
  console.error('[PulsePay ErrorBoundary]', lastRef, error, componentStack);
  reportClientError({ error, componentStack, ref: lastRef });
}

export function lastErrorRef(): string | null {
  return lastRef;
}

export function __resetLastErrorRefForTests(): void {
  lastRef = null;
}
