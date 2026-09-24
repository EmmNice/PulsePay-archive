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

const TIER_LABELS: Record<number, string> = {
  0: "Basic",
  1: "Standard",
  2: "Pro",
  3: "Premium",
};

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

          {}
          <div className="border-t border-border/60 pt-5">
            <h4 className="text-micro font-bold text-muted-foreground uppercase flex items-center gap-1.5">
              <Users className="h-3.5 w-3.5" /> Audience
            </h4>
            {}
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
              {}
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
                {}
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

          {}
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

            {}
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

      {}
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
              {}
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
            {}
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

      {}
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

      {}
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
