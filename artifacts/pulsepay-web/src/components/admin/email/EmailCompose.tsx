/**
 * Compose — write one email, choose an audience, preview, test, then send.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## The three guards, and why each is here
 *
 * 1. **The consent implication is shown INLINE, next to the category.** Not in a tooltip and not in
 *    documentation. The composer is the last point at which somebody can notice they are about to mail
 *    people who opted out of something else, and "this ignores opt-outs" is the sentence that stops
 *    that mistake. The text comes from the SERVER (`consentNote`), so it cannot drift from what the
 *    sender actually does — a UI that promises one rule while the sender applies another is worse than
 *    no warning, because an operator acted on it.
 *
 * 2. **You must have previewed THIS draft.** `previewedKey` records the draft the preview belongs to,
 *    so changing the category after previewing disables Send. Without it an operator can preview
 *    `newsletter` (6,000 recipients), switch to `service_announcements` (48,000, opt-outs ignored) and
 *    send with the button still lit. This is copied deliberately from `EmailBroadcastPanel`, which
 *    documents the same reasoning.
 *
 * 3. **Send is behind an explicit confirmation naming the number and the category.** Email cannot be
 *    recalled and a mistake stays in the inbox permanently.
 *
 * ## Idempotency
 *
 * The `idempotencyKey` is derived from the composed content, so a double-clicked Send resubmits the
 * SAME key and the server returns the existing campaign instead of mailing everybody twice. It is
 * computed here rather than server-side because only the client knows that two requests are the same
 * user action rather than two deliberate sends of identical text.
 */
import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/hooks/use-toast";
import { apiRequest } from "@/lib/queryClient";
import { toUserMessage } from "@/lib/errors";
import { AlertTriangle, Eye, Lock, Mail, Send, ShieldCheck, Users } from "lucide-react";
import { EmailListState, InlineSpinner, StatBlock } from "./ListState";

const SUBJECT_MAX = 200;
const BODY_MAX = 20_000;

interface CategoryRow {
  category: string;
  label: string;
  consentNote: string;
  optional: boolean;
}

interface AudienceBreakdown {
  noVerifiedAddress: number;
  suppressed: { total: number; bounce: number; complaint: number; unsubscribe: number; manual: number };
  optedOut: number;
  ineligibleAccount: number;
}

interface PreviewResponse {
  html: string;
  categoryLabel: string;
  audience: {
    category: string;
    matched: number;
    recipientCount: number;
    breakdown: AudienceBreakdown;
  };
}

interface ProviderStatus {
  configured: boolean;
  problem: string | null;
  provider: { name: string; canSend: boolean; reportsDeliveryEvents: boolean } | null;
  sesEventsConfigured: boolean;
}

/**
 * A stable key for a draft.
 *
 * FNV-1a over the composed content. Not a crypto hash: the only property needed is that the same draft
 * yields the same key, and reaching for SHA-256 would imply this value is security-relevant.
 */
function draftFingerprint(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(36);
}

