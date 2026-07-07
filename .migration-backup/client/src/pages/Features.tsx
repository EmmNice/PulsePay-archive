import { Link } from "wouter";
import { ArrowRight, ArrowLeftRight, CreditCard, PiggyBank, Smartphone, Zap, ShieldCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import { MarketingPage, MarketingHeader } from "@/components/MarketingChrome";

const FEATURES = [
  { icon: ArrowLeftRight, color: "bg-indigo-500", light: "bg-indigo-50", accent: "text-indigo-600", title: "Instant Transfers", desc: "Send and receive money to any bank account in Nigeria within seconds — no hidden charges." },
  { icon: CreditCard, color: "bg-rose-500", light: "bg-rose-50", accent: "text-rose-600", title: "Virtual Dollar Card", desc: "Create a USD virtual card and pay on any international website — Netflix, Shopify, Amazon and more." },
  { icon: PiggyBank, color: "bg-teal-500", light: "bg-teal-50", accent: "text-teal-600", title: "Discipline Vault", desc: "Lock money away in your Vault to avoid impulse spending. Funds stay hidden until you choose to release them — your willpower, backed by tech." },
  { icon: Smartphone, color: "bg-orange-500", light: "bg-orange-50", accent: "text-orange-600", title: "Airtime & Data", desc: "Buy airtime and data bundles for MTN, Glo, Airtel and T2 in seconds." },
  { icon: Zap, color: "bg-yellow-500", light: "bg-yellow-50", accent: "text-yellow-600", title: "Electricity & Bills", desc: "Pay EKEDC, IKEDC, AEDC tokens and cable TV subscriptions like DSTV and GOTV instantly." },
  { icon: ShieldCheck, color: "bg-green-500", light: "bg-green-50", accent: "text-green-600", title: "Bank-Grade Security", desc: "PIN protection, biometric login, OTP verification and real-time fraud monitoring — always on." },
];

export default function Features() {
  return (
    <MarketingPage>
      <MarketingHeader
        eyebrow="Features"
        title={<>Everything you need,<br /><span className="text-primary">in one wallet.</span></>}
        subtitle="From instant transfers to dollar cards and bill payments — PulsePay puts your whole financial life in a single, secure app."
      />
      <section className="py-8 lg:py-12">
        <div className="max-w-7xl mx-auto px-5">
          <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-6">
            {FEATURES.map((f) => (
              <div key={f.title} className="group rounded-3xl border border-slate-100 bg-white p-8 hover:shadow-xl hover:shadow-slate-200/60 hover:-translate-y-1 transition-all" data-testid={`feature-${f.title}`}>
                <div className={`w-14 h-14 rounded-2xl ${f.light} flex items-center justify-center mb-6`}>
                  <f.icon className={`w-7 h-7 ${f.accent}`} />
                </div>
                <h3 className="text-lg font-bold text-slate-900 mb-2">{f.title}</h3>
                <p className="text-sm text-slate-500 leading-relaxed">{f.desc}</p>
              </div>
            ))}
          </div>
        </div>
      </section>
      <section className="py-16 lg:py-24">
        <div className="max-w-3xl mx-auto px-5 text-center">
          <h2 className="text-3xl font-display font-extrabold text-slate-900 mb-4">Ready to try it?</h2>
          <p className="text-slate-500 mb-8">Open your free account in under 60 seconds.</p>
          <Link href="/signup">
            <Button size="lg" className="rounded-full h-14 px-9 font-bold shadow-xl shadow-primary/30" data-testid="button-features-cta">
              Open Account <ArrowRight className="ml-2 w-5 h-5" />
            </Button>
          </Link>
        </div>
      </section>
    </MarketingPage>
  );
}
