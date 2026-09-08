/**
 * Inbound Log — every email received, and what it was threaded onto.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## The `unmatched` filter is the point of this screen
 *
 * Before the inbound log existed, an email that could not be threaded onto a case was simply discarded.
 * It looked like nothing had arrived, so "I emailed you last week" was not an answerable question. The
 * unmatched tab is the list of customers who wrote in and got nothing — a work queue, not a curiosity.
 *
 * ## An empty body is rendered as empty
 *
 * When `bodyIsEmpty` is true this shows a muted "No body" marker in the CHROME, and never writes
 * placeholder text into the body area. The distinction matters: a row reading "(could not parse)" is
 * indistinguishable from a customer who typed those words, and an operator cannot tell whether they are
 * looking at a parse failure or a real message. The explanation, when there is one, comes from
 * `processingError` — a separate field, so the body stays evidence.
 *
 * ## Bodies are rendered as TEXT, never as HTML
 *
 * The stored body is attacker-controlled: anyone can email us. Rendering `htmlBody` into the admin DOM
 * would be stored XSS inside an authenticated admin session — the highest-privilege context in the
 * product. The text body is shown in a `<pre>`, and the presence of HTML is reported as a fact rather
 * than rendered.
 */
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { apiRequest } from "@/lib/queryClient";
import { Inbox, Link2, Unlink } from "lucide-react";
import { EmailListState, StatBlock } from "./ListState";

interface InboundRow {
  id: number;
  messageId: string | null;
  inReplyTo: string | null;
  references: string | null;
  fromAddress: string;
  toAddresses: string[];
  ccAddresses: string[];
  subject: string | null;
  textBody: string | null;
  htmlBody: string | null;
  hasAttachments: boolean;
  conversationId: string | null;
  ticketId: number | null;
  threadedBy: string | null;
  processedAt: string | null;
  processingError: string | null;
  createdAt: string;
  matched: boolean;
  bodyIsEmpty: boolean;
}

interface InboundResponse {
  rows: InboundRow[];
  counts: { total: number; unmatched: number; errors: number };
  filter: string;
}

const THREADED_BY_LABEL: Record<string, string> = {
  in_reply_to: "In-Reply-To header",
  references: "References chain",
  ticket_reference: "PP- reference in the text",
  none: "nothing matched",
};

function formatWhen(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "—" : d.toLocaleString("en-NG", { dateStyle: "medium", timeStyle: "short" });
}

