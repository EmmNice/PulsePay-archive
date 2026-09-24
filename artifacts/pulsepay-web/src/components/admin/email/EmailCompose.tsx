import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/hooks/use-toast";
import { apiRequest } from "@/lib/queryClient";
import { toUserMessage } from "@/lib/errors";
import { AlertTriangle, Eye, Lock, Send, ShieldCheck } from "lucide-react";
import { EmailListState, InlineSpinner, StatBlock, StepCard } from "./ListState";

const SUBJECT_MAX = 200;
const BODY_MAX = 20_000;

const TEMPLATE_SENTINEL = "Write your message here.";

const STARTER_BODY = `Hi {{first_name}},

${TEMPLATE_SENTINEL}

Thanks,
The PulsePay team`;

interface CategoryRow {
  category: string;
  label: string;
  description: string;
  consentNote: string;
  optional: boolean;
}

interface MergeTagRow {
  tag: string;
  fallback: string | null;
  sample: string;
}

interface AudienceBreakdown {
  noVerifiedAddress: number;
  suppressed: { total: number; bounce: number; complaint: number; unsubscribe: number; manual: number };
  optedOut: number;
  suspendedAccount: number;
  closedAccount: number;
}

interface PreviewResponse {
  html: string;
  subject: string;
  categoryLabel: string;
  categoryDescription: string;
  usesMergeTags: boolean;
  sampleValues: { firstName?: string | null; lastName?: string | null; email?: string | null } | null;
  audience: { category: string; matched: number; recipientCount: number; breakdown: AudienceBreakdown };
}

interface ProviderStatus {
  configured: boolean;
  problem: string | null;
  provider: { name: string; canSend: boolean } | null;
  sesEventsConfigured: boolean;
}

function fingerprint(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(36);
}

