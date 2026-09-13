import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/hooks/use-toast";
import { apiRequest } from "@/lib/queryClient";
import { toUserMessage } from "@/lib/errors";
import { AlertTriangle, Eye, Loader2, Mail, Send, Users } from "lucide-react";

/**
 * Email Broadcast — compose an announcement and send it to a chosen audience.
 *
 * ## The three things the layout is arranged around
 *
 * 1. **Preview before send is not optional.** The Send button is disabled until a preview has been
 *    taken for the CURRENT draft, and editing anything invalidates it. `audience.ts` states the
 *    principle for the push composer — "An audience nobody previewed is an audience nobody
 *    checked" — and email is worse, because a mistake reaches an inbox and stays there.
 *
 * 2. **The skipped count is shown next to the recipient count, never folded into it.** A filter
 *    that matches 4,000 customers and can mail 90 is almost always a mistake in the filter, and it
 *    is invisible if one total is displayed. The server returns them separately for this reason.
 *
 * 3. **Send asks for confirmation with the numbers in it.** The endpoint answers 428 without
 *    `confirm: true`; this panel does not paper over that with a hidden flag, it shows a dialog
 *    naming the recipient count and the audience so the operator confirms the thing they are
 *    actually doing.
 *
 * ## Why the body is plain text
 *
 * The server escapes it (`broadcastBodyToHtml`). A rich editor here would produce HTML that the
 * server would then render as visible angle brackets, which reads as a bug — so the input is a
 * textarea and the panel says what formatting is available. A typed URL is deliberately rendered as
 * text rather than a link: the email link policy refuses product links, because a customer trained
 * to click one in a PulsePay email is trained to click a forged one.
 */

interface AudienceDraft {
  kycTiers: number[];
  minBalance: string;
  maxBalance: string;
  usdCard: "" | "with" | "without";
}

interface PreviewResponse {
  ok: boolean;
  html: string;
  recipientCount: number;
  skippedCount: number;
  audienceDescription: string;
  scope: string;
}

interface BroadcastRow {
  id: number;
  subject: string;
  bodyText: string;
  audienceDescription: string;
  status: string;
  recipientCount: number;
  queuedCount: number;
  skippedOptOutCount: number;
  createdByEmail: string | null;
  createdAt: string;
}

const EMPTY_AUDIENCE: AudienceDraft = {
  kycTiers: [],
  minBalance: "",
  maxBalance: "",
  usdCard: "",
};

/**
 * What each KYC tier is called.
 *
 * The chips were bare digits — `0 1 2 3` — which is the whole reason the operator had to ask what
 * tier 3 meant. A number is not a name, and an audience filter nobody can read is one that gets set
 * wrongly.
 *
 * Mirrors `TIER_NAMES` in `artifacts/api-server/src/ai/prompts/general.ts`, which is the customer-
 * facing wording Fin uses. It is duplicated because the web app cannot import from the API server,
 * and `emailBroadcastAudience.test.ts` asserts the two agree — a name shown to an operator that
 * differs from the one shown to a customer is worse than a digit.
 *
 * These are the four KYC TIERS, which is what this audience selector segments on. "Ultimate" is
 * deliberately NOT one of them: it is a compliance-approved LIMITS grant that sits on top of Tier 3
 * (see `ACCOUNT_UPGRADE_LABEL` in `api-server/src/limits.ts`), not a KYC tier a customer verifies
 * into. A granted customer is still Tier 3 here, and segmenting a broadcast by "has the Ultimate
 * grant" would need its own audience filter keyed on `premium_vip_*`, not a fifth row in this table.
 * (An earlier version of this note claimed no "Ultimate" existed anywhere; it does now, as a grant.)
 */
const TIER_LABELS: Record<number, string> = {
  0: "Basic",
  1: "Standard",
  2: "Pro",
  3: "Premium",
};

/**
 * Is this draft targeting everybody?
 *
 * Derived, never stored. A separate `allCustomers` boolean would be a second source of truth for a
 * fact the filters already express, free to say "everyone" while a tier chip was selected — and the
 * SERVER decides the audience from the filters, so the flag would be the one that was wrong.
 */
