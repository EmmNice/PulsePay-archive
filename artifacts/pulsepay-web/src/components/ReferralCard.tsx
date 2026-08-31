import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Check, Clock, Copy, Gift, Wallet } from "lucide-react";

import { apiRequest } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { copyText } from "@/lib/clipboard";
import {
  formatNgn,
  paidTotalLabel,
  referralDisplay,
  referralShareLink,
  referralShareMessage,
  reviewNotice,
  rewardHeadline,
  type ReferralInfo,
} from "@/lib/referralsLogic";

/**
 * Refer & Earn.
 *
 * Moved out of pages/Settings.tsx: an earning feature is a PulsePay service,
 * not an app preference, so it now lives under Services → Rewards. Spacing is
 * owned by the parent page rather than baked in here, so it can sit inside a
 * normal page container.
 *
 * ## The copy this replaces was promising the wrong reward
 *
 * It said "Share your code, earn free transfers" and "You earn 3 free transfers",
 * and it headlined a free-transfer-token count. The reward is now ₦500 CASH to
 * the customer AND ₦500 to their friend. It also showed a hardcoded reward count
 * where the real earned/paid naira totals belong, and said nothing about payout
 * review — so a customer whose reward was sitting in `earned` had no way to tell
 * it had worked. All of that now comes from the API via `referralsLogic`.
 */
export function ReferralCard() {
  const { toast } = useToast();
  const [copied, setCopied] = useState(false);

  const { data: referral, isLoading } = useQuery<ReferralInfo>({
    queryKey: ["/api/user/referral"],
    queryFn: async () => {
      const r = await apiRequest("GET", "/api/user/referral");
      return r.json();
    },
    staleTime: 30000,
  });

  const info = referralDisplay(referral);
  const link = referralShareLink(referral, info.code);

  const handleCopy = () => {
    if (!info.hasCode) return;
    copyText(info.code).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
      toast({ title: "Referral code copied!" });
    }).catch(() => {
      toast({ title: "Could not copy", description: "Copy the code manually.", variant: "destructive" });
    });
  };

  const handleShare = () => {
    // The previous fallback pointed at a hard-coded https://pulsepay.com.ng/register,
    // but the sign-up route is /signup — so every shared link 404'd whenever the
    // server did not supply shareLink. `referralShareLink` derives it instead.
    if (navigator.share) {
      navigator.share({
        title: "Join me on PulsePay",
        text: referralShareMessage(info.code, link, info.rewardPerSideNgn),
        url: link,
      }).catch(() => {});
      return;
    }
    /*
     * `navigator.clipboard` is not always there, and not always allowed.
     *
     * It is undefined on any page not served over HTTPS or localhost (it is a
     * secure-context-only API), and `writeText` rejects outright when the document does not
     * have permission — an iframe without `clipboard-write`, or Firefox with
     * `dom.events.asyncClipboard.clipboardItem` disabled. Unguarded, the first case threw
     * `TypeError: Cannot read properties of undefined` straight out of the click handler
     * and the second produced an unhandled rejection.
     *
     * Either way the old code then showed "Share link copied!" — announcing success for a
     * copy that had not happened, so the customer pasted whatever was in the clipboard
     * before. Telling them nothing would be better than that; telling them the truth and
     * showing the link so they can copy it by hand is better still.
     */
    void (async () => {
      try {
        await copyText(link);
        toast({ title: "Share link copied!" });
      } catch {
        toast({
          title: "Copy your referral link",
          description: link,
        });
      }
    })();
  };

  if (isLoading) {
    return <div className="h-28 rounded-2xl bg-muted animate-pulse" />;
  }

  const notice = reviewNotice(info);

  return (
    <div className="rounded-2xl bg-primary/5 border border-primary/20 overflow-hidden" data-testid="referral-card">
      <div className="px-5 pt-4 pb-4">
        <div className="flex items-center justify-between mb-3">
          <div className="flex items-center gap-2">
            <div className="w-8 h-8 rounded-xl bg-primary/15 flex items-center justify-center">
              <Gift className="w-4 h-4 text-primary" />
            </div>
            <div>
              <p className="text-sm font-bold text-foreground">Refer &amp; Earn</p>
              <p className="text-micro text-muted-foreground" data-testid="text-referral-headline">
                {/*
                  Stop promising a reward the operator has switched off.
                  The code still works and the relationship is still recorded, so the
                  wording says "paused" rather than implying the feature is gone.
                */}
                {info.programmeEnabled
                  ? rewardHeadline(info.rewardPerSideNgn)
                  : "Referral rewards are paused right now"}
              </p>
            </div>
          </div>
          {info.paidNgn > 0 && (
            <div className="flex items-center gap-1 bg-success-surface border border-success/20 rounded-full px-2.5 py-1">
              <span className="text-xs font-bold text-success" data-testid="text-referral-paid">
                {formatNgn(info.paidNgn)} earned
              </span>
            </div>
          )}
        </div>

        {/* Referral code display */}
        <div className="flex items-center gap-2 bg-background/70 border border-border/60 rounded-xl px-4 py-2.5 mb-3">
          <span className="flex-1 font-mono text-lg font-bold tracking-[0.2em] text-foreground" data-testid="text-referral-code">
            {info.hasCode ? info.code : "—"}
          </span>
          <button
            onClick={handleCopy}
            className="p-1.5 rounded-lg hover:bg-muted transition-colors text-muted-foreground hover:text-foreground"
            aria-label="Copy referral code"
            data-testid="button-copy-referral"
          >
            {copied ? <Check className="w-4 h-4 text-success" /> : <Copy className="w-4 h-4" />}
          </button>
        </div>

        {/* Real naira totals from the API — not a hardcoded reward count. */}
        <div className="flex flex-wrap items-center gap-4 mb-3">
          <div className="flex items-center gap-1.5">
            <Wallet className="w-3 h-3 text-muted-foreground" />
            <span className="text-xs text-muted-foreground" data-testid="text-referral-paid-total">
              {paidTotalLabel(info.paidNgn)}
            </span>
          </div>
          {info.earnedNgn > 0 && (
            <div className="flex items-center gap-1.5">
              <Clock className="w-3 h-3 text-warning" />
              <span className="text-xs text-muted-foreground" data-testid="text-referral-awaiting">
                {formatNgn(info.earnedNgn)} awaiting review
              </span>
            </div>
          )}
          {info.pending > 0 && (
            <div className="flex items-center gap-1.5">
              <div className="w-1.5 h-1.5 rounded-full bg-warning animate-pulse" />
              <span className="text-xs text-muted-foreground">{info.pending} invited, not yet qualified</span>
            </div>
          )}
        </div>

        <button
          onClick={handleShare}
          className="w-full h-11 rounded-xl bg-primary-fill text-primary-foreground text-sm font-bold hover:bg-primary-hover transition-colors"
          data-testid="button-share-referral"
        >
          Share My Code
        </button>

        <p className="text-micro text-muted-foreground text-center mt-2 leading-relaxed">
          Invite friends · They verify BVN + fund {formatNgn(info.fundingThresholdNgn)} ·
          You each get {formatNgn(info.rewardPerSideNgn)}
        </p>

        {notice && (
          <p
            className="text-micro text-foreground bg-warning-surface border border-warning/20 rounded-xl px-3 py-2 mt-2 leading-relaxed"
            data-testid="text-referral-review-notice"
          >
            {notice}
          </p>
        )}
      </div>
    </div>
  );
}