export function EmailInboundLog() {
  const [filter, setFilter] = useState<"all" | "unmatched" | "errors">("all");
  const [openRow, setOpenRow] = useState<number | null>(null);

  const query = useQuery<InboundResponse>({
    queryKey: ["/api/admin/email/inbound", filter],
    queryFn: async () => (await apiRequest("GET", `/api/admin/email/inbound?filter=${filter}`)).json(),
  });

  const rows = query.data?.rows ?? [];
  const counts = query.data?.counts;

  return (
    <div className="space-y-4">
      {counts && (
        <div className="grid gap-3 sm:grid-cols-3">
          <StatBlock label="Received" value={counts.total.toLocaleString("en-NG")} />
          <StatBlock
            label="Unmatched"
            value={counts.unmatched.toLocaleString("en-NG")}
            tone={counts.unmatched > 0 ? "warn" : "neutral"}
            hint="Customers who wrote in with no case created"
          />
          <StatBlock
            label="Processing errors"
            value={counts.errors.toLocaleString("en-NG")}
            tone={counts.errors > 0 ? "bad" : "neutral"}
          />
        </div>
      )}

      <div className="overflow-hidden rounded-2xl border border-border/60 bg-card shadow-e1">
        <header className="flex flex-wrap items-center gap-2 border-b border-border/60 px-5 py-4">
          <Inbox className="h-4 w-4 text-admin-muted-foreground" aria-hidden />
          <h2 className="text-sm font-semibold text-admin-content-foreground">Inbound log</h2>
          <div className="ml-auto flex gap-1 rounded-lg bg-admin-muted/60 p-1">
            {(["all", "unmatched", "errors"] as const).map((f) => (
              <button
                key={f}
                type="button"
                onClick={() => setFilter(f)}
                className={`rounded-md px-3 py-1 text-xs font-medium capitalize transition-colors ${
                  filter === f
                    ? "bg-card text-admin-content-foreground shadow-sm"
                    : "text-admin-muted-foreground"
                }`}
                data-testid={`email-inbound-filter-${f}`}
                aria-pressed={filter === f}
              >
                {f}
              </button>
            ))}
          </div>
        </header>

        <div className="p-5">
          <EmailListState
            isLoading={query.isLoading}
            error={query.error}
            isEmpty={rows.length === 0}
            noun={
              filter === "unmatched"
                ? "unmatched emails"
                : filter === "errors"
                  ? "emails with processing errors"
                  : "inbound emails"
            }
            emptyHint={
              filter === "unmatched"
                ? "Every inbound email has been threaded onto a case. Nothing needs attention."
                : filter === "errors"
                  ? "No inbound email failed to process."
                  : "No email has arrived yet. Inbound requires a provider that can deliver mail to the webhook — SES alone cannot, it needs a receipt-rule integration."
            }
            onRetry={() => void query.refetch()}
          >
            <div className="space-y-2">
              {rows.map((row) => {
                const isOpen = openRow === row.id;
                return (
                  <div
                    key={row.id}
                    className="rounded-xl border border-border/60"
                    data-testid={`email-inbound-row-${row.id}`}
                  >
                    <button
                      type="button"
                      onClick={() => setOpenRow(isOpen ? null : row.id)}
                      className="flex w-full items-start gap-3 px-4 py-3 text-left"
                      aria-expanded={isOpen}
                    >
                      {row.matched ? (
                        <Link2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-500" aria-hidden />
                      ) : (
                        <Unlink className="mt-0.5 h-4 w-4 shrink-0 text-amber-500" aria-hidden />
                      )}
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-sm font-medium text-admin-content-foreground">
                          {row.subject || <span className="text-admin-muted-foreground">(no subject)</span>}
                        </p>
                        <p className="truncate text-[11px] text-admin-muted-foreground">
                          {row.fromAddress} · {formatWhen(row.createdAt)}
                          {row.hasAttachments && " · has attachments"}
                          {/*
                           * Reported in the chrome, not written into the body. See the file header: a
                           * placeholder in the body cannot be distinguished from a customer's own words.
                           */}
                          {row.bodyIsEmpty && " · no body"}
                        </p>
                      </div>
                      <div className="shrink-0 text-right">
                        {row.matched ? (
                          <>
                            <p className="text-xs font-medium text-emerald-500">
                              {row.ticketId ? `Case #${row.ticketId}` : "Threaded"}
                            </p>
                            <p className="text-[11px] text-admin-muted-foreground">
                              via {THREADED_BY_LABEL[row.threadedBy ?? "none"] ?? row.threadedBy}
                            </p>
                          </>
                        ) : (
                          <p className="text-xs font-medium text-amber-500">Unmatched</p>
                        )}
                      </div>
                    </button>

                    {isOpen && (
                      <div className="space-y-3 border-t border-border/60 p-4 text-xs">
                        {row.processingError && (
                          <p className="rounded-lg bg-destructive/10 px-3 py-2 text-destructive">
                            Processing: {row.processingError}
                          </p>
                        )}

                        <dl className="grid gap-2 sm:grid-cols-2">
                          <div>
                            <dt className="text-admin-muted-foreground">To</dt>
                            <dd className="break-all text-admin-content-foreground">
                              {row.toAddresses.length ? row.toAddresses.join(", ") : "—"}
                            </dd>
                          </div>
                          <div>
                            <dt className="text-admin-muted-foreground">Cc</dt>
                            <dd className="break-all text-admin-content-foreground">
                              {row.ccAddresses.length ? row.ccAddresses.join(", ") : "—"}
                            </dd>
                          </div>
                          <div>
                            <dt className="text-admin-muted-foreground">Message-ID</dt>
                            <dd className="break-all font-mono text-[11px] text-admin-content-foreground">
                              {row.messageId ?? "— (none supplied)"}
                            </dd>
                          </div>
                          <div>
                            <dt className="text-admin-muted-foreground">In-Reply-To</dt>
                            <dd className="break-all font-mono text-[11px] text-admin-content-foreground">
                              {row.inReplyTo ?? "—"}
                            </dd>
                          </div>
                          <div className="sm:col-span-2">
                            <dt className="text-admin-muted-foreground">References</dt>
                            <dd className="break-all font-mono text-[11px] text-admin-content-foreground">
                              {row.references ?? "—"}
                            </dd>
                          </div>
                        </dl>

                        <div>
                          <p className="mb-1 text-admin-muted-foreground">Body</p>
                          {row.bodyIsEmpty ? (
                            /*
                             * Italic, muted, and in the chrome — not text inside the body area. This says
                             * "there was nothing here", which is a different statement from showing a
                             * string that a customer might have typed.
                             */
                            <p className="italic text-admin-muted-foreground">
                              This message arrived with no body.
                            </p>
                          ) : (
                            <pre className="max-h-64 overflow-auto whitespace-pre-wrap rounded-lg bg-admin-muted/40 p-3 font-sans text-[12px] text-admin-content-foreground">
                              {row.textBody ?? ""}
                            </pre>
                          )}
                          {row.htmlBody && (
                            <p className="mt-1 text-[11px] text-admin-muted-foreground">
                              An HTML version was also received. It is stored but not rendered here —
                              inbound mail is attacker-controlled, and rendering it in an admin session
                              would be stored cross-site scripting.
                            </p>
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </EmailListState>
        </div>
      </div>
    </div>
  );
}