export function EmailCompose({ initialCategory }: { initialCategory?: string } = {}) {
  const { toast } = useToast();
  const queryClient = useQueryClient();

  const [category, setCategory] = useState(initialCategory ?? "");
  const [subject, setSubject] = useState("");
  const [preheader, setPreheader] = useState("");
  const [body, setBody] = useState(STARTER_BODY);
  const [testTo, setTestTo] = useState("");
  const [preview, setPreview] = useState<PreviewResponse | null>(null);
  const [previewedKey, setPreviewedKey] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const bodyRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    if (initialCategory) setCategory(initialCategory);
  }, [initialCategory]);

  const metaQuery = useQuery<{
    categories: CategoryRow[];
    mergeTags: MergeTagRow[];
    limits: { preheaderMax: number };
  }>({
    queryKey: ["/api/admin/email/categories"],
    queryFn: async () => (await apiRequest("GET", "/api/admin/email/categories")).json(),
  });

  const providerQuery = useQuery<ProviderStatus>({
    queryKey: ["/api/admin/email/provider"],
    queryFn: async () => (await apiRequest("GET", "/api/admin/email/provider")).json(),
  });

  const categories = metaQuery.data?.categories ?? [];
  const mergeTags = metaQuery.data?.mergeTags ?? [];
  const preheaderMax = metaQuery.data?.limits?.preheaderMax ?? 140;
  const selected = categories.find((c) => c.category === category) ?? null;

  const draftKey = useMemo(
    () => fingerprint(JSON.stringify({ category, subject: subject.trim(), preheader, body })),
    [category, subject, preheader, body],
  );
  const previewIsCurrent = preview !== null && previewedKey === draftKey;

  const payload = () => ({ category, subject, preheader: preheader.trim() || null, body });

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
      toast({
        title: data?.duplicate ? "Already queued" : "Test queued",
        description: data?.message ?? `Test queued to ${testTo}.`,
      }),
    onError: (e) => toast({ title: "Test failed", description: toUserMessage(e), variant: "destructive" }),
  });

  const sendMutation = useMutation({
    mutationFn: async () =>
      (
        await apiRequest("POST", "/api/admin/email/campaigns", {
          ...payload(),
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
      setPreheader("");
      setBody(STARTER_BODY);
      setPreview(null);
      setPreviewedKey(null);
      void queryClient.invalidateQueries({ queryKey: ["/api/admin/email/campaigns"] });
    },
    onError: (e) => {
      setConfirming(false);
      toast({ title: "Campaign not sent", description: toUserMessage(e), variant: "destructive" });
    },
  });

  const insertTag = (tag: string) => {
    const el = bodyRef.current;
    if (!el) {
      setBody((b) => `${b}${tag}`);
      return;
    }
    const start = el.selectionStart ?? body.length;
    const end = el.selectionEnd ?? body.length;
    const next = `${body.slice(0, start)}${tag}${body.slice(end)}`;
    setBody(next);
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(start + tag.length, start + tag.length);
    });
  };

  const templateUntouched = body.includes(TEMPLATE_SENTINEL);
  const draftUsable =
    !!category && subject.trim().length > 0 && body.trim().length > 0 && !templateUntouched;
  const provider = providerQuery.data;
  const canSend = draftUsable && previewIsCurrent && provider?.provider?.canSend === true;

  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-lg font-semibold text-admin-content-foreground">Compose email</h1>
        <p className="mt-1 max-w-2xl text-sm text-admin-muted-foreground">
          Write in plain text. Branding, layout, the footer and the unsubscribe link are added
          automatically — you never need to write HTML.
        </p>
      </div>

      {provider && (!provider.configured || !provider.provider?.canSend) && (
        <div className="flex items-start gap-3 rounded-xl border border-destructive/40 bg-destructive/5 p-4">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-destructive" aria-hidden />
          <div className="text-sm">
            <p className="font-medium text-admin-content-foreground">Email cannot be sent right now.</p>
            <p className="mt-1 text-xs text-admin-muted-foreground">
              {provider.problem ?? `Provider "${provider.provider?.name}" has no send credentials.`}
            </p>
          </div>
        </div>
      )}

      {provider?.provider?.name === "ses" && !provider.sesEventsConfigured && (
        <div className="flex items-start gap-3 rounded-xl border border-warning/40 bg-warning/5 p-4">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden />
          <div className="text-sm">
            <p className="font-medium text-admin-content-foreground">
              Bounces and complaints are not being recorded.
            </p>
            <p className="mt-1 text-xs text-admin-muted-foreground">
              SES is sending, but <code>SES_SNS_TOPIC_ARN</code> is unset, so no bounce reaches the
              suppression list. Dead addresses keep being mailed and deliverability degrades — which
              eventually delays OTPs and debit alerts for everyone.
            </p>
          </div>
        </div>
      )}

      {}
      <StepCard
        step={1}
        title="Audience"
        hint="The category decides who is eligible, and whether an unsubscribe link is added."
        complete={!!category}
      >
        <EmailListState
          isLoading={metaQuery.isLoading}
          error={metaQuery.error}
          isEmpty={!metaQuery.isLoading && categories.length === 0}
          noun="categories"
          emptyHint="The server returned no email categories, which should not happen."
          skeletonRows={1}
          onRetry={() => void metaQuery.refetch()}
        >
          <select
            aria-label="Category"
            value={category}
            onChange={(e) => {
              setCategory(e.target.value);
              setPreview(null);
              setPreviewedKey(null);
            }}
            className="w-full rounded-lg border border-border bg-background px-3 py-2 text-sm text-admin-content-foreground"
            data-testid="email-category-select"
          >
            <option value="">Choose a category…</option>
            <optgroup label="Optional — recipients can unsubscribe">
              {categories
                .filter((c) => c.optional)
                .map((c) => (
                  <option key={c.category} value={c.category}>
                    {c.label}
                  </option>
                ))}
            </optgroup>
            <optgroup label="Always sent — no unsubscribe link">
              {categories
                .filter((c) => !c.optional)
                .map((c) => (
                  <option key={c.category} value={c.category}>
                    {c.label}
                  </option>
                ))}
            </optgroup>
          </select>

          {selected && (
            <>
              <p className="text-xs text-admin-muted-foreground">{selected.description}</p>
              <p
                className={`flex items-start gap-2 rounded-lg px-3 py-2 text-xs ${
                  selected.optional
                    ? "bg-admin-muted/50 text-admin-muted-foreground"
                    : "bg-warning/10 text-warning"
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
            </>
          )}
        </EmailListState>
      </StepCard>

      {}
      <StepCard step={2} title="Subject" complete={subject.trim().length > 0}>
        <div className="space-y-1.5">
          <div className="flex items-baseline justify-between">
            <Label htmlFor="email-subject" className="text-xs">
              Subject
            </Label>
            <span className="text-caption tabular-nums text-admin-muted-foreground">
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

        <div className="space-y-1.5">
          <div className="flex items-baseline justify-between">
            <Label htmlFor="email-preheader" className="text-xs">
              Preview line (optional)
            </Label>
            <span className="text-caption tabular-nums text-admin-muted-foreground">
              {preheader.length}/{preheaderMax}
            </span>
          </div>
          <Input
            id="email-preheader"
            value={preheader}
            maxLength={preheaderMax}
            onChange={(e) => setPreheader(e.target.value)}
            placeholder="The grey text shown after the subject in an inbox list"
            data-testid="email-preheader-input"
          />
          <p className="text-caption text-admin-muted-foreground">
            Leave it blank and the mail client shows the start of your message instead — which, if your
            message opens with a greeting, means the preview reads “Hi Ada,”.
          </p>
        </div>
      </StepCard>

      {}
      <StepCard
        step={3}
        title="Message"
        hint="Plain text. Leave a blank line between paragraphs."
        complete={body.trim().length > 0 && !templateUntouched}
      >
        <div className="flex items-baseline justify-between">
          <Label htmlFor="email-body" className="text-xs">
            Body
          </Label>
          <span className="text-caption tabular-nums text-admin-muted-foreground">
            {body.length}/{BODY_MAX}
          </span>
        </div>
        <Textarea
          id="email-body"
          ref={bodyRef}
          value={body}
          maxLength={BODY_MAX}
          onChange={(e) => setBody(e.target.value)}
          rows={12}
          className="font-mono text-label"
          data-testid="email-body-input"
        />

        {mergeTags.length > 0 && (
          <div className="space-y-2">
            <p className="text-caption text-admin-muted-foreground">
              Insert a recipient's details — click to append:
            </p>
            <div className="flex flex-wrap gap-2">
              {mergeTags.map((t) => (
                <button
                  key={t.tag}
                  type="button"
                  onClick={() => insertTag(t.tag)}
                  className="rounded-lg border border-border/60 bg-admin-muted/50 px-2.5 py-1 font-mono text-caption text-admin-content-foreground transition-colors hover:bg-admin-muted"
                  data-testid={`email-merge-tag-${t.tag.replace(/[^a-z_]/g, "")}`}
                >
                  {t.tag}
                </button>
              ))}
            </div>
            {}
            <p className="text-caption text-admin-muted-foreground">
              If a recipient has no name, <code className="font-mono">{"{{first_name}}"}</code> becomes
              “there”, so the greeting still reads properly.
            </p>
          </div>
        )}

        {templateUntouched && (
          <p className="rounded-lg bg-warning/10 px-3 py-2 text-xs text-warning">
            This is still the starter template. Replace “{TEMPLATE_SENTINEL}” before sending.
          </p>
        )}

        <p className="text-caption text-admin-muted-foreground">
          Write any web address as plain text rather than a link — PulsePay emails carry no links into
          the product, because a customer trained to click one is a customer trained to click a forged
          one.
        </p>
      </StepCard>

      {}
      <StepCard step={4} title="Check it" complete={previewIsCurrent}>
        <div className="flex flex-wrap gap-2">
          <Button
            onClick={() => previewMutation.mutate()}
            disabled={!draftUsable || previewMutation.isPending}
            data-testid="email-preview-button"
          >
            {previewMutation.isPending ? (
              <InlineSpinner label="Resolving audience…" />
            ) : (
              <>
                <Eye className="mr-2 h-3.5 w-3.5" aria-hidden />
                Preview
              </>
            )}
          </Button>
          <div className="flex flex-1 flex-wrap items-center gap-2 sm:flex-nowrap">
            <Input
              value={testTo}
              onChange={(e) => setTestTo(e.target.value)}
              placeholder="you@pulsepay.com.ng"
              className="min-w-0 flex-1"
              data-testid="email-test-input"
            />
            <Button
              variant="outline"
              onClick={() => testMutation.mutate()}
              disabled={!draftUsable || !testTo.includes("@") || testMutation.isPending}
              data-testid="email-test-button"
            >
              {testMutation.isPending ? <InlineSpinner label="Queueing…" /> : "Send a test to me"}
            </Button>
          </div>
        </div>
        <p className="text-caption text-admin-muted-foreground">
          A test goes through the identical pipeline — same queue, same worker, same provider — so it
          proves the template, the sending domain and the From address all work.
        </p>
      </StepCard>

      {}
      <StepCard step={5} title="Send" hint="Preview it first. Once sent, it cannot be recalled.">
        {!confirming ? (
          <div className="space-y-2">
            <Button
              onClick={() => setConfirming(true)}
              disabled={!canSend}
              className="bg-success text-white hover:bg-success/90"
              data-testid="email-send-button"
            >
              <Send className="mr-2 h-3.5 w-3.5" aria-hidden />
              {previewIsCurrent && preview
                ? `Send to ${preview.audience.recipientCount.toLocaleString("en-NG")} recipients`
                : "Send to … recipients"}
            </Button>
            {draftUsable && !previewIsCurrent && (
              <p className="text-xs text-warning">
                {preview
                  ? "The draft has changed since you previewed it. Preview again before sending."
                  : "Preview the campaign before sending it."}
              </p>
            )}
          </div>
        ) : (
          <div className="space-y-3 rounded-xl border border-warning/40 bg-warning/5 p-4">
            <div className="flex items-start gap-2">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden />
              <div className="text-sm">
                <p className="font-medium text-admin-content-foreground">
                  Send to {preview?.audience.recipientCount.toLocaleString("en-NG")} customers?
                </p>
                <p className="mt-1 text-xs text-admin-muted-foreground">
                  Category: {preview?.categoryLabel}. This cannot be recalled.
                  {selected && !selected.optional && (
                    <> Customers who unsubscribed from announcements will still receive it.</>
                  )}
                </p>
              </div>
            </div>
            <div className="flex gap-2">
              <Button
                onClick={() => sendMutation.mutate()}
                disabled={sendMutation.isPending}
                className="bg-success text-white hover:bg-success/90"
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
      </StepCard>

      {}
      <section className="overflow-hidden rounded-2xl border border-border/60 bg-card shadow-e1">
        <header className="border-b border-border/60 px-4 py-3 sm:px-5">
          <h3 className="text-sm font-semibold text-admin-content-foreground">Preview</h3>
        </header>
        <div className="p-4 sm:p-5">
          {!preview ? (
            <div className="rounded-xl border border-dashed border-border/60 p-8 text-center">
              <Eye className="mx-auto mb-3 h-6 w-6 text-admin-muted-foreground" aria-hidden />
              <p className="mx-auto max-w-md text-sm text-admin-muted-foreground">
                Choose a category, write your message, then press Preview to see exactly what a
                recipient receives.
              </p>
            </div>
          ) : (
            <div className="space-y-4">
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
                  tone={preview.audience.breakdown.suppressed.total > 0 ? "bad" : "neutral"}
                  hint="Suppressed, or no verified address"
                />
              </div>

              <div className="rounded-lg bg-admin-muted/40 px-3 py-2">
                <p className="text-overline text-admin-muted-foreground">
                  Subject as sent
                </p>
                <p className="mt-0.5 text-sm text-admin-content-foreground">{preview.subject}</p>
              </div>

              {preview.usesMergeTags && preview.sampleValues && (
                <p className="rounded-lg bg-admin-muted/40 px-3 py-2 text-caption text-admin-muted-foreground">
                  Rendered with stand-in details ({preview.sampleValues.firstName}{" "}
                  {preview.sampleValues.lastName}, {preview.sampleValues.email}) — not a real customer.
                  Each recipient sees their own.
                </p>
              )}

              {}
              <iframe
                title="Email preview"
                sandbox=""
                srcDoc={preview.html}
                className="h-[28rem] w-full rounded-lg border border-border bg-white"
                data-testid="email-preview-frame"
              />
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
