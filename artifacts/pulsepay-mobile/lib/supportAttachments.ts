/*
 * Files on a support report. Mirrors the server's limits (support/routes.ts): five files a report,
 * 5 MB each, photos or PDFs. The server re-checks every byte — these exist so the customer hears
 * "too big" before waiting for an upload, not instead of the server's check.
 */
import type { PickedProof } from './proofPicker';

export const MAX_ATTACHMENTS_PER_REPORT = 5;
export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
const ACCEPTED_TYPES = ['image/jpeg', 'image/jpg', 'image/png', 'image/webp', 'application/pdf'];

export interface TicketAttachment {
  id: number;
  filename: string;
  contentType: string;
  sizeBytes: number;
  createdAt: string;
}

export function attachmentProblem(file: PickedProof, alreadyAttached: number): string | null {
  if (alreadyAttached >= MAX_ATTACHMENTS_PER_REPORT) {
    return `A report can have up to ${MAX_ATTACHMENTS_PER_REPORT} files.`;
  }
  if (!ACCEPTED_TYPES.includes(String(file.type ?? '').toLowerCase())) {
    return 'Attach a photo (JPG, PNG, WebP) or a PDF.';
  }
  if (typeof file.size === 'number' && file.size > MAX_ATTACHMENT_BYTES) {
    return 'That file is larger than 5 MB.';
  }
  return null;
}

export function formatFileSize(bytes: number | null | undefined): string {
  const n = Number(bytes ?? 0);
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

export function attachmentPath(reference: string, id?: number): string {
  const base = `/api/support/tickets/${encodeURIComponent(reference)}/attachments`;
  return id === undefined ? base : `${base}/${id}`;
}
