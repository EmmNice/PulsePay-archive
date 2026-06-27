import { Link } from "wouter";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import { FileText, ShieldAlert } from "lucide-react";

const SECTIONS = [
  {
    number: "1",
    title: "Nature of the Service",
    items: [
      "PulsePay is a financial technology platform, not a traditional commercial bank. Banking infrastructure — including virtual account generation and card issuance — is provided through fully licensed partner banks and commercial financial settlement providers.",
      "No Interest or Financial Returns: Funds held on PulsePay or locked inside the PulsePay Vault do not accumulate interest, yields, or financial profit.",
      "The Vault is strictly a financial discipline tool designed to help users lock away their own funds to curb impulsive spending.",
    ],
    highlight: false,
  },
  {
    number: "2",
    title: "Eligibility & Custom Account Tiers (KYC)",
    items: [
      "Type 0 (Unverified): Automatically granted upon registration. Users cannot generate dynamic bank account numbers or access core banking functionality. Transactions are capped at a ₦20,000 daily spend limit and a ₦50,000 maximum single funding limit.",
      "Type 1 (BVN Verified): Requires automated validation of a Bank Verification Number (BVN). Successful validation unlocks dynamic virtual bank account number routing.",
      "Type 2 (NIN Verified): Requires automated validation of a National Identification Number (NIN) to unlock advanced transaction limits and virtual card permissions.",
      "Type 3 (Premium Verified): Requires manual upload of a valid Government ID and a Proof of Address/Utility Bill. Accounts are placed in a 'Pending Review' state and manually activated upon compliance checks.",
      "PulsePay reserves the absolute right to suspend, downgrade, or terminate accounts that fail automated compliance triggers or submit falsified documentation.",
    ],
    highlight: false,
  },
  {
    number: "3",
    title: "Transaction Limits & Abuse Protection",
    items: [
      "All accounts operate under strict backend velocity limits to prevent fraudulent pooling.",
      "Any attempt to bypass restrictions via API manipulation, reverse-engineering, or frontend tampering will result in an immediate permanent account ban and reporting to relevant anti-fraud authorities.",
      "PulsePay is not liable for failed, delayed, or reversed transactions caused by upstream partner networks, processing gateways, or network drops.",
    ],
    highlight: false,
  },
  {
    number: "4",
    title: "Vault Lock & Early Withdrawal Disciplines",
    items: [
      "Users may explicitly choose to lock funds within the Vault component for a predetermined duration to enforce personal financial discipline.",
      "By locking funds, you explicitly agree that early unlocking requests before the maturity date are highly discouraged.",
      "Early termination will attract a strict administrative penalty fee of 2.5% deducted directly from the principal locked amount.",
    ],
    highlight: false,
  },
  {
    number: "5",
    title: "Termination of Service",
    items: [
      "ENICE Group Technology reserves the right to freeze wallets and withhold balances under investigation.",
      "Access to the PulsePay platform may be terminated immediately, without prior notice, if structural abuse, systemic fraud, money laundering, or malicious platform use is identified.",
    ],
    highlight: true,
  },
];

export default function Terms() {
  return (
    <div className="min-h-screen bg-background">
      <div className="max-w-3xl mx-auto px-4 py-10 pb-20">

        <div className="flex items-center justify-between gap-4 mb-8">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-primary/10 flex items-center justify-center shrink-0">
              <FileText className="w-5 h-5 text-primary" />
            </div>
            <div>
              <h1 className="text-2xl font-bold text-foreground leading-tight">Terms of Service</h1>
              <p className="text-xs text-muted-foreground mt-0.5">Last Updated: June 2026</p>
            </div>
          </div>
          <Link href="/">
            <Button variant="outline" size="sm" data-testid="button-home-terms">Home</Button>
          </Link>
        </div>

        <div className="rounded-2xl border border-border bg-card shadow-sm overflow-hidden">

          <div className="bg-primary/5 border-b border-border px-6 py-5">
            <h2 className="text-base font-semibold text-foreground">PulsePay Terms of Service</h2>
            <p className="text-sm text-muted-foreground mt-1 leading-relaxed">
              PulsePay is a digital payment product owned and operated by <strong className="text-foreground font-semibold">ENICE Group Technology</strong>. By creating an account or utilizing our services, you agree to be bound by these Terms. If you do not agree, please do not use the Platform.
            </p>
          </div>

          <div className="divide-y divide-border">
            {SECTIONS.map((section) => (
              <section
                key={section.number}
                className={`px-6 py-5 ${section.highlight ? "bg-destructive/5" : ""}`}
              >
                <div className="flex items-center gap-2 mb-3">
                  {section.highlight && (
                    <ShieldAlert className="w-4 h-4 text-destructive shrink-0" />
                  )}
                  <h3 className={`text-sm font-semibold ${section.highlight ? "text-destructive" : "text-foreground"}`}>
                    {section.number}. {section.title}
                  </h3>
                </div>
                <div className="space-y-2.5">
                  {section.items.map((item, i) => (
                    <div key={i} className="flex gap-3">
                      <div className={`w-1.5 h-1.5 rounded-full mt-2 shrink-0 ${section.highlight ? "bg-destructive/70" : "bg-primary"}`} />
                      <p className="text-sm text-muted-foreground leading-relaxed">{item}</p>
                    </div>
                  ))}
                </div>
              </section>
            ))}

            <section className="px-6 py-5 bg-muted/30">
              <h3 className="text-sm font-semibold text-foreground mb-3">Contact Us</h3>
              <div className="space-y-1.5">
                <div className="flex items-center gap-2">
                  <span className="text-xs font-medium text-muted-foreground uppercase tracking-wide w-20">Company</span>
                  <span className="text-sm text-foreground font-medium">ENICE Group Technology (PulsePay)</span>
                </div>
                <div className="flex items-center gap-2">
                  <span className="text-xs font-medium text-muted-foreground uppercase tracking-wide w-20">Email</span>
                  <a href="mailto:help@pulsepay.com.ng" className="text-sm text-primary hover:underline font-medium">help@pulsepay.com.ng</a>
                </div>
                <div className="flex items-center gap-2">
                  <span className="text-xs font-medium text-muted-foreground uppercase tracking-wide w-20">Support</span>
                  <a href="/support" className="text-sm text-primary hover:underline font-medium">pulsepay.com.ng/support</a>
                </div>
              </div>
            </section>
          </div>
        </div>

        <Separator className="my-6" />
        <p className="text-center text-xs text-muted-foreground">
          © 2026 ENICE Group Technology · PulsePay operates in accordance with CBN and NDPR guidelines.
        </p>
      </div>
    </div>
  );
}
