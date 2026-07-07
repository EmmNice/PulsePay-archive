import { Link } from "wouter";
import { ArrowRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import { MarketingPage, MarketingHeader } from "@/components/MarketingChrome";

const STEPS = [
  { step: "01", title: "Create your account", desc: "Sign up in under 60 seconds. No paperwork, no queues, no stress." },
  { step: "02", title: "Fund your wallet", desc: "Add money instantly via your debit card or direct bank transfer to your unique account number." },
  { step: "03", title: "Pay freely", desc: "Send money, pay bills, lock funds in the Vault, or spend online with your virtual card — all in one app." },
];

export default function HowItWorks() {
  return (
    <MarketingPage>
      <MarketingHeader
        eyebrow="How it works"
        title={<>Get started in<br /><span className="text-primary">three simple steps.</span></>}
        subtitle="No branches, no forms, no waiting. Set up your wallet and start moving money in minutes."
      />
      <section className="py-8 lg:py-12">
        <div className="max-w-4xl mx-auto px-5">
          <div className="space-y-6">
            {STEPS.map((s) => (
              <div key={s.step} className="flex gap-6 rounded-3xl border border-slate-100 bg-white p-8 hover:shadow-xl hover:shadow-slate-200/60 transition-all" data-testid={`step-${s.step}`}>
                <div className="shrink-0 w-16 h-16 rounded-2xl bg-primary/10 flex items-center justify-center">
                  <span className="text-2xl font-display font-extrabold text-primary">{s.step}</span>
                </div>
                <div>
                  <h3 className="text-xl font-bold text-slate-900 mb-2">{s.title}</h3>
                  <p className="text-slate-500 leading-relaxed">{s.desc}</p>
                </div>
              </div>
            ))}
          </div>
        </div>
      </section>
      <section className="py-16 lg:py-24">
        <div className="max-w-3xl mx-auto px-5 text-center">
          <h2 className="text-3xl font-display font-extrabold text-slate-900 mb-4">That's it. You're in control.</h2>
          <p className="text-slate-500 mb-8">Join Nigerians moving money the smarter way.</p>
          <Link href="/signup">
            <Button size="lg" className="rounded-full h-14 px-9 font-bold shadow-xl shadow-primary/30" data-testid="button-how-cta">
              Get Started <ArrowRight className="ml-2 w-5 h-5" />
            </Button>
          </Link>
        </div>
      </section>
    </MarketingPage>
  );
}
