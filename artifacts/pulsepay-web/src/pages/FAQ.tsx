import { useState } from "react";
import { Link } from "wouter";
import { ChevronDown } from "lucide-react";
import { Button } from "@/components/ui/button";
import { MarketingPage, MarketingHeader } from "@/components/MarketingChrome";

const FAQS = [
  { q: "Is PulsePay safe?", a: "Yes. Your identity details and card number are encrypted before they are stored, every payment needs your transfer PIN, and each transaction is screened for fraud as it happens. The money itself is held with a licensed financial institution." },
  { q: "How do I add money to my wallet?", a: "After signing up you'll get a unique virtual bank account number. Transfer from any Nigerian bank to that account and funds reflect instantly." },
  { q: "Are there charges for transfers?", a: "Internal transfers between PulsePay wallets are free. External transfers to other banks may attract a small flat fee, clearly shown before you confirm." },
  { q: "How does the virtual dollar card work?", a: "You create a USD card from the Cards section. Fund it in Naira and it converts automatically. Use the card details to pay on any website that accepts Mastercard or Visa." },
  { q: "What is the Vault?", a: "The Vault is a discipline tool, not a savings account. You lock funds away to remove the temptation of spending them. Locked funds stay hidden until you choose to release them — no interest, no returns, just control." },
  { q: "Which networks can I buy airtime and data for?", a: "All major Nigerian networks — MTN, Glo, Airtel and T2 (formerly 9mobile) — with instant delivery." },
];

export default function FAQ() {
  const [open, setOpen] = useState<number | null>(0);
  return (
    <MarketingPage>
      <MarketingHeader
        eyebrow="FAQ"
        title={<>Questions?<br /><span className="text-primary">We've got answers.</span></>}
        subtitle="Everything you might want to know before you open your PulsePay wallet."
      />
      <section className="py-8 lg:py-12">
        <div className="max-w-3xl mx-auto px-5 space-y-4">
          {FAQS.map((f, i) => (
            <div key={f.q} className="rounded-2xl border border-border bg-card overflow-hidden" data-testid={`faq-${i}`}>
              <button
                className="w-full flex items-center justify-between gap-4 p-6 text-left"
                onClick={() => setOpen(open === i ? null : i)}
              >
                <span className="font-semibold text-foreground">{f.q}</span>
                <ChevronDown className={`w-5 h-5 text-muted-foreground shrink-0 transition-transform ${open === i ? "rotate-180" : ""}`} />
              </button>
              {open === i && <div className="px-6 pb-6 -mt-1 text-sm text-muted-foreground leading-relaxed">{f.a}</div>}
            </div>
          ))}
        </div>
      </section>
      <section className="py-16 lg:py-24">
        <div className="max-w-3xl mx-auto px-5 text-center">
          <h2 className="text-3xl font-display font-extrabold text-foreground mb-4">Still have a question?</h2>
          <p className="text-muted-foreground mb-8">Our support team is happy to help.</p>
          <Link href="/contact">
            <Button size="lg" variant="outline" className="rounded-full h-14 px-9 font-semibold border-border" data-testid="button-faq-contact">
              Contact us
            </Button>
          </Link>
        </div>
      </section>
    </MarketingPage>
  );
}
