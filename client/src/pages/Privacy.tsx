import { Link } from "wouter";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import { Shield } from "lucide-react";

export default function Privacy() {
  return (
    <div className="min-h-screen bg-background">
      <div className="max-w-3xl mx-auto px-4 py-10 pb-20">

        <div className="flex items-center justify-between gap-4 mb-8">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-primary/10 flex items-center justify-center shrink-0">
              <Shield className="w-5 h-5 text-primary" />
            </div>
            <div>
              <h1 className="text-2xl font-bold text-foreground leading-tight">Privacy Policy</h1>
              <p className="text-xs text-muted-foreground mt-0.5">Last Updated: June 22, 2026</p>
            </div>
          </div>
          <Link href="/">
            <Button variant="outline" size="sm" data-testid="button-home-privacy">Home</Button>
          </Link>
        </div>

        <div className="rounded-2xl border border-border bg-card shadow-sm overflow-hidden">
          <div className="bg-primary/5 border-b border-border px-6 py-5">
            <h2 className="text-base font-semibold text-foreground">PulsePay Privacy Policy</h2>
            <p className="text-sm text-muted-foreground mt-1 leading-relaxed">
              Welcome to PulsePay ("the App"), a financial technology platform operated by ENICE Group ("we," "us," or "our"). We are committed to protecting your personal data and respecting your privacy in full compliance with the Nigeria Data Protection Regulation (NDPR) and other applicable data privacy laws in Nigeria.
            </p>
            <p className="text-sm text-muted-foreground mt-3 leading-relaxed">
              This Privacy Policy explains how we collect, use, disclose, and safeguard your information when you use our mobile application and related financial services. Please read this policy carefully. By creating a PulsePay account or using our services, you explicitly consent to the collection and processing of your data as described herein.
            </p>
          </div>

          <div className="divide-y divide-border">

            <section className="px-6 py-5">
              <h3 className="text-sm font-semibold text-foreground mb-3">1. Information We Collect</h3>
              <p className="text-sm text-muted-foreground mb-4 leading-relaxed">
                To provide seamless wallet funding, virtual accounts, utility bill payments, and airtime/data services, we collect the following categories of data:
              </p>
              <div className="space-y-3">
                <div className="flex gap-3">
                  <div className="w-1.5 h-1.5 rounded-full bg-primary mt-2 shrink-0" />
                  <div>
                    <p className="text-sm font-medium text-foreground">Identity and Registration Data</p>
                    <p className="text-sm text-muted-foreground mt-0.5">Full name, phone number, email address, date of birth, residential address, and profile photographs.</p>
                  </div>
                </div>
                <div className="flex gap-3">
                  <div className="w-1.5 h-1.5 rounded-full bg-primary mt-2 shrink-0" />
                  <div>
                    <p className="text-sm font-medium text-foreground">Regulatory Compliance Data (KYC)</p>
                    <p className="text-sm text-muted-foreground mt-0.5">Bank Verification Number (BVN) and National Identification Number (NIN). Note: We use this strictly for identity verification as mandated by the Central Bank of Nigeria (CBN) and do not store your private credentials.</p>
                  </div>
                </div>
                <div className="flex gap-3">
                  <div className="w-1.5 h-1.5 rounded-full bg-primary mt-2 shrink-0" />
                  <div>
                    <p className="text-sm font-medium text-foreground">Financial and Transaction Data</p>
                    <p className="text-sm text-muted-foreground mt-0.5">Wallet balances, transaction history, virtual account numbers allocated to you, and transaction references generated through our licensed payment processing partners.</p>
                  </div>
                </div>
                <div className="flex gap-3">
                  <div className="w-1.5 h-1.5 rounded-full bg-primary mt-2 shrink-0" />
                  <div>
                    <p className="text-sm font-medium text-foreground">Technical Data</p>
                    <p className="text-sm text-muted-foreground mt-0.5">Device type, Operating System (OS), IP address, unique device identifiers, and local secure storage states.</p>
                  </div>
                </div>
              </div>
            </section>

            <section className="px-6 py-5">
              <h3 className="text-sm font-semibold text-foreground mb-3">2. How We Use Your Information</h3>
              <p className="text-sm text-muted-foreground mb-4 leading-relaxed">
                We process your personal data strictly for lawful business purposes, including:
              </p>
              <div className="space-y-2">
                {[
                  "Processing financial transactions, wallet top-ups, and utility/airtime purchases.",
                  "Generating customized virtual accounts for automated wallet funding.",
                  "Verifying your identity to prevent fraud, money laundering, and unauthorized access.",
                  "Providing technical support and resolving transaction disputes.",
                  "Ensuring the security and stability of our API infrastructure and servers.",
                ].map((item) => (
                  <div key={item} className="flex gap-3">
                    <div className="w-1.5 h-1.5 rounded-full bg-primary mt-2 shrink-0" />
                    <p className="text-sm text-muted-foreground">{item}</p>
                  </div>
                ))}
              </div>
            </section>

            <section className="px-6 py-5">
              <h3 className="text-sm font-semibold text-foreground mb-3">3. Disclosure of Your Data</h3>
              <p className="text-sm text-muted-foreground mb-4 leading-relaxed">
                We do not sell, rent, or trade your personal data. We only share information with authorized third parties strictly necessary to deliver our services:
              </p>
              <div className="space-y-3">
                <div className="flex gap-3">
                  <div className="w-1.5 h-1.5 rounded-full bg-primary mt-2 shrink-0" />
                  <div>
                    <p className="text-sm font-medium text-foreground">Licensed Payment Partners</p>
                    <p className="text-sm text-muted-foreground mt-0.5">CBN-licensed payment processors and financial institutions that we work with to process your transactions, allocate dedicated virtual accounts, and verify payment settlements on your behalf.</p>
                  </div>
                </div>
                <div className="flex gap-3">
                  <div className="w-1.5 h-1.5 rounded-full bg-primary mt-2 shrink-0" />
                  <div>
                    <p className="text-sm font-medium text-foreground">Regulatory Bodies</p>
                    <p className="text-sm text-muted-foreground mt-0.5">Law enforcement or financial regulatory authorities (such as the CBN or NDPC) if explicitly required by law or judicial decree.</p>
                  </div>
                </div>
                <div className="flex gap-3">
                  <div className="w-1.5 h-1.5 rounded-full bg-primary mt-2 shrink-0" />
                  <div>
                    <p className="text-sm font-medium text-foreground">Service Providers</p>
                    <p className="text-sm text-muted-foreground mt-0.5">Technical infrastructure providers (such as database hosts) who operate under strict non-disclosure agreements.</p>
                  </div>
                </div>
              </div>
            </section>

            <section className="px-6 py-5">
              <h3 className="text-sm font-semibold text-foreground mb-3">4. Data Security and Retention</h3>
              <p className="text-sm text-muted-foreground mb-4 leading-relaxed">
                We implement institutional, bank-grade security protocols to keep your data safe:
              </p>
              <div className="space-y-3">
                <div className="flex gap-3">
                  <div className="w-1.5 h-1.5 rounded-full bg-primary mt-2 shrink-0" />
                  <div>
                    <p className="text-sm font-medium text-foreground">Encryption</p>
                    <p className="text-sm text-muted-foreground mt-0.5">All data in transit is encrypted using Secure Socket Layer (SSL/TLS) protocols. Sensitive data stored on your mobile device uses secure, hardware-backed native keychains.</p>
                  </div>
                </div>
                <div className="flex gap-3">
                  <div className="w-1.5 h-1.5 rounded-full bg-primary mt-2 shrink-0" />
                  <div>
                    <p className="text-sm font-medium text-foreground">Access Control</p>
                    <p className="text-sm text-muted-foreground mt-0.5">Our backend infrastructure utilizes strict server-side authentication and Row Level Security (RLS) to ensure your wallet data is restricted solely to you.</p>
                  </div>
                </div>
                <div className="flex gap-3">
                  <div className="w-1.5 h-1.5 rounded-full bg-primary mt-2 shrink-0" />
                  <div>
                    <p className="text-sm font-medium text-foreground">Retention</p>
                    <p className="text-sm text-muted-foreground mt-0.5">We retain your financial data for as long as your account remains active or as required to fulfill legal and regulatory financial record-keeping obligations in Nigeria.</p>
                  </div>
                </div>
              </div>
            </section>

            <section className="px-6 py-5">
              <h3 className="text-sm font-semibold text-foreground mb-3">5. Your NDPR Rights</h3>
              <p className="text-sm text-muted-foreground mb-4 leading-relaxed">
                Under the Nigeria Data Protection Regulation (NDPR), you possess the following rights regarding your data:
              </p>
              <div className="space-y-3">
                {[
                  { title: "Right to Access", desc: "You can request details of the personal data we hold about you." },
                  { title: "Right to Rectification", desc: "You can update or correct inaccurate personal information inside your profile settings." },
                  { title: "Right to Erasure", desc: "You can request the deletion of your account and personal data, subject to regulatory financial record-keeping laws that require us to retain transaction histories." },
                  { title: "Right to Object", desc: "You can object to the processing of your data for direct marketing purposes." },
                ].map((right) => (
                  <div key={right.title} className="flex gap-3">
                    <div className="w-1.5 h-1.5 rounded-full bg-primary mt-2 shrink-0" />
                    <div>
                      <p className="text-sm font-medium text-foreground">{right.title}</p>
                      <p className="text-sm text-muted-foreground mt-0.5">{right.desc}</p>
                    </div>
                  </div>
                ))}
              </div>
            </section>

            <section className="px-6 py-5">
              <h3 className="text-sm font-semibold text-foreground mb-3">6. Changes to This Privacy Policy</h3>
              <p className="text-sm text-muted-foreground leading-relaxed">
                We reserve the right to update this Privacy Policy at any time. When modifications are made, we will update the "Last Updated" date at the top of this policy and notify you via an in-app alert or email notice. Continuous use of PulsePay after updates implies acceptance of the revised policy.
              </p>
            </section>

            <section className="px-6 py-5 bg-muted/30">
              <h3 className="text-sm font-semibold text-foreground mb-3">7. Contact Us</h3>
              <p className="text-sm text-muted-foreground mb-4 leading-relaxed">
                For any questions, complaints, or exercises of your privacy rights, please contact our Data Protection Office:
              </p>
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
