import { Link } from "wouter";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import { FileText } from "lucide-react";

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
              <p className="text-xs text-muted-foreground mt-0.5">Effective Date: June 22, 2026</p>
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
              By creating a PulsePay account or using our services, you agree to be bound by these Terms of Service. Please read them carefully before proceeding.
            </p>
          </div>

          <div className="divide-y divide-border">

            <section className="px-6 py-5">
              <h3 className="text-sm font-semibold text-foreground mb-3">1. Wallet and Funds</h3>
              <div className="space-y-2">
                {[
                  "Your wallet stores value for use within the PulsePay platform only.",
                  "Wallet funds can only be used for in-app services such as airtime, data, electricity, cable TV, and bill payments.",
                  "Funds deposited into PulsePay cannot be withdrawn externally at this time.",
                  "You cannot spend more than your available balance. Transactions exceeding your balance will be rejected.",
                ].map((item) => (
                  <div key={item} className="flex gap-3">
                    <div className="w-1.5 h-1.5 rounded-full bg-primary mt-2 shrink-0" />
                    <p className="text-sm text-muted-foreground">{item}</p>
                  </div>
                ))}
              </div>
            </section>

            <section className="px-6 py-5">
              <h3 className="text-sm font-semibold text-foreground mb-3">2. Transactions</h3>
              <div className="space-y-2">
                {[
                  "All transactions are recorded and may be irreversible once completed.",
                  "You are responsible for the accuracy of all transaction details you provide (e.g., account numbers, meter numbers, phone numbers).",
                  "PulsePay is not liable for losses resulting from incorrect details provided by the user.",
                ].map((item) => (
                  <div key={item} className="flex gap-3">
                    <div className="w-1.5 h-1.5 rounded-full bg-primary mt-2 shrink-0" />
                    <p className="text-sm text-muted-foreground">{item}</p>
                  </div>
                ))}
              </div>
            </section>

            <section className="px-6 py-5">
              <h3 className="text-sm font-semibold text-foreground mb-3">3. Account Security</h3>
              <div className="space-y-2">
                {[
                  "You are responsible for maintaining the confidentiality of your login credentials and transfer PIN.",
                  "You must notify us immediately if you suspect unauthorized access to your account.",
                  "Accounts may be suspended for suspicious activity, policy violations, or security concerns.",
                  "You must not share your account with any other person.",
                ].map((item) => (
                  <div key={item} className="flex gap-3">
                    <div className="w-1.5 h-1.5 rounded-full bg-primary mt-2 shrink-0" />
                    <p className="text-sm text-muted-foreground">{item}</p>
                  </div>
                ))}
              </div>
            </section>

            <section className="px-6 py-5">
              <h3 className="text-sm font-semibold text-foreground mb-3">4. KYC and Compliance</h3>
              <div className="space-y-2">
                {[
                  "You agree to provide accurate and truthful identity information during KYC verification.",
                  "Transaction limits are applied based on your verified KYC tier as mandated by the Central Bank of Nigeria (CBN).",
                  "We reserve the right to freeze or restrict accounts that fail to meet CBN compliance requirements.",
                ].map((item) => (
                  <div key={item} className="flex gap-3">
                    <div className="w-1.5 h-1.5 rounded-full bg-primary mt-2 shrink-0" />
                    <p className="text-sm text-muted-foreground">{item}</p>
                  </div>
                ))}
              </div>
            </section>

            <section className="px-6 py-5">
              <h3 className="text-sm font-semibold text-foreground mb-3">5. Prohibited Activities</h3>
              <div className="space-y-2">
                {[
                  "Using PulsePay for money laundering, fraud, or any illegal financial activities.",
                  "Attempting to reverse-engineer, hack, or disrupt our platform or servers.",
                  "Creating multiple accounts for the same individual.",
                  "Using another person's identity or payment information without authorization.",
                ].map((item) => (
                  <div key={item} className="flex gap-3">
                    <div className="w-1.5 h-1.5 rounded-full bg-destructive/70 mt-2 shrink-0" />
                    <p className="text-sm text-muted-foreground">{item}</p>
                  </div>
                ))}
              </div>
            </section>

            <section className="px-6 py-5">
              <h3 className="text-sm font-semibold text-foreground mb-3">6. Changes to Terms</h3>
              <p className="text-sm text-muted-foreground leading-relaxed">
                We reserve the right to modify these Terms of Service at any time. We will notify you of significant changes via in-app notification or email. Continued use of PulsePay after any update constitutes your acceptance of the revised terms.
              </p>
            </section>

            <section className="px-6 py-5 bg-muted/30">
              <h3 className="text-sm font-semibold text-foreground mb-3">7. Contact Us</h3>
              <div className="space-y-1.5">
                <div className="flex items-center gap-2">
                  <span className="text-xs font-medium text-muted-foreground uppercase tracking-wide w-20">Company</span>
                  <span className="text-sm text-foreground font-medium">ENICE Group (PulsePay)</span>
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
          © 2026 ENICE Group · PulsePay is regulated in accordance with CBN and NDPR guidelines.
        </p>
      </div>
    </div>
  );
}
