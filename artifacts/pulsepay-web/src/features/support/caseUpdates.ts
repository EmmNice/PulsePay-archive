import type { SupportTicketDetail } from "./types";

/*
 * The read-only history a customer sees on a case, newest first. Same rules as the mobile app
 * (pulsepay-mobile/lib/supportLogic.ts buildCaseUpdates): status changes plus what support wrote to
 * the customer. Staff notes on timeline rows and the customer's own messages are left out.
 */
export interface CaseUpdate {
  key: string;
  kind: "status" | "support";
  title: string;
  body: string | null;
  at: string;
}

const STATUS_NOTES: Record<string, string> = {
  Submitted: "We received your report.",
  "Under Review": "Our team is looking into it.",
  "Waiting for You": "We emailed you for more information.",
  "Being Checked": "We're checking the transaction.",
  Escalated: "Passed on for further review.",
  Resolved: "Your case was resolved.",
  Declined: "We reviewed your case and made a decision.",
  Closed: "This case is closed.",
};

export function buildCaseUpdates(ticket: Pick<SupportTicketDetail, "timeline" | "messages">): CaseUpdate[] {
  const statusRows: CaseUpdate[] = [];
  const sorted = [...(ticket.timeline ?? [])].sort(
    (a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime(),
  );
  sorted.forEach((e, i) => {
    if (!e.status) return;
    const title = e.type === "closed" ? "Closed" : e.status;
    if (statusRows.length > 0 && statusRows[statusRows.length - 1].title === title) return;
    statusRows.push({ key: `status-${i}-${e.createdAt}`, kind: "status", title, body: STATUS_NOTES[title] ?? null, at: e.createdAt });
  });

  const supportRows: CaseUpdate[] = (ticket.messages ?? [])
    .filter((m) => m.author === "agent" || m.author === "ai")
    .map((m) => ({
      key: `message-${m.id}`,
      kind: "support" as const,
      title: "Update from PulsePay Support",
      body: m.body,
      at: m.createdAt,
    }));

  return [...statusRows, ...supportRows].sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime());
}

/** The reopen reason staff see when the customer reopens a case with one tap. */
export function reopenReasonFor(declined: boolean): string {
  return declined
    ? "Customer disagrees with the decision on this case."
    : "Customer said the issue is still not resolved.";
}
