import { Link } from "wouter";
import { ArrowRight, Lock, ShieldCheck, Fingerprint, Bell, KeyRound, Eye } from "lucide-react";
import { Button } from "@/components/ui/button";
import { MarketingPage, MarketingHeader } from "@/components/MarketingChrome";

const SECURITY = [
  { icon: Lock, title: "256-bit AES encryption", desc: "Your data and sensitive details are encrypted end to end, to the same standard banks use." },
  { icon: Fingerprint, title: "Biometric & PIN login", desc: "Unlock the app with your fingerprint or Face ID, and authorise every payment with a private transfer PIN." },
  { icon: KeyRound, title: "OTP verification", desc: "One-time passwords protect sign-ins from new devices and every sensitive account change." },
  { icon: Bell, title: "Real-time fraud monitoring", desc: "Every transaction is screened as it happens, with instant alerts on anything unusual." },
  { icon: Eye, title: "One account, one device", desc: "Your account is bound to your device, so nobody can quietly sign in somewhere else." },
  { icon: ShieldCheck, title: "Tiered KYC limits", desc: "Verified identity tiers keep your account — and your money — within safe, regulated limits." },
];

export default function Security() {
  return (
    <MarketingPage>
      <MarketingHeader
        eyebrow="Security"
        title={<>Your money is<br /><span className="text-primary">seriously protected.</span></>}
        subtitle="Security isn't a feature we bolt on — it's built into every layer of PulsePay, from login to every naira you move."
      />
      <section className="py-8 lg:py-12">
        <div className="max-w-7xl mx-auto px-5">
          <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-6">
            {SECURITY.map((s) => (
              <div key={s.title} className="rounded-3xl border border-slate-100 bg-white p-8 hover:shadow-xl hover:shadow-slate-200/60 transition-all" data-testid={`security-${s.title}`}>
                <div className="w-14 h-14 rounded-2xl bg-primary/10 flex items-center justify-center mb-6">
                  <s.icon className="w-7 h-7 text-primary" />
                </div>
                <h3 className="text-lg font-bold text-slate-900 mb-2">{s.title}</h3>
                <p className="text-sm text-slate-500 leading-relaxed">{s.desc}</p>
              </div>
            ))}
          </div>
        </div>
      </section>
      <section className="py-16 lg:py-24">
        <div className="max-w-3xl mx-auto px-5 text-center">
          <h2 className="text-3xl font-display font-extrabold text-slate-900 mb-4">Bank with confidence.</h2>
          <p className="text-slate-500 mb-8">Open a wallet that guards your money as seriously as you do.</p>
          <Link href="/signup">
            <Button size="lg" className="rounded-full h-14 px-9 font-bold shadow-xl shadow-primary/30" data-testid="button-security-cta">
              Open Account <ArrowRight className="ml-2 w-5 h-5" />
            </Button>
          </Link>
        </div>
      </section>
    </MarketingPage>
  );
}
