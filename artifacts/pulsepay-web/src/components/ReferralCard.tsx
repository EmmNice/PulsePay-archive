import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Check, Copy, Gift, Users } from "lucide-react";

import { apiRequest } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";

/**
 * Refer & Earn.
 *
 * Moved out of pages/Settings.tsx: an earning feature is a PulsePay service,
 * not an app preference, so it now lives under Services → Rewards. Spacing is
 * owned by the parent page rather than baked in here, so it can sit inside a
 * normal page container.
 */
export function ReferralCard() {
  const { toast } = useToast();
  const [copied, setCopied] = useState(false);

  const { data: referral, isLoading } = useQuery<any>({
    queryKey: ["/api/user/referral"],
    queryFn: async () => {
      const r = await apiRequest("GET", "/api/user/referral");
      return r.json();
    },
    staleTime: 30000,
  });

  const handleCopy = () => {
    if (!referral?.referralCode) return;
    navigator.clipboard.writeText(referral.referralCode).then(() => {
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
    // server did not supply shareLink. Derive the origin instead of hard-coding it.
    const fallback = `${window.location.origin}/signup?ref=${referral?.referralCode ?? ""}`;
    const link = referral?.shareLink || fallback;
    if (navigator.share) {
      navigator.share({
        title: "Join me on PulsePay",
        text: `Use my referral code ${referral?.referralCode} to sign up — we both win!`,
        url: link,
      }).catch(() => {});
    } else {
      navigator.clipboard.writeText(link);
      toast({ title: "Share link copied!" });
    }
  };

  if (isLoading) {
    return <div className="h-28 rounded-2xl bg-muted animate-pulse" />;
  }

  const code = referral?.referralCode ?? "—";
  const tokens = referral?.freeTransferTokens ?? 0;
  const completed = referral?.stats?.completed ?? 0;
  const pending = referral?.stats?.pending ?? 0;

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
              <p className="text-micro text-muted-foreground">Share your code, earn free transfers</p>
            </div>
          </div>
          {tokens > 0 && (
            <div className="flex items-center gap-1 bg-success-surface border border-success/20 rounded-full px-2.5 py-1">
              <span className="text-xs font-bold text-success">{tokens} token{tokens !== 1 ? "s" : ""}</span>
            </div>
          )}
        </div>

        {/* Referral code display */}
        <div className="flex items-center gap-2 bg-background/70 border border-border/60 rounded-xl px-4 py-2.5 mb-3">
          <span className="flex-1 font-mono text-lg font-bold tracking-[0.2em] text-foreground" data-testid="text-referral-code">{code}</span>
          <button
            onClick={handleCopy}
            className="p-1.5 rounded-lg hover:bg-muted transition-colors text-muted-foreground hover:text-foreground"
            aria-label="Copy referral code"
            data-testid="button-copy-referral"
          >
            {copied ? <Check className="w-4 h-4 text-success" /> : <Copy className="w-4 h-4" />}
          </button>
        </div>

        {/* Stats row */}
        <div className="flex items-center gap-4 mb-3">
          <div className="flex items-center gap-1.5">
            <Users className="w-3 h-3 text-muted-foreground" />
            <span className="text-xs text-muted-foreground">{completed} reward{completed !== 1 ? "s" : ""} earned</span>
          </div>
          {pending > 0 && (
            <div className="flex items-center gap-1.5">
              <div className="w-1.5 h-1.5 rounded-full bg-warning animate-pulse" />
              <span className="text-xs text-muted-foreground">{pending} pending</span>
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
          Invite friends · They verify BVN + fund ₦1,000 · You earn 3 free transfers
        </p>
      </div>
    </div>
  );
}