export function EmailCompose() {
  const { toast } = useToast();
  const queryClient = useQueryClient();

  const [category, setCategory] = useState("");
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const [testTo, setTestTo] = useState("");
  const [preview, setPreview] = useState<PreviewResponse | null>(null);
  const [confirming, setConfirming] = useState(false);

  const categoriesQuery = useQuery<{ categories: CategoryRow[] }>({
    queryKey: ["/api/admin/email/categories"],
    queryFn: async () => (await apiRequest("GET", "/api/admin/email/categories")).json(),
  });

  const providerQuery = useQuery<ProviderStatus>({
    queryKey: ["/api/admin/email/provider"],
    queryFn: async () => (await apiRequest("GET", "/api/admin/email/provider")).json(),
  });

  const categories = categoriesQuery.data?.categories ?? [];
  const selected = categories.find((c) => c.category === category) ?? null;

  const draftKey = useMemo(
    () => draftFingerprint(JSON.stringify({ category, subject: subject.trim(), body })),
    [category, subject, body],
  );
  const [previewedKey, setPreviewedKey] = useState<string | null>(null);
  const previewIsCurrent = preview !== null && previewedKey === draftKey;

  const payload = () => ({ category, subject, body });

  const previewMutation = useMutation({
    mutationFn: async (): Promise<PreviewResponse> =>
      (await apiRequest("POST", "/api/admin/email/campaigns/preview", payload())).json(),
    onSuccess: (data) => {
      setPreview(data);
      setPreviewedKey(draftKey);
    },
    onError: (e) =>
      toast({ title: "Preview failed", description: toUserMessage(e), variant: "destructive" }),
  });

  const testMutation = useMutation({
    mutationFn: async () =>
      (await apiRequest("POST", "/api/admin/email/campaigns/test", { ...payload(), to: testTo })).json(),
    onSuccess: (data: any) =>
      /*
       * The server distinguishes queued from duplicate and this reports whichever happened. Saying
       * "sent" for a duplicate would leave an operator waiting for an email that is never coming and
       * concluding the mailer is broken.
       */
      toast({
        title: data?.duplicate ? "Already queued" : "Test queued",
        description: data?.message ?? `Test queued to ${testTo}.`,
      }),
    onError: (e) =>
      toast({ title: "Test failed", description: toUserMessage(e), variant: "destructive" }),
  });

  const sendMutation = useMutation({
    mutationFn: async () =>
      (
        await apiRequest("POST", "/api/admin/email/campaigns", {
          ...payload(),
          // Derived from the content: a double-click resubmits the same key and mails nobody twice.
          idempotencyKey: `campaign:${draftKey}`,
        })
      ).json(),
    onSuccess: (data: any) => {
      setConfirming(false);
      if (data?.deduplicated) {
        toast({
          title: "Already sent",
          description:
            "A campaign with identical content already exists, so nothing was sent again. Change the text to send a new one.",
        });
        return;
      }
      toast({
        title: "Campaign queued",
        description: `${data.enqueued} of ${data.recipientCount} recipients queued. Paced delivery, about ${data.estimatedMinutes} minute(s).`,
      });
      setCategory("");
      setSubject("");
      setBody("");
      setPreview(null);
      setPreviewedKey(null);
      void queryClient.invalidateQueries({ queryKey: ["/api/admin/email/campaigns"] });
    },
    onError: (e) => {
      setConfirming(false);
      toast({ title: "Campaign not sent", description: toUserMessage(e), variant: "destructive" });
    },
  });

  const draftUsable = !!category && subject.trim().length > 0 && body.trim().length > 0;
  const provider = providerQuery.data;

  return (
    <div className="space-y-6">
      {/*
       * The provider banner. Shown BEFORE the form, because composing a campaign against a mailer that
       * cannot send is wasted work, and the specific gap is named so an operator knows which variable
       * is missing rather than checking all of them.
       */}
      {provider && (!provider.configured || !provider.provider?.canSend) && (
        <div className="flex items-start gap-3 rounded-xl border border-destructive/40 bg-destructive/5 p-4">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-destructive" aria-hidden />
          <div className="text-sm">
            <p className="font-medium text-admin-content-foreground">Email cannot be sent right now.</p>
            <p className="mt-1 text-xs text-admin-muted-foreground">
              {provider.problem ??
                `Provider "${provider.provider?.name}" has no send credentials configured.`}
            </p>
          </div>
        </div>
      )}

      {provider?.provider?.name === "ses" && !provider.sesEventsConfigured && (
        <div className="flex items-start gap-3 rounded-xl border border-amber-500/40 bg-amber-500/5 p-4">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-500" aria-hidden />
          <div className="text-sm">
            <p className="font-medium text-admin-content-foreground">
              Bounces and complaints are not being recorded.
            </p>
            <p className="mt-1 text-xs text-admin-muted-foreground">
              SES is sending, but <code>SES_SNS_TOPIC_ARN</code> is not set, so no bounce or complaint
              reaches the suppression list. Dead addresses will keep being mailed and the sending
              reputation will degrade — which eventually delays OTPs and debit alerts for everyone.
            </p>
          </div>
        </div>
      )}

      <div className="overflow-hidden rounded-2xl border border-border/60 bg-card shadow-e1">
        <header className="flex items-center gap-2 border-b border-border/60 px-5 py-4">
          <Mail className="h-4 w-4 text-admin-muted-foreground" aria-hidden />
          <h2 className="text-sm font-semibold text-admin-content-foreground">Compose</h2>
        </header>

        <div className="space-y-5 p-5">
          {/* ── Category ──────────────────────────────────────────────────── */}
          <div className="space-y-2">
            <Label htmlFor="email-category">Category</Label>
            <EmailListState
              isLoading={categoriesQuery.isLoading}
              error={categoriesQuery.error}
              isEmpty={!categoriesQuery.isLoading && categories.length === 0}
              noun="categories"
              emptyHint="The server returned no email categories, which should not happen. Check the API."
              skeletonRows={1}
              onRetry={() => void categoriesQuery.refetch()}
            >
              <select
                id="email-category"
                value={category}
                onChange={(e) => {
                  setCategory(e.target.value);
                  /*
                   * The preview is cleared, not kept. A stale preview beside a new category is how an
                   * operator reads one audience's number and sends to another's.
                   */
                  setPreview(null);
                  setPreviewedKey(null);
                }}
                className="w-full rounded-lg border border-border bg-background px-3 py-2 text-sm text-admin-content-foreground"
                data-testid="email-category-select"
              >
                <option value="">Choose a category…</option>
                <optgroup label="Optional — customers can unsubscribe">
                  {categories
                    .filter((c) => c.optional)
                    .map((c) => (
                      <option key={c.category} value={c.category}>
                        {c.label}
                      </option>
                    ))}
                </optgroup>
                <optgroup label="Contractual — cannot be unsubscribed from">
                  {categories
                    .filter((c) => !c.optional)
                    .map((c) => (
                      <option key={c.category} value={c.category}>
                        {c.label}
                      </option>
                    ))}
                </optgroup>
              </select>
            </EmailListState>

            {/*
             * The consent implication, inline and from the server. A contractual category gets a lock
             * and a different colour, because "every customer receives this, including people who
             * unsubscribed" is the single most consequential thing on this screen.
             */}
            {selected && (
              <p
                className={`flex items-start gap-2 rounded-lg px-3 py-2 text-xs ${
                  selected.optional
                    ? "bg-admin-muted/50 text-admin-muted-foreground"
                    : "bg-amber-500/10 text-amber-600 dark:text-amber-400"
                }`}
                data-testid="email-consent-note"
              >
                {selected.optional ? (
                  <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
                ) : (
                  <Lock className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
                )}
                <span>{selected.consentNote}</span>
              </p>
            )}
          </div>

          {/* ── Subject ───────────────────────────────────────────────────── */}
          <div className="space-y-2">
            <div className="flex items-baseline justify-between">
              <Label htmlFor="email-subject">Subject</Label>
              <span className="text-[11px] tabular-nums text-admin-muted-foreground">
                {subject.length}/{SUBJECT_MAX}
              </span>
            </div>
            <Input
              id="email-subject"
              value={subject}
              maxLength={SUBJECT_MAX}
              onChange={(e) => setSubject(e.target.value)}
              placeholder="What is this email about?"
              data-testid="email-subject-input"
            />
          </div>

          {/* ── Body ──────────────────────────────────────────────────────── */}
          <div className="space-y-2">
            <div className="flex items-baseline justify-between">
              <Label htmlFor="email-body">Message</Label>
              <span className="text-[11px] tabular-nums text-admin-muted-foreground">
                {body.length}/{BODY_MAX}
              </span>
            </div>
            <Textarea
              id="email-body"
              value={body}
              maxLength={BODY_MAX}
              onChange={(e) => setBody(e.target.value)}
              rows={10}
              placeholder="Plain text. The server renders it and escapes any markup."
              data-testid="email-body-input"
            />
            <p className="text-xs text-admin-muted-foreground">
              Plain text only. Write any web address out as text rather than a link — PulsePay emails
              carry no links into the product, because a customer trained to click one is a customer
              trained to click a forged one.
            </p>
          </div>

          {/* ── Preview ───────────────────────────────────────────────────── */}
          <div className="flex flex-wrap items-center gap-2 border-t border-border/60 pt-4">
            <Button
              variant="outline"
              onClick={() => previewMutation.mutate()}
              disabled={!draftUsable || previewMutation.isPending}
              data-testid="email-preview-button"
            >
              {previewMutation.isPending ? (
                <InlineSpinner label="Resolving audience…" />
              ) : (
                <>
                  <Eye className="mr-2 h-3.5 w-3.5" aria-hidden />
                  Preview and count
                </>
              )}
            </Button>

            <div className="flex items-center gap-2">
              <Input
                value={testTo}
                onChange={(e) => setTestTo(e.target.value)}
                placeholder="you@pulsepay.com.ng"
                className="w-56"
                data-testid="email-test-input"
              />
              <Button
                variant="outline"
                onClick={() => testMutation.mutate()}
                disabled={!draftUsable || !testTo.includes("@") || testMutation.isPending}
                data-testid="email-test-button"
              >
                {testMutation.isPending ? <InlineSpinner label="Queueing…" /> : "Send test"}
              </Button>
            </div>
          </div>

          <p className="text-xs text-admin-muted-foreground">
            A test goes through the identical pipeline — same queue, same worker, same provider — so it
            proves the template, the sending domain and the From address all work.
          </p>

          {preview && (
            <div className="space-y-4 rounded-xl border border-border/60 bg-admin-muted/30 p-4">
              <div className="grid gap-3 sm:grid-cols-3">
                <StatBlock
                  label="Will receive"
                  value={preview.audience.recipientCount.toLocaleString("en-NG")}
                  tone="good"
                  hint={preview.categoryLabel}
                />
                <StatBlock
                  label="Opted out"
                  value={preview.audience.breakdown.optedOut.toLocaleString("en-NG")}
                  tone={preview.audience.breakdown.optedOut > 0 ? "warn" : "neutral"}
                  hint="Excluded by their own choice"
                />
                <StatBlock
                  label="Cannot be reached"
                  value={(
                    preview.audience.breakdown.suppressed.total +
                    preview.audience.breakdown.noVerifiedAddress
                  ).toLocaleString("en-NG")}
                  tone={
                    preview.audience.breakdown.suppressed.total > 0 ? "bad" : "neutral"
                  }
                  hint="Suppressed, or no verified address"
                />
              </div>

              <div>
                <p className="mb-2 text-[11px] uppercase tracking-wide text-admin-muted-foreground">
                  Preview
                </p>
                {/*
                 * The rendered email in an iframe with a sandbox attribute.
                 *
                 * `srcDoc` in a sandboxed frame rather than `dangerouslySetInnerHTML`: the body is
                 * escaped by the server, but rendering it into the admin DOM would mean any future
                 * escaping bug becomes script execution INSIDE an authenticated admin session. A
                 * sandboxed frame with no `allow-scripts` cannot execute anything at all, so the
                 * preview is safe regardless of what the server did.
                 */}
                <iframe
                  title="Email preview"
                  sandbox=""
                  srcDoc={preview.html}
                  className="h-96 w-full rounded-lg border border-border bg-white"
                  data-testid="email-preview-frame"
                />
              </div>
            </div>
          )}

          {/* ── Send ──────────────────────────────────────────────────────── */}
          <div className="border-t border-border/60 pt-4">
            {!confirming ? (
              <div className="space-y-2">
                <Button
                  onClick={() => setConfirming(true)}
                  disabled={!draftUsable || !previewIsCurrent || !provider?.provider?.canSend}
                  data-testid="email-send-button"
                >
                  <Send className="mr-2 h-3.5 w-3.5" aria-hidden />
                  Send campaign
                </Button>
                {draftUsable && !previewIsCurrent && (
                  <p className="text-xs text-amber-600 dark:text-amber-400">
                    {preview
                      ? "The draft has changed since you previewed it. Preview again before sending."
                      : "Preview the campaign before sending it."}
                  </p>
                )}
              </div>
            ) : (
              <div className="space-y-3 rounded-xl border border-amber-500/40 bg-amber-500/5 p-4">
                <div className="flex items-start gap-2">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-500" aria-hidden />
                  <div className="text-sm">
                    <p className="font-medium text-admin-content-foreground">
                      Send to {preview?.audience.recipientCount.toLocaleString("en-NG")} customers?
                    </p>
                    <p className="mt-1 text-xs text-admin-muted-foreground">
                      Category: {preview?.categoryLabel}. This cannot be recalled — an email that has
                      arrived stays in the inbox.
                      {selected && !selected.optional && (
                        <>
                          {" "}
                          This is a contractual category, so customers who unsubscribed from
                          announcements will still receive it.
                        </>
                      )}
                    </p>
                  </div>
                </div>
                <div className="flex gap-2">
                  <Button
                    onClick={() => sendMutation.mutate()}
                    disabled={sendMutation.isPending}
                    data-testid="email-send-confirm"
                  >
                    {sendMutation.isPending ? <InlineSpinner label="Queueing…" /> : "Yes, send it"}
                  </Button>
                  <Button variant="ghost" onClick={() => setConfirming(false)}>
                    Cancel
                  </Button>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      <div className="flex items-start gap-2 text-xs text-admin-muted-foreground">
        <Users className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
        <span>
          Consent and suppression are checked again for every recipient at the moment the email is
          actually sent, not just when the audience was counted. A customer who unsubscribes while the
          campaign is going out will not receive it.
        </span>
      </div>
    </div>
  );
}
