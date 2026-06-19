import { useAuth } from "@/hooks/use-auth";
import { useEffect } from "react";
import { Button } from "@/components/ui/button";
import {
  ArrowRight,
  ShieldCheck,
  Zap,
  Smartphone,
  Tv,
  Wifi,
  CreditCard,
  CheckCircle2,
  Star,
  Lock,
  Clock,
  Sparkles,
  PlusCircle,
  Eye,
} from "lucide-react";
import Dashboard from "./Dashboard";
import { Logo } from "@/components/Logo";
import { motion } from "framer-motion";
import { Link } from "wouter";

export default function Home() {
  const { isAuthenticated, isLoading } = useAuth();

  useEffect(() => {
    const root = window.document.documentElement;
    const previous = root.classList.contains("dark") ? "dark" : "light";
    root.classList.remove("dark");
    root.classList.add("light");
    return () => {
      root.classList.remove("light");
      root.classList.add(previous);
    };
  }, []);

  if (isLoading)
    return (
      <div className="flex items-center justify-center min-h-screen">
        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary"></div>
      </div>
    );

  if (isAuthenticated) {
    return <Dashboard />;
  }

  const services = [
    { icon: Smartphone, label: "Airtime", color: "bg-orange-500", shadow: "shadow-orange-500/30" },
    { icon: Wifi, label: "Data", color: "bg-blue-500", shadow: "shadow-blue-500/30" },
    { icon: Zap, label: "Electricity", color: "bg-yellow-500", shadow: "shadow-yellow-500/30" },
    { icon: Tv, label: "Cable TV", color: "bg-purple-500", shadow: "shadow-purple-500/30" },
    { icon: CreditCard, label: "Subs", color: "bg-pink-500", shadow: "shadow-pink-500/30" },
    { icon: PlusCircle, label: "Add Funds", color: "bg-green-500", shadow: "shadow-green-500/30" },
  ];

  const networks = ["MTN", "Glo", "Airtel", "9mobile"];

  return (
    <div className="min-h-screen bg-background flex flex-col overflow-x-hidden">
      {/* Navigation */}
      <header className="border-b border-border/40 backdrop-blur-md bg-background/70 sticky top-0 z-50">
        <div className="container mx-auto px-4 h-16 flex items-center justify-between">
          <Logo />
          <div className="flex items-center gap-2 sm:gap-3">
            <Link href="/login" className="hidden sm:block">
              <Button variant="ghost" className="font-medium" data-testid="link-login-nav">Login</Button>
            </Link>
            <Link href="/signup">
              <Button className="rounded-full px-5 sm:px-6 font-semibold" data-testid="link-getstarted-nav">
                Get Started
              </Button>
            </Link>
          </div>
        </div>
      </header>

      <main className="flex-1">
        {/* HERO */}
        <section className="relative pt-12 pb-20 lg:pt-20 lg:pb-32 overflow-hidden">
          {/* Background blobs */}
          <div className="absolute top-0 right-0 -mr-40 -mt-40 w-[500px] h-[500px] bg-primary/20 rounded-full blur-3xl" />
          <div className="absolute bottom-0 left-0 -ml-40 -mb-40 w-[500px] h-[500px] bg-accent/20 rounded-full blur-3xl" />
          <div className="absolute inset-0 bg-[radial-gradient(circle_at_50%_50%,transparent_60%,hsl(var(--background))_100%)]" />

          <div className="container mx-auto px-4 relative z-10">
            <div className="grid lg:grid-cols-2 gap-12 lg:gap-16 items-center">
              {/* Left: copy */}
              <motion.div
                initial={{ opacity: 0, y: 20 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: 0.6 }}
                className="text-center lg:text-left"
              >
                <div className="inline-flex items-center gap-2 px-4 py-1.5 rounded-full bg-primary/10 border border-primary/20 text-primary text-sm font-semibold mb-6">
                  <Sparkles className="w-4 h-4" />
                  Up to 5% off Airtime & Data
                </div>
                <h1 className="text-4xl sm:text-5xl lg:text-6xl font-display font-bold tracking-tight mb-6 leading-[1.1]">
                  Recharge & Pay Bills{" "}
                  <span className="bg-clip-text text-transparent bg-gradient-to-r from-primary to-accent">
                    Instantly.
                  </span>
                </h1>
                <p className="text-lg sm:text-xl text-muted-foreground max-w-xl mx-auto lg:mx-0 mb-8">
                  Buy airtime, data, pay electricity bills, renew cable TV — all in one app. Fast, secure and built for Nigeria.
                </p>
                <div className="flex flex-col sm:flex-row items-center justify-center lg:justify-start gap-3 mb-10">
                  <Link href="/signup" className="w-full sm:w-auto">
                    <Button
                      size="lg"
                      className="w-full sm:w-auto rounded-full text-base h-14 px-8 shadow-xl shadow-primary/25 font-semibold"
                      data-testid="button-hero-getstarted"
                    >
                      Get Started Free
                      <ArrowRight className="ml-2 w-5 h-5" />
                    </Button>
                  </Link>
                  <Link href="/login" className="w-full sm:w-auto">
                    <Button
                      size="lg"
                      variant="outline"
                      className="w-full sm:w-auto rounded-full text-base h-14 px-8 border-border/60 font-semibold"
                      data-testid="button-hero-login"
                    >
                      I have an account
                    </Button>
                  </Link>
                </div>

                {/* Trust row */}
                <div className="flex flex-wrap items-center justify-center lg:justify-start gap-x-6 gap-y-3 text-sm text-muted-foreground">
                  <div className="flex items-center gap-2">
                    <ShieldCheck className="w-4 h-4 text-green-600" />
                    <span>Bank-grade security</span>
                  </div>
                  <div className="flex items-center gap-2">
                    <Clock className="w-4 h-4 text-primary" />
                    <span>24/7 instant delivery</span>
                  </div>
                  <div className="flex items-center gap-2">
                    <Star className="w-4 h-4 text-yellow-500 fill-yellow-500" />
                    <span>5% discount on airtime</span>
                  </div>
                </div>
              </motion.div>

              {/* Right: Phone mockup */}
              <motion.div
                initial={{ opacity: 0, scale: 0.9 }}
                animate={{ opacity: 1, scale: 1 }}
                transition={{ duration: 0.7, delay: 0.2 }}
                className="relative mx-auto lg:mx-0"
              >
                <div className="relative w-full max-w-[320px] mx-auto">
                  {/* Glow */}
                  <div className="absolute inset-0 bg-gradient-to-tr from-primary to-accent blur-3xl opacity-30 -z-10 rounded-full" />

                  {/* Phone frame */}
                  <div className="relative bg-foreground/90 dark:bg-card rounded-[2.5rem] p-3 shadow-2xl shadow-primary/30 border border-border/30">
                    <div className="bg-background rounded-[2rem] overflow-hidden">
                      {/* Notch */}
                      <div className="h-6 bg-foreground/90 dark:bg-card flex justify-center items-end pb-1">
                        <div className="w-20 h-4 bg-foreground/90 dark:bg-card rounded-b-2xl" />
                      </div>

                      {/* Mock dashboard */}
                      <div className="p-4 space-y-4">
                        {/* Greeting */}
                        <div>
                          <p className="text-xs text-muted-foreground">Welcome back</p>
                          <p className="text-base font-bold">Hello, Tunde 👋</p>
                        </div>

                        {/* Balance card */}
                        <div className="bg-gradient-to-br from-primary to-accent rounded-2xl p-4 text-white relative overflow-hidden">
                          <div className="absolute top-0 right-0 w-24 h-24 bg-white/20 rounded-full -mr-10 -mt-10 blur-2xl" />
                          <div className="relative z-10">
                            <div className="flex items-center justify-between mb-2">
                              <p className="text-[10px] uppercase tracking-wider text-white/80">Spending Balance</p>
                              <Eye className="w-3 h-3 text-white/70" />
                            </div>
                            <p className="text-2xl font-bold tracking-tight">₦25,400</p>
                            <div className="mt-3 inline-flex items-center gap-1 px-3 py-1 bg-white/15 rounded-full text-[10px] font-semibold backdrop-blur-sm">
                              <PlusCircle className="w-3 h-3" /> Add Funds
                            </div>
                          </div>
                        </div>

                        {/* Service grid */}
                        <div className="grid grid-cols-3 gap-2">
                          {services.map((s) => (
                            <div
                              key={s.label}
                              className="flex flex-col items-center gap-1.5 p-2 rounded-xl bg-card border border-border/50"
                            >
                              <div
                                className={`w-9 h-9 rounded-xl ${s.color} flex items-center justify-center shadow-md ${s.shadow}`}
                              >
                                <s.icon className="w-4 h-4 text-white" />
                              </div>
                              <span className="text-[9px] font-semibold text-foreground">{s.label}</span>
                            </div>
                          ))}
                        </div>

                        {/* Recent activity */}
                        <div className="space-y-1.5">
                          <p className="text-[10px] font-bold text-muted-foreground uppercase tracking-wider">Recent</p>
                          <div className="bg-card border border-border/50 rounded-xl p-2.5 flex items-center justify-between">
                            <div className="flex items-center gap-2">
                              <div className="w-7 h-7 rounded-lg bg-orange-500/15 flex items-center justify-center">
                                <Smartphone className="w-3.5 h-3.5 text-orange-500" />
                              </div>
                              <div>
                                <p className="text-[11px] font-semibold">MTN Airtime</p>
                                <p className="text-[9px] text-muted-foreground">Today</p>
                              </div>
                            </div>
                            <p className="text-[11px] font-bold">-₦1,000</p>
                          </div>
                          <div className="bg-card border border-border/50 rounded-xl p-2.5 flex items-center justify-between">
                            <div className="flex items-center gap-2">
                              <div className="w-7 h-7 rounded-lg bg-yellow-500/15 flex items-center justify-center">
                                <Zap className="w-3.5 h-3.5 text-yellow-500" />
                              </div>
                              <div>
                                <p className="text-[11px] font-semibold">EKEDC Token</p>
                                <p className="text-[9px] text-muted-foreground">Yesterday</p>
                              </div>
                            </div>
                            <p className="text-[11px] font-bold">-₦5,000</p>
                          </div>
                        </div>
                      </div>
                    </div>
                  </div>

                  {/* Floating badges */}
                  <motion.div
                    animate={{ y: [0, -8, 0] }}
                    transition={{ duration: 3, repeat: Infinity }}
                    className="absolute -left-4 top-20 bg-card border border-border shadow-xl rounded-2xl px-3 py-2 flex items-center gap-2"
                  >
                    <div className="w-8 h-8 rounded-full bg-green-500/15 flex items-center justify-center">
                      <CheckCircle2 className="w-4 h-4 text-green-600" />
                    </div>
                    <div>
                      <p className="text-[10px] text-muted-foreground">Airtime sent</p>
                      <p className="text-xs font-bold">Successful</p>
                    </div>
                  </motion.div>

                  <motion.div
                    animate={{ y: [0, 8, 0] }}
                    transition={{ duration: 3, repeat: Infinity, delay: 1 }}
                    className="absolute -right-4 bottom-32 bg-card border border-border shadow-xl rounded-2xl px-3 py-2 flex items-center gap-2"
                  >
                    <div className="w-8 h-8 rounded-full bg-primary/15 flex items-center justify-center">
                      <Sparkles className="w-4 h-4 text-primary" />
                    </div>
                    <div>
                      <p className="text-[10px] text-muted-foreground">You saved</p>
                      <p className="text-xs font-bold">₦50 today</p>
                    </div>
                  </motion.div>
                </div>
              </motion.div>
            </div>

            {/* Networks strip */}
            <div className="mt-16 lg:mt-24">
              <p className="text-center text-xs uppercase tracking-widest text-muted-foreground mb-5 font-semibold">
                Supported Networks & Providers
              </p>
              <div className="flex flex-wrap items-center justify-center gap-3 sm:gap-4">
                {networks.map((n) => (
                  <div
                    key={n}
                    className="px-5 py-2 rounded-full bg-card border border-border/60 font-bold text-sm text-foreground/80"
                  >
                    {n}
                  </div>
                ))}
                <div className="px-5 py-2 rounded-full bg-card border border-border/60 font-bold text-sm text-foreground/80">DSTV</div>
                <div className="px-5 py-2 rounded-full bg-card border border-border/60 font-bold text-sm text-foreground/80">GOTV</div>
                <div className="px-5 py-2 rounded-full bg-card border border-border/60 font-bold text-sm text-foreground/80">Startimes</div>
              </div>
            </div>
          </div>
        </section>

        {/* STATS */}
        <section className="py-12 border-y border-border/50 bg-muted/20">
          <div className="container mx-auto px-4">
            <div className="grid grid-cols-2 md:grid-cols-4 gap-6 text-center">
              {[
                { icon: Smartphone, value: "MTN, Glo, Airtel, 9mobile", label: "Networks Supported" },
                { icon: Zap, value: "99.9%", label: "Uptime Guaranteed" },
                { icon: ShieldCheck, value: "Bank-grade", label: "Security Standard" },
                { icon: Clock, value: "24/7", label: "Instant Delivery" },
              ].map((s) => (
                <div key={s.label} className="space-y-1">
                  <s.icon className="w-6 h-6 text-primary mx-auto mb-2" />
                  <div className="text-xl sm:text-2xl font-bold text-foreground">{s.value}</div>
                  <div className="text-xs sm:text-sm text-muted-foreground">{s.label}</div>
                </div>
              ))}
            </div>
          </div>
        </section>

        {/* SERVICES */}
        <section className="py-20 lg:py-28">
          <div className="container mx-auto px-4">
            <div className="text-center max-w-2xl mx-auto mb-14">
              <p className="text-sm font-semibold text-primary uppercase tracking-widest mb-3">
                Everything you need
              </p>
              <h2 className="text-3xl sm:text-4xl lg:text-5xl font-display font-bold tracking-tight mb-4">
                One app for all your bills.
              </h2>
              <p className="text-lg text-muted-foreground">
                Stop juggling apps. Recharge airtime, buy data, pay light bills and more — all from a single dashboard.
              </p>
            </div>

            <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-5">
              {[
                {
                  icon: Smartphone,
                  color: "bg-orange-500",
                  title: "Airtime Top-up",
                  desc: "Recharge MTN, Glo, Airtel & 9mobile with up to 5% discount on every transaction.",
                },
                {
                  icon: Wifi,
                  color: "bg-blue-500",
                  title: "Data Bundles",
                  desc: "Buy daily, weekly and monthly data plans for all networks at the best prices.",
                },
                {
                  icon: Zap,
                  color: "bg-yellow-500",
                  title: "Electricity Bills",
                  desc: "Pay EKEDC, IKEDC, AEDC and more. Get your token instantly after payment.",
                },
                {
                  icon: Tv,
                  color: "bg-purple-500",
                  title: "Cable TV",
                  desc: "Renew DSTV, GOTV and Startimes subscriptions in seconds without queues.",
                },
                {
                  icon: CreditCard,
                  color: "bg-pink-500",
                  title: "Recurring Subscriptions",
                  desc: "Set it and forget it. Auto-renew your favourite services every month.",
                },
                {
                  icon: ShieldCheck,
                  color: "bg-green-500",
                  title: "Secure Wallet",
                  desc: "Top up your spending balance once and pay all your bills without entering card details.",
                },
              ].map((f) => (
                <div
                  key={f.title}
                  className="group bg-card p-6 rounded-2xl border border-border/60 hover:border-primary/30 hover:shadow-xl hover:shadow-primary/5 transition-all"
                >
                  <div
                    className={`w-12 h-12 ${f.color} text-white rounded-2xl flex items-center justify-center mb-5 shadow-lg group-hover:scale-110 transition-transform`}
                  >
                    <f.icon className="w-6 h-6" />
                  </div>
                  <h3 className="text-lg font-bold mb-2">{f.title}</h3>
                  <p className="text-sm text-muted-foreground leading-relaxed">{f.desc}</p>
                </div>
              ))}
            </div>
          </div>
        </section>

        {/* HOW IT WORKS */}
        <section className="py-20 lg:py-28 bg-muted/30">
          <div className="container mx-auto px-4">
            <div className="text-center max-w-2xl mx-auto mb-14">
              <p className="text-sm font-semibold text-primary uppercase tracking-widest mb-3">
                How it works
              </p>
              <h2 className="text-3xl sm:text-4xl lg:text-5xl font-display font-bold tracking-tight mb-4">
                Get started in 3 easy steps.
              </h2>
            </div>

            <div className="grid md:grid-cols-3 gap-8 max-w-5xl mx-auto">
              {[
                { step: "01", title: "Create your account", desc: "Sign up in less than 30 seconds. No paperwork, no stress." },
                { step: "02", title: "Fund your wallet", desc: "Add money to your spending balance using your debit card." },
                { step: "03", title: "Pay any bill instantly", desc: "Buy airtime, data, pay light bills or renew TV — all in one tap." },
              ].map((s, i) => (
                <div key={s.step} className="relative">
                  <div className="bg-card p-7 rounded-2xl border border-border/60 h-full">
                    <div className="text-5xl font-display font-bold bg-clip-text text-transparent bg-gradient-to-br from-primary to-accent mb-4">
                      {s.step}
                    </div>
                    <h3 className="text-xl font-bold mb-2">{s.title}</h3>
                    <p className="text-muted-foreground text-sm leading-relaxed">{s.desc}</p>
                  </div>
                  {i < 2 && (
                    <div className="hidden md:flex absolute top-1/2 -right-4 -translate-y-1/2 z-10 w-8 h-8 rounded-full bg-primary text-primary-foreground items-center justify-center shadow-lg">
                      <ArrowRight className="w-4 h-4" />
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>
        </section>

        {/* TESTIMONIALS */}
        <section className="py-20 lg:py-28">
          <div className="container mx-auto px-4">
            <div className="text-center max-w-2xl mx-auto mb-14">
              <p className="text-sm font-semibold text-primary uppercase tracking-widest mb-3">
                Loved by Nigerians
              </p>
              <h2 className="text-3xl sm:text-4xl lg:text-5xl font-display font-bold tracking-tight mb-4">
                Don't just take our word for it.
              </h2>
            </div>

            <div className="grid md:grid-cols-3 gap-6 max-w-6xl mx-auto">
              {[
                { name: "Adaeze O.", role: "Lagos", quote: "PulsePay saved my night when NEPA took light. Bought a token in 10 seconds and we got light back. Magic!" },
                { name: "Tunde A.", role: "Abuja", quote: "I love the discount on data. Buying my MTN bundle here is cheaper than the USSD code. No cap." },
                { name: "Chinaza E.", role: "Port Harcourt", quote: "Renewed my DSTV from bed. Clean app, easy to use. My go-to for everything bills." },
              ].map((t) => (
                <div key={t.name} className="bg-card p-6 rounded-2xl border border-border/60">
                  <div className="flex items-center gap-1 mb-3">
                    {[...Array(5)].map((_, i) => (
                      <Star key={i} className="w-4 h-4 fill-yellow-500 text-yellow-500" />
                    ))}
                  </div>
                  <p className="text-foreground/90 mb-5 leading-relaxed">"{t.quote}"</p>
                  <div className="flex items-center gap-3">
                    <div className="w-10 h-10 rounded-full bg-gradient-to-br from-primary to-accent flex items-center justify-center text-white font-bold">
                      {t.name[0]}
                    </div>
                    <div>
                      <p className="font-bold text-sm">{t.name}</p>
                      <p className="text-xs text-muted-foreground">{t.role}</p>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </section>

        {/* CTA */}
        <section className="py-16 lg:py-20">
          <div className="container mx-auto px-4">
            <div className="relative overflow-hidden rounded-3xl bg-gradient-to-br from-primary via-primary to-accent p-10 sm:p-14 lg:p-20 text-center shadow-2xl shadow-primary/30">
              <div className="absolute top-0 right-0 w-72 h-72 bg-white/10 rounded-full -mr-32 -mt-32 blur-3xl" />
              <div className="absolute bottom-0 left-0 w-72 h-72 bg-white/10 rounded-full -ml-32 -mb-32 blur-3xl" />

              <div className="relative z-10 max-w-2xl mx-auto">
                <Lock className="w-10 h-10 mx-auto mb-5 text-white/90" />
                <h2 className="text-3xl sm:text-4xl lg:text-5xl font-display font-bold text-white mb-4">
                  Ready to ditch the queues?
                </h2>
                <p className="text-white/80 text-lg mb-8">
                  Join thousands of Nigerians paying smarter, faster and cheaper with PulsePay.
                </p>
                <Link href="/signup">
                  <Button
                    size="lg"
                    className="rounded-full text-base h-14 px-10 bg-white text-primary hover:bg-white/90 font-bold shadow-xl"
                    data-testid="button-cta-getstarted"
                  >
                    Create Free Account
                    <ArrowRight className="ml-2 w-5 h-5" />
                  </Button>
                </Link>
              </div>
            </div>
          </div>
        </section>
      </main>

      {/* FOOTER */}
      <footer className="border-t border-border/60 py-10">
        <div className="container mx-auto px-4">
          <div className="flex flex-col md:flex-row items-center justify-between gap-4">
            <div className="flex items-center gap-3">
              <Logo />
            </div>
            <p className="text-sm text-muted-foreground text-center">
              &copy; 2026 PulsePay. Built for Nigeria. All rights reserved.
            </p>
            <div className="flex items-center gap-4 text-sm text-muted-foreground">
              <a href="/privacy" data-testid="link-footer-privacy" className="hover:text-foreground transition-colors">Privacy</a>
              <a href="/terms" data-testid="link-footer-terms" className="hover:text-foreground transition-colors">Terms</a>
              <a href="/support" data-testid="link-footer-support" className="hover:text-foreground transition-colors">Support</a>
            </div>
          </div>
        </div>
      </footer>
    </div>
  );
}
