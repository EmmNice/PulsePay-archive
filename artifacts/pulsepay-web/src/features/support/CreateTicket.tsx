import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocation } from "wouter";
import { ArrowLeft, Loader2, ShieldCheck } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Card } from "@/components/ui/card";
import { apiRequest } from "@/lib/queryClient";
import { toUserMessage } from "@/lib/errors";
import { useToast } from "@/hooks/use-toast";
import { formatNaira } from "@/lib/format";

import type { SupportCategory, SupportTicket } from "./types";

/**
 * Report an issue.
 *
 * A structured form rather than a chat box. A customer describing a failed
 * transfer in free text gives an agent a paragraph to interpret; a category, an
 * issue type and the transaction reference give them somewhere to start. It also
 * means the case can be routed before a human reads it.
 */
export function CreateTicket({
  transaction,
  onCreated,
  onCancel,
}: {
  /** Pre-attached when the customer came from a transaction. */
  transaction?: {
    id: number;
    reference?: string | null;
    type?: string | null;
    amount?: number | string | null;
    status?: string | null;
  } | null;
  onCreated: (ticket: SupportTicket) => void;
  onCancel: () => void;
}) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [, navigate] = useLocation();

  const { data: taxonomy } = useQuery<{ categories: SupportCategory[] }>({
    queryKey: ["/api/support/categories"],
    staleTime: 60 * 60 * 1000,
  });
  const categories = taxonomy?.categories ?? [];

  /*
   * A transaction complaint is almost always about the payment itself, so the
   * category is pre-selected. The customer can still change it — the guess is a
   * shortcut, not a decision made for them.
   */
  const [categoryId, setCategoryId] = useState(transaction ? "transfer" : "");
  const [issueId, setIssueId] = useState("");
  const [description, setDescription] = useState("");
  const [subject, setSubject] = useState("");

  const category = categories.find((c) => c.id === categoryId);
  const issues = category?.issues ?? [];
  const selectedIssue = issues.find((i) => i.id === issueId);

  const create = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", "/api/support/tickets", {
        category: categoryId,
        issueType: issueId,
        description: description.trim(),
        subject: subject.trim() || undefined,
        ...(transaction ? { transactionId: transaction.id } : {}),
      });
      return (await res.json()) as SupportTicket;
    },
    onSuccess: (ticket) => {
      queryClient.invalidateQueries({ queryKey: ["/api/support/tickets"] });
      toast({
        title: `Ticket ${ticket.reference} created`,
        description: "We've received your report. You can follow it here.",
      });
      onCreated(ticket);
      navigate(`/support/tickets/${ticket.reference}`);
    },
    onError: (e) =>
      toast({
        title: "Could not create ticket",
        description: toUserMessage(e, "support"),
        variant: "destructive",
      }),
  });

  const canSubmit = categoryId && issueId && description.trim().length >= 10 && !create.isPending;

  return (
    <div className="mx-auto w-full max-w-lg space-y-5">
      <button
        onClick={onCancel}
        className="flex items-center gap-1.5 text-sm text-muted-foreground transition-colors hover:text-foreground"
        data-testid="btn-cancel-create-ticket"
      >
        <ArrowLeft className="h-4 w-4" /> Back
      </button>

      <div>
        <h2 className="text-xl font-bold text-foreground">Report an issue</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          Tell us what happened and we'll open a case you can track.
        </p>
      </div>

      {transaction && (
        /*
         * Shown, not hidden. The customer needs to see which transaction they are
         * complaining about before they submit — a silently attached record is how
         * you end up with a case about the wrong payment.
         */
        <Card className="px-card py-card" data-testid="attached-transaction">
          <div className="flex items-start gap-3">
            <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-primary-surface text-primary">
              <ShieldCheck className="h-4 w-4" />
            </span>
            <div className="min-w-0 flex-1">
              <p className="text-body-strong text-foreground">Attached to this report</p>
              <p className="mt-0.5 text-label text-muted-foreground">
                {transaction.type ?? "Transaction"}
                {transaction.amount != null ? ` · ${formatNaira(Number(transaction.amount))}` : ""}
                {transaction.status ? ` · ${transaction.status}` : ""}
              </p>
              {transaction.reference && (
                <p className="mt-1 break-all font-mono text-micro text-muted-foreground">
                  {transaction.reference}
                </p>
              )}
              <p className="mt-2 text-micro text-muted-foreground">
                You don't need to retype these details — we've already got them.
              </p>
            </div>
          </div>
        </Card>
      )}

      <div className="space-y-4">
        <div className="space-y-1.5">
          <Label className="text-xs font-medium">What is this about?</Label>
          <div className="grid grid-cols-2 gap-2">
            {categories.map((c) => (
              <button
                key={c.id}
                onClick={() => {
                  setCategoryId(c.id);
                  setIssueId("");
                }}
                className={[
                  "rounded-xl border px-3 py-2.5 text-left text-sm transition-colors",
                  categoryId === c.id
                    ? "border-primary bg-primary-surface font-semibold text-foreground"
                    : "border-border bg-card text-muted-foreground hover:bg-muted",
                ].join(" ")}
                data-testid={`ticket-category-${c.id}`}
              >
                {c.label}
              </button>
            ))}
          </div>
          {category?.hint && <p className="text-micro text-muted-foreground">{category.hint}</p>}
        </div>

        {category && (
          <div className="space-y-1.5">
            <Label className="text-xs font-medium">What went wrong?</Label>
            <div className="space-y-1.5">
              {issues.map((i) => (
                <button
                  key={i.id}
                  onClick={() => setIssueId(i.id)}
                  className={[
                    "flex w-full items-center justify-between rounded-xl border px-3.5 py-3 text-left text-sm transition-colors",
                    issueId === i.id
                      ? "border-primary bg-primary-surface font-semibold text-foreground"
                      : "border-border bg-card text-muted-foreground hover:bg-muted",
                  ].join(" ")}
                  data-testid={`ticket-issue-${i.id}`}
                >
                  <span>{i.label}</span>
                </button>
              ))}
            </div>
          </div>
        )}

        {selectedIssue?.sensitive && (
          /*
           * Set the expectation before they submit. These cases skip the
           * assistant and go to a person, and saying so avoids the customer
           * waiting for a chat reply that is never coming.
           */
          <div className="flex items-start gap-2 rounded-xl border border-primary/25 bg-primary-surface px-3.5 py-3">
            <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
            <p className="text-xs text-foreground">
              This goes straight to our support team rather than our assistant, because it involves
              your money or account security.
            </p>
          </div>
        )}

        {issueId && (
          <>
            <div className="space-y-1.5">
              <Label className="text-xs font-medium">
                Subject <span className="text-muted-foreground">(optional)</span>
              </Label>
              <Input
                value={subject}
                onChange={(e) => setSubject(e.target.value)}
                placeholder="A short summary"
                maxLength={120}
                className="h-11"
                data-testid="input-ticket-subject"
              />
            </div>

            <div className="space-y-1.5">
              <Label className="text-xs font-medium">What happened?</Label>
              <Textarea
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder="Tell us what you were doing and what went wrong. Include anything you think might help."
                rows={5}
                data-testid="input-ticket-description"
              />
              <p className="text-micro text-muted-foreground">
                {description.trim().length < 10
                  ? "A little more detail helps us resolve this faster."
                  : `${description.trim().length} characters`}
              </p>
            </div>

            <Button
              className="h-11 w-full font-semibold"
              disabled={!canSubmit}
              onClick={() => create.mutate()}
              data-testid="btn-submit-ticket"
            >
              {create.isPending ? (
                <>
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" /> Creating ticket…
                </>
              ) : (
                "Submit report"
              )}
            </Button>
            <p className="text-center text-micro text-muted-foreground">
              Never share your PIN, password or one-time codes. PulsePay staff will never ask for them.
            </p>
          </>
        )}
      </div>
    </div>
  );
}