function isAllCustomers(a: AudienceDraft): boolean {
  return a.kycTiers.length === 0 && a.minBalance === "" && a.maxBalance === "" && a.usdCard === "";
}

const SUBJECT_MAX = 120;
const BODY_MAX = 5_000;

export function EmailBroadcastPanel() {
  const { toast } = useToast();
  const queryClient = useQueryClient();

  const [subject, setSubject] = useState("");
  const [bodyText, setBodyText] = useState("");
  const [audience, setAudience] = useState<AudienceDraft>(EMPTY_AUDIENCE);
  const [preview, setPreview] = useState<PreviewResponse | null>(null);
  const [confirming, setConfirming] = useState(false);

  /*
   * The draft the preview belongs to, as a string.
   *
   * Comparing this against the current draft is what makes "you must preview what you are about to
   * send" true rather than "you must have previewed something at some point". Without it an
   * operator could preview a narrow audience, widen the filter, and send to everybody with the
   * button still enabled — which is precisely the mistake the preview exists to prevent.
   */
  const draftKey = useMemo(
    () => JSON.stringify({ subject: subject.trim(), bodyText, audience }),
    [subject, bodyText, audience],
  );
  const [previewedKey, setPreviewedKey] = useState<string | null>(null);
  const previewIsCurrent = preview !== null && previewedKey === draftKey;

  const body = () => ({
    subject,
    bodyText,
    kycTiers: audience.kycTiers.length ? audience.kycTiers : undefined,
    minBalance: audience.minBalance === "" ? undefined : Number(audience.minBalance),
    maxBalance: audience.maxBalance === "" ? undefined : Number(audience.maxBalance),
    usdCard: audience.usdCard === "" ? undefined : audience.usdCard,
  });

  const { data: history = [], isLoading: historyLoading } = useQuery<BroadcastRow[]>({
    queryKey: ["/api/admin/email-broadcasts"],
    queryFn: async () => (await apiRequest("GET", "/api/admin/email-broadcasts")).json(),
  });

  const previewMutation = useMutation({
    mutationFn: async (): Promise<PreviewResponse> =>
      (await apiRequest("POST", "/api/admin/email-broadcasts/preview", body())).json(),
    onSuccess: (data) => {
      setPreview(data);
      setPreviewedKey(draftKey);
    },
    onError: (e) => toast({ title: "Preview failed", description: toUserMessage(e), variant: "destructive" }),
  });

  const testMutation = useMutation({
    mutationFn: async () => (await apiRequest("POST", "/api/admin/email-broadcasts/test", body())).json(),
    onSuccess: (data: any) =>
      toast({ title: "Test sent", description: `Check ${data?.sentTo ?? "your inbox"}.` }),
    onError: (e) => toast({ title: "Test send failed", description: toUserMessage(e), variant: "destructive" }),
  });

  const sendMutation = useMutation({
    mutationFn: async () =>
      (await apiRequest("POST", "/api/admin/email-broadcasts", { ...body(), confirm: true })).json(),
    onSuccess: (data: any) => {
      setConfirming(false);
      toast({
        title: "Broadcast queued",
        description:
          `${data.queuedCount} of ${data.recipientCount} recipients queued. ` +
          `Delivery is paced and should finish in about ${data.estimatedMinutes} minute(s).`,
      });
      setSubject("");
      setBodyText("");
      setAudience(EMPTY_AUDIENCE);
      setPreview(null);
      setPreviewedKey(null);
      void queryClient.invalidateQueries({ queryKey: ["/api/admin/email-broadcasts"] });
    },
    onError: (e) => {
      setConfirming(false);
      toast({ title: "Broadcast not sent", description: toUserMessage(e), variant: "destructive" });
    },
  });

  const toggleTier = (tier: number) =>
    setAudience((a) => ({
      ...a,
      kycTiers: a.kycTiers.includes(tier) ? a.kycTiers.filter((t) => t !== tier) : [...a.kycTiers, tier],
    }));

  const draftUsable = subject.trim().length > 0 && bodyText.trim().length > 0;

  return (
    <div className="space-y-6">
      <div className="bg-card border border-border/60 rounded-2xl overflow-hidden shadow-e1">
        <div className="p-5 border-b border-border/60">
          <h3 className="font-bold flex items-center gap-2">
            <Mail className="h-4 w-4" /> Compose Announcement
          </h3>
          <p className="text-xs text-muted-foreground mt-0.5">
            Goes to customers with a verified email address who have not opted out. Account and money
            alerts are never affected by an opt-out.
          </p>
        </div>

        <div className="p-5 space-y-5">
          <div>
            <Label htmlFor="broadcast-subject">Subject</Label>
            <Input
              id="broadcast-subject"
              value={subject}
              maxLength={SUBJECT_MAX}
              onChange={(e) => setSubject(e.target.value)}
              placeholder="PulsePay now supports…"
              data-testid="broadcast-subject"
            />
            <p className="text-micro text-muted-foreground mt-1">
              {subject.length}/{SUBJECT_MAX} · also used as the headline inside the email
            </p>
          </div>

          <div>
            <Label htmlFor="broadcast-body">Message</Label>
            <Textarea
              id="broadcast-body"
              value={bodyText}
              maxLength={BODY_MAX}
              rows={9}
              onChange={(e) => setBodyText(e.target.value)}
              placeholder={"Plain text. Leave a blank line between paragraphs."}
              data-testid="broadcast-body"
            />
            <p className="text-micro text-muted-foreground mt-1">
              {bodyText.length}/{BODY_MAX} · plain text only. A blank line starts a new paragraph.
              Links are not clickable in PulsePay emails — a web address will appear as plain text.
            </p>
          </div>

          {/* ── Audience ─────────────────────────────────────────────────────── */}
          <div className="border-t border-border/60 pt-5">
            <h4 className="text-micro font-bold text-muted-foreground uppercase flex items-center gap-1.5">
              <Users className="h-3.5 w-3.5" /> Audience
            </h4>
            {/*
              ── EVERYONE IS A BUTTON, NOT AN INSTRUCTION ────────────────────────
              
              This said "Leave everything blank to send to all customers." Accurate, and it made the
              commonest send the only one with no control: the operator had to know that absence
              means everybody, and the alternative reading — select all four tiers — is a DIFFERENT
              audience, because it excludes nobody only if the tier set happens to be exhaustive.
              Reported as wanting a button rather than picking every tier.
              
              So it is a real toggle, and the state is DERIVED from the filters rather than stored
              beside them. A stored flag could say "everyone" while a tier chip was lit, and the
              server decides the audience from the filters — so the flag would be the wrong one.
            */}
            <div className="flex flex-wrap items-center gap-2 mt-2 mb-3">
              <button
                type="button"
                onClick={() => setAudience(EMPTY_AUDIENCE)}
                aria-pressed={isAllCustomers(audience)}
                className={`h-9 px-4 rounded-lg border text-sm font-semibold transition-colors ${
                  isAllCustomers(audience)
                    ? "bg-primary-fill text-primary-foreground border-transparent"
                    : "bg-background border-input text-muted-foreground hover:text-foreground"
                }`}
                data-testid="broadcast-audience-all"
              >
                All customers
              </button>
              {/*
                The escape hatch is visible even when it is already inactive, so an operator who has
                narrowed the audience can widen it again in one click — the previous UI required
                clearing four separate controls and remembering which ones counted.
              */}
              {!isAllCustomers(audience) ? (
                <span className="text-micro text-muted-foreground">
                  Filtered below. Tap “All customers” to clear every filter.
                </span>
              ) : (
                <span className="text-micro text-muted-foreground">
                  Every customer who has not opted out of announcements.
                </span>
              )}
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
              <div>
                <Label>KYC tier</Label>
                {/*
                  Named, not numbered. `0 1 2 3` is why "does ultimate mean tier 3" had to be asked;
                  the number stays because the server filters on it and an operator reading a sent
                  broadcast's description will see digits there too.
                */}
                <div className="flex flex-wrap gap-2 mt-1">
                  {[0, 1, 2, 3].map((tier) => (
                    <button
                      key={tier}
                      type="button"
                      onClick={() => toggleTier(tier)}
                      aria-pressed={audience.kycTiers.includes(tier)}
                      className={`h-9 px-3 rounded-lg border text-sm font-semibold ${
                        audience.kycTiers.includes(tier)
                          ? "bg-primary-fill text-primary-foreground border-transparent"
                          : "bg-background border-input text-muted-foreground"
                      }`}
                      data-testid={`broadcast-tier-${tier}`}
                    >
                      {tier} · {TIER_LABELS[tier]}
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <Label htmlFor="broadcast-min">Balance from (₦)</Label>
                <Input
                  id="broadcast-min"
                  type="number"
                  value={audience.minBalance}
                  onChange={(e) => setAudience((a) => ({ ...a, minBalance: e.target.value }))}
                  placeholder="No minimum"
                  data-testid="broadcast-min-balance"
                />
              </div>

              <div>
                <Label htmlFor="broadcast-max">Balance to (₦)</Label>
                <Input
                  id="broadcast-max"
                  type="number"
                  value={audience.maxBalance}
                  onChange={(e) => setAudience((a) => ({ ...a, maxBalance: e.target.value }))}
                  placeholder="No maximum"
                  data-testid="broadcast-max-balance"
                />
              </div>
            </div>

            <div className="mt-4">
              <Label htmlFor="broadcast-card">USD card</Label>
              <select
                id="broadcast-card"
                value={audience.usdCard}
                onChange={(e) =>
                  setAudience((a) => ({ ...a, usdCard: e.target.value as AudienceDraft["usdCard"] }))
                }
                className="h-9 rounded-lg border border-input bg-background px-3 text-sm mt-1 block"
                data-testid="broadcast-usd-card"
              >
                <option value="">Any</option>
                <option value="with">Holds a USD card</option>
                <option value="without">Has no USD card</option>
              </select>
            </div>
          </div>

          {/* ── Actions ──────────────────────────────────────────────────────── */}
          <div className="border-t border-border/60 pt-5 flex flex-wrap gap-2">
            <Button
              variant="outline"
              disabled={!draftUsable || previewMutation.isPending}
              onClick={() => previewMutation.mutate()}
              data-testid="broadcast-preview"
            >
              {previewMutation.isPending ? (
                <Loader2 className="h-4 w-4 animate-spin mr-2" />
              ) : (
                <Eye className="h-4 w-4 mr-2" />
              )}
              Preview
            </Button>

            <Button
              variant="outline"
              disabled={!draftUsable || testMutation.isPending}
              onClick={() => testMutation.mutate()}
              data-testid="broadcast-test"
            >
              {testMutation.isPending && <Loader2 className="h-4 w-4 animate-spin mr-2" />}
              Send test to me
            </Button>

            {/*
              Disabled until the CURRENT draft has been previewed. Editing the subject, the body or
              any filter invalidates it, so the audience shown is always the audience that would be
              mailed.
            */}
            <Button
              disabled={!previewIsCurrent || preview.recipientCount === 0 || sendMutation.isPending}
              onClick={() => setConfirming(true)}
              data-testid="broadcast-send"
            >
              <Send className="h-4 w-4 mr-2" />
              Send broadcast
            </Button>

            {!previewIsCurrent && draftUsable && (
              <p className="text-micro text-muted-foreground self-center">
                Preview this draft before sending.
              </p>
            )}
          </div>
        </div>
      </div>

      {/* ── Preview ────────────────────────────────────────────────────────── */}
      {preview && (
        <div className="bg-card border border-border/60 rounded-2xl overflow-hidden shadow-e1">
          <div className="p-5 border-b border-border/60">
            <h3 className="font-bold">Preview</h3>
            <div className="flex flex-wrap gap-x-6 gap-y-1 mt-2 text-sm tabular-nums">
              <span>
                Recipients{" "}
                <strong data-testid="broadcast-recipient-count">
                  {preview.recipientCount.toLocaleString("en-NG")}
                </strong>
              </span>
              {/*
                Shown separately, always. Folding these into the recipient count would hide the
                single most useful signal that a filter is wrong.
              */}
              <span className={preview.skippedCount > 0 ? "text-warning" : "text-muted-foreground"}>
                Skipped (opted out or no verified address){" "}
                <strong data-testid="broadcast-skipped-count">
                  {preview.skippedCount.toLocaleString("en-NG")}
                </strong>
              </span>
              <span className="text-muted-foreground">{preview.audienceDescription}</span>
            </div>
            {!previewIsCurrent && (
              <p className="text-micro text-warning mt-2 flex items-center gap-1">
                <AlertTriangle className="h-3.5 w-3.5" />
                The draft has changed since this preview. Preview again before sending.
              </p>
            )}
          </div>
          <div className="p-5">
            {/*
              Rendered in an iframe with `sandbox` and no `allow-scripts`.

              The HTML comes from our own server and contains no scripts, but it is a full document
              with its own <html> and <body>, and injecting that into the admin DOM would let email
              styles fight the console's. `srcDoc` in a sandboxed frame keeps it isolated and shows
              what a mail client will show, which is the point of a preview.
            */}
            <iframe
              title="Broadcast preview"
              sandbox=""
              srcDoc={preview.html}
              className="w-full h-[560px] rounded-xl border border-border/60 bg-white"
              data-testid="broadcast-preview-frame"
            />
          </div>
        </div>
      )}

      {/* ── Confirmation ───────────────────────────────────────────────────── */}
      {confirming && preview && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="bg-card border border-border/60 rounded-2xl shadow-e3 max-w-md w-full p-6">
            <h3 className="font-bold flex items-center gap-2">
              <AlertTriangle className="h-4 w-4 text-warning" /> Send to{" "}
              {preview.recipientCount.toLocaleString("en-NG")} customers?
            </h3>
            <p className="text-sm text-muted-foreground mt-2">
              Audience: {preview.audienceDescription}. This cannot be recalled once queued.
            </p>
            <p className="text-sm text-muted-foreground mt-2">
              Subject: <strong className="text-foreground">{subject.trim()}</strong>
            </p>
            <div className="flex gap-2 mt-5 justify-end">
              <Button variant="ghost" onClick={() => setConfirming(false)}>
                Cancel
              </Button>
              <Button
                onClick={() => sendMutation.mutate()}
                disabled={sendMutation.isPending}
                data-testid="broadcast-confirm-send"
              >
                {sendMutation.isPending && <Loader2 className="h-4 w-4 animate-spin mr-2" />}
                Yes, send it
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* ── Archive ────────────────────────────────────────────────────────── */}
      <div className="bg-card border border-border/60 rounded-2xl overflow-hidden shadow-e1">
        <div className="p-5 border-b border-border/60">
          <h3 className="font-bold">Past Broadcasts</h3>
          <p className="text-xs text-muted-foreground mt-0.5">
            Kept indefinitely. Outbox rows are pruned 30 days after delivery, so this is the durable
            record of what customers were told.
          </p>
        </div>
        <div className="divide-y divide-border/60">
          {historyLoading && <div className="p-5"><Skeleton className="h-12 w-full" /></div>}
          {!historyLoading && history.length === 0 && (
            <p className="p-5 text-sm text-muted-foreground">No broadcasts have been sent.</p>
          )}
          {history.map((b) => (
            <div key={b.id} className="p-5" data-testid={`broadcast-row-${b.id}`}>
              <div className="flex items-start justify-between gap-4">
                <div className="min-w-0">
                  <p className="font-semibold truncate">{b.subject}</p>
                  <p className="text-xs text-muted-foreground mt-0.5">
                    {b.audienceDescription} · {new Date(b.createdAt).toLocaleString("en-NG")}
                    {b.createdByEmail ? ` · ${b.createdByEmail}` : ""}
                  </p>
                </div>
                <div className="text-right text-xs tabular-nums shrink-0">
                  <p className="font-semibold">{b.queuedCount.toLocaleString("en-NG")} queued</p>
                  {b.skippedOptOutCount > 0 && (
                    <p className="text-muted-foreground">
                      {b.skippedOptOutCount.toLocaleString("en-NG")} skipped
                    </p>
                  )}
                </div>
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
