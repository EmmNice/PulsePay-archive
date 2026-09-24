import { API_BASE } from './apiBase';

const REF_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

export function newErrorRef(): string {
  let out = '';
  for (let i = 0; i < 6; i++) {
    out += REF_ALPHABET[Math.floor(Math.random() * REF_ALPHABET.length)];
  }
  return `PP-${out}`;
}

const MAX_REPORTS_PER_SESSION = 5;
let reportsSent = 0;

export function __resetMobileErrorReporterForTests(): void {
  reportsSent = 0;
}

export type MobileErrorKind = 'render' | 'unhandled' | 'launch_failed';

export interface MobileErrorReport {
  error: unknown;
  componentStack?: string | null;
  ref?: string | null;
  route?: string | null;
  kind?: MobileErrorKind;
}

export async function deliverClientError(report: MobileErrorReport): Promise<boolean> {
  try {
    const res = await fetch(`${API_BASE}/api/client-error`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(buildReportBody(report)),
    });
    return res.status < 500;
  } catch {
    return false;
  }
}

export function reportClientError(report: MobileErrorReport): void {
  if (reportsSent >= MAX_REPORTS_PER_SESSION) return;
  reportsSent += 1;

  try {
    void fetch(`${API_BASE}/api/client-error`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(buildReportBody(report)),
    }).catch(() => {});
  } catch {
  }
}

function buildReportBody(report: MobileErrorReport) {
  const error = report.error;
  return {
    ref: report.ref ?? null,
    kind: report.kind ?? 'render',
    message:
      error instanceof Error ? `${error.name}: ${error.message}` : String(error ?? ''),
    stack: error instanceof Error ? (error.stack ?? null) : null,
    componentStack: report.componentStack ?? null,
    route: report.route ?? null,
    build: 'unknown',
    userAgent: `PulsePayMobile`,
  };
}
