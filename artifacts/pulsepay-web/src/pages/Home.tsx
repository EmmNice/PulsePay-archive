import { useAuth } from "@/hooks/use-auth";
import { useEffect, useState, lazy } from "react";
import { Button } from "@/components/ui/button";
import {
  ArrowRight,
  ShieldCheck,
  Zap,
  Smartphone,
  CreditCard,
  CheckCircle2,
  Lock,
  Clock,
  ArrowLeftRight,
  PiggyBank,
  Banknote,
  Globe,
  TrendingUp,
  ChevronDown,
  Menu,
  X,
  Send,
  MessageSquare,
  Hand,
  LockKeyhole,
  Flag,
  // Added for the Security & protection section: `Bell` for alerts and control, `ShieldAlert`
  // for automated prevention, `BadgeCheck` for what we refuse to keep.
  Bell,
  ShieldAlert,
  BadgeCheck,
} from "lucide-react";
/*
 * Lazy, and this one line was worth ~300 KB on the critical path.
 *
 * `Home` is one of only four EAGER routes in `CustomerApp.tsx` — correctly, because it
 * is the unauthenticated landing page and must paint immediately. But it renders
 * `<Dashboard/>` for an authenticated visitor at `/`, and it imported it STATICALLY.
 *
 * That silently collapsed the `lazy(() => import("@/pages/Dashboard"))` in
 * `CustomerApp.tsx`: Rollup had to place Dashboard — plus `components/Layout`,
 * `date-fns` and `framer-motion` — into the entry chunk, because an eager module
 * depends on them. Verified: there was no `Dashboard-*.js` among the 73 emitted
 * chunks, and the entry chunk was 759,709 bytes.
 *
 * So an anonymous visitor on 3G downloaded the entire authenticated dashboard and app
 * chrome before the marketing hero painted, and the `lazy()` next door looked like it
 * was doing its job.
 *
 * The `Suspense` boundary that catches this already exists in `CustomerApp.tsx`,
 * wrapping the whole `<Switch>`, so no fallback is needed here.
 */
const Dashboard = lazy(() => import("./Dashboard"));
import { Logo } from "@/components/Logo";
import { motion, AnimatePresence } from "framer-motion";
import { Link } from "wouter";
import { useToast } from "@/hooks/use-toast";
/*
 * The enquiry submission, shared with the /contact page.
 *
 * This page used to build the request itself, against an endpoint that no longer exists. Two copies
 * of one network call is how that happened, so there is one copy now — see
 * `features/support/publicEnquiry.ts`. `API_BASE` and `toUserMessage` moved in there with it.
 */
import {
  enquiryReceivedMessage,
  PUBLIC_ENQUIRY_TYPES,
  submitPublicEnquiry,
} from "@/features/support/publicEnquiry";

// ── Animated counter ──────────────────────────────────────────────────────────
function Counter({ to, suffix = "" }: { to: number; suffix?: string }) {
  const [count, setCount] = useState(0);
  useEffect(() => {
    let start = 0;
    const step = Math.ceil(to / 60);
    const timer = setInterval(() => {
      start += step;
      if (start >= to) { setCount(to); clearInterval(timer); }
      else setCount(start);
    }, 24);
    return () => clearInterval(timer);
  }, [to]);
  return <>{count.toLocaleString()}{suffix}</>;
}

/**
 * How each enquiry type is coloured HERE. The types themselves come from the shared module.
 *
 * The old list defined the options inline, and its `value`s were `info` / `success` / `warning` /
 * `alert` — semantic colour names, posted to the server as the issue type. So the choice a sender
 * made carried nothing the support queue could route on, and the styling was doing double duty as
 * data. The values are real taxonomy ids now, and this map is only about appearance.
 */
const TYPE_STYLES: Record<string, { color: string; bg: string; border: string }> = {
  question: { color: "text-info", bg: "bg-info-surface", border: "border-info" },
  feedback: { color: "text-success", bg: "bg-success-surface", border: "border-success" },
  account: { color: "text-warning", bg: "bg-warning-surface", border: "border-warning" },
  security: { color: "text-destructive", bg: "bg-destructive-surface", border: "border-destructive" },
};

export default function Home() {
  const { isAuthenticated, isLoading } = useAuth();
  const { toast } = useToast();
  const [mobileOpen, setMobileOpen] = useState(false);
  const [faqOpen, setFaqOpen] = useState<number | null>(null);

  /*
   * `name` is in here now, and its absence was half of a reported bug.
   *
   * This form posted to `/api/support/public-ticket` — a legacy endpoint that has since been
   * DELETED from the server, so every submission from the landing page was answered with
   * `404 {"message":"Endpoint not found"}`. Reported exactly that way: "the landing page form still
   * not working, endpoint can't be found".
   *
   * The `/contact` page was migrated to `/api/support/contact` and this one was left behind, which
   * is what two copies of the same network call eventually produce. Both now go through
   * `submitPublicEnquiry`, so there is one place that knows where an enquiry goes.
   *
   * The new endpoint REQUIRES a name — it answers 400 without one — and it is the right thing to
   * ask for anyway: the case it opens is addressed to a person, and an agent replying to "you@…"
   * with no name to use is starting from behind.
   */
  const [contactForm, setContactForm] = useState({
    name: "",
    email: "",
    type: "question",
    title: "",
    message: "",
  });
  const [contactSubmitting, setContactSubmitting] = useState(false);

  const contactIncomplete =
    !contactForm.name || !contactForm.email || !contactForm.title || !contactForm.message;

  async function handleContactSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (contactIncomplete) return;
    setContactSubmitting(true);
    try {
      const result = await submitPublicEnquiry({
        name: contactForm.name,
        email: contactForm.email,
        type: contactForm.type,
        subject: contactForm.title,
        message: contactForm.message,
      });

      if (!result.ok) {
        // The reason, not a shrug. See `submitPublicEnquiry` for why each class reads differently.
        toast({ title: result.title, description: result.description, variant: "destructive" });
        return;
      }

      toast({
        title: "Message received",
        description: enquiryReceivedMessage(result.reference),
        variant: "success",
      });
      // Cleared only on success, so a rate limit does not cost somebody their message.
      setContactForm({ name: "", email: "", type: "question", title: "", message: "" });
    } finally {
      setContactSubmitting(false);
    }
  }


  if (isLoading) return (
    <div className="flex items-center justify-center min-h-screen">
      <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary" />
    </div>
  );

  if (isAuthenticated) return <Dashboard />;

  const features = [
    {
      icon: ArrowLeftRight,
      color: "bg-primary",
      light: "bg-primary-surface",
      accent: "text-primary",
      title: "Instant Transfers",
      desc: "Send and receive money to any bank account in Nigeria within seconds — no hidden charges.",
    },
    {
      icon: CreditCard,
      color: "bg-destructive",
      light: "bg-destructive-surface",
      accent: "text-destructive",
      title: "Virtual Dollar Card",
      desc: "Create a USD virtual card and pay on any international website — Netflix, Shopify, Amazon and more.",
    },
    {
      icon: PiggyBank,
      color: "bg-success",
      light: "bg-success-surface",
      accent: "text-success",
      title: "Discipline Vault",
      desc: "Lock money away in your Vault to avoid impulse spending. Funds stay hidden until you choose to release them — your willpower, backed by tech.",
    },
    {
      icon: Smartphone,
      color: "bg-warning",
      light: "bg-warning-surface",
      accent: "text-warning",
      title: "Airtime & Data",
      desc: "Buy airtime and data bundles for MTN, Glo, Airtel and T2 in seconds.",
    },
    {
      icon: Zap,
      color: "bg-warning",
      light: "bg-warning-surface",
      accent: "text-warning",
      title: "Electricity & Bills",
      desc: "Pay EKEDC, IKEDC, AEDC tokens and cable TV subscriptions like DSTV and GOTV instantly.",
    },
    {
      icon: ShieldCheck,
      color: "bg-success",
      light: "bg-success-surface",
      accent: "text-success",
      title: "Bank-Grade Security",
      desc: "PIN protection, biometric login, OTP verification and real-time fraud monitoring — always on.",
    },
  ];

  const steps = [
    { step: "01", title: "Create your account", desc: "Sign up in under 60 seconds. No paperwork, no queues, no stress." },
    { step: "02", title: "Fund your wallet", desc: "Add money instantly via your debit card or direct bank transfer to your unique account number." },
    { step: "03", title: "Pay freely", desc: "Send money, pay bills, lock funds in the Vault, or spend online with your virtual card — all in one app." },
  ];

  const faqs = [
    { q: "Is PulsePay safe?", a: "Yes. Your identity details and card number are encrypted before they are stored, every payment needs your transfer PIN, and each transaction is screened for fraud as it happens. The money itself is held with a licensed financial institution." },
    { q: "How do I add money to my wallet?", a: "After signing up you'll get a unique virtual bank account number. Transfer from any Nigerian bank to that account and funds reflect instantly." },
    { q: "Are there charges for transfers?", a: "Internal transfers between PulsePay wallets are free. External transfers to other banks may attract a small flat fee, clearly shown before you confirm." },
    { q: "How does the virtual dollar card work?", a: "You create a USD card from the Cards section. Fund it in Naira and it converts automatically. Use the card details to pay on any website that accepts Mastercard or Visa." },
    { q: "What is the Vault?", a: "The Vault is a discipline tool, not a savings account. You lock funds away to remove the temptation of spending them. Locked funds stay hidden until you choose to release them — no interest, no returns, just control." },
  ];

  return (
    <div className="min-h-screen bg-background flex flex-col overflow-x-hidden text-foreground">

      {/* ── Navigation ── */}
      <header className="sticky top-0 z-50 bg-background/80 border-b border-border">
        <div className="max-w-7xl mx-auto px-5 h-16 flex items-center justify-between">
          <Logo />
          <nav className="hidden md:flex items-center gap-8 text-sm font-medium text-muted-foreground">
            <Link href="/features" className="cursor-pointer hover:text-foreground transition-colors">Features</Link>
            <Link href="/how-it-works" className="cursor-pointer hover:text-foreground transition-colors">How it works</Link>
            <Link href="/security" className="cursor-pointer hover:text-foreground transition-colors">Security</Link>
            <Link href="/faq" className="cursor-pointer hover:text-foreground transition-colors">FAQ</Link>
            {/*
              Contact is an ANCHOR, not a route, and it is the only nav item that is.

              This page already carries a complete, working contact form in `<section id="contact">`,
              and nothing linked to it — so pressing "Contact" navigated away to /contact and the
              section below was unreachable except by scrolling the whole page. It behaved like
              leaving the site rather than like opening a section, which is exactly how it read.

              The other four stay as routes on purpose: their landing sections are summaries, while
              /features, /how-it-works, /security and /faq are fuller pages with content that is not
              on this one. Contact is the opposite case — the thing you came to do is right here, and
              sending somebody to a second copy of the same form to do it is a detour.

              A plain `<a>` rather than wouter's `<Link>`: `Link` treats the href as a route and
              would push "#contact" into history as a path, which does not scroll anywhere.
            */}
            <a href="#contact" className="cursor-pointer hover:text-foreground transition-colors">Contact</a>
          </nav>
          <div className="hidden md:flex items-center gap-3">
            <Link href="/login">
              <Button variant="ghost" className="font-semibold text-muted-foreground" data-testid="link-login-nav">Sign in</Button>
            </Link>
            <Link href="/signup">
              <Button className="rounded-full px-6 font-semibold shadow-md " data-testid="link-getstarted-nav">
                Open Account
              </Button>
            </Link>
          </div>
          <button className="md:hidden p-2 rounded-xl hover:bg-muted transition-colors" onClick={() => setMobileOpen(!mobileOpen)}>
            {mobileOpen ? <X className="w-5 h-5" /> : <Menu className="w-5 h-5" />}
          </button>
        </div>
        <AnimatePresence>
          {mobileOpen && (
            <motion.div
              initial={{ opacity: 0, height: 0 }}
              animate={{ opacity: 1, height: "auto" }}
              exit={{ opacity: 0, height: 0 }}
              className="md:hidden border-t border-border bg-background px-5 py-4 space-y-3"
            >
              {[
                { label: "Features", href: "/features" },
                { label: "How it works", href: "/how-it-works" },
                { label: "Security", href: "/security" },
                { label: "FAQ", href: "/faq" },
              ].map((item) => (
                <Link key={item.href} href={item.href} className="block cursor-pointer text-sm font-medium text-muted-foreground py-2" onClick={() => setMobileOpen(false)}>{item.label}</Link>
              ))}
              {/*
                Contact is separated out of the list above because it is an anchor, not a route — see
                the note on the desktop nav. It is a plain `<a>` so the browser scrolls to the section
                on this page; wouter's `<Link>` would treat "#contact" as a path and go nowhere.
              */}
              <a
                href="#contact"
                className="block cursor-pointer text-sm font-medium text-muted-foreground py-2"
                onClick={() => setMobileOpen(false)}
                data-testid="link-contact-section"
              >
                Contact
              </a>
              <div className="pt-2 flex flex-col gap-2">
                <Link href="/login"><Button variant="outline" className="w-full rounded-full font-semibold">Sign in</Button></Link>
                <Link href="/signup"><Button className="w-full rounded-full font-semibold">Open Account</Button></Link>
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </header>

      <main className="flex-1">

        {/* ── HERO ── */}
        <section className="relative overflow-hidden bg-muted pt-16 pb-24 lg:pt-24 lg:pb-36">
          {/* Grid pattern */}
          <div className="absolute inset-0 bg-[linear-gradient(to_right,#e2e8f010_1px,transparent_1px),linear-gradient(to_bottom,#e2e8f010_1px,transparent_1px)] bg-[size:48px_48px]" />
          <div className="absolute top-0 left-1/2 -translate-x-1/2 w-[800px] h-[400px] bg-primary/8 rounded-full blur-3xl" />

          <div className="relative max-w-7xl mx-auto px-5">
            <div className="grid lg:grid-cols-2 gap-16 items-center">

              {/* Left: copy */}
              <motion.div initial={{ opacity: 0, y: 24 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.6 }}>
                <div className="inline-flex items-center gap-2 px-4 py-1.5 rounded-full bg-primary/8 border border-primary/15 text-primary text-xs font-bold mb-7 uppercase tracking-widest">
                  <span className="w-1.5 h-1.5 rounded-full bg-primary animate-pulse" />
                  Nigeria's Modern Digital Wallet
                </div>
                <h1 className="text-5xl sm:text-6xl lg:text-7xl font-display font-extrabold tracking-tight leading-[1.05] mb-6 text-foreground">
                  Your money.{" "}
                  <span className="text-primary">
                    Your pace.
                  </span>{" "}
                  Your power.
                </h1>
                <p className="text-lg sm:text-xl text-muted-foreground max-w-lg leading-relaxed mb-10">
                  Send money, pay bills, buy airtime and data, get a virtual card — all from one clean, fast, secure Nigerian app.
                </p>
                <div className="flex flex-col sm:flex-row gap-3 mb-12">
                  <Link href="/signup" className="w-full sm:w-auto">
                    <Button size="lg" className="w-full sm:w-auto rounded-full text-base h-14 px-9 shadow-xl  font-bold" data-testid="button-hero-getstarted">
                      Open Free Account
                      <ArrowRight className="ml-2 w-5 h-5" />
                    </Button>
                  </Link>
                  <Link href="/login" className="w-full sm:w-auto">
                    <Button size="lg" variant="outline" className="w-full sm:w-auto rounded-full text-base h-14 px-9 border-border font-semibold text-muted-foreground hover:bg-muted" data-testid="button-hero-login">
                      I have an account
                    </Button>
                  </Link>
                </div>
                <div className="flex flex-wrap gap-x-7 gap-y-3">
                  {[
                    { icon: ShieldCheck, text: "Bank-grade encryption", color: "text-success" },
                    { icon: Clock, text: "Instant settlements", color: "text-primary" },
                    { icon: Globe, text: "Virtual cards for online payments", color: "text-primary" },
                  ].map(({ icon: Icon, text, color }) => (
                    <div key={text} className="flex items-center gap-2 text-sm text-muted-foreground">
                      <Icon className={`w-4 h-4 ${color} shrink-0`} />
                      <span>{text}</span>
                    </div>
                  ))}
                </div>
              </motion.div>

              {/* Right: app mockup */}
              <motion.div initial={{ opacity: 0, y: 32 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.7, delay: 0.15 }} className="relative mx-auto max-w-[340px] w-full">
                <div className="absolute inset-0 bg-primary/25 blur-3xl rounded-full -z-10 scale-110" />

                {/* Phone */}
                <div className="relative bg-foreground rounded-2xl p-[10px] shadow-e3 border border-border">
                  <div className="bg-[#0f0f1a] rounded-2xl overflow-hidden">
                    {/* Notch */}
                    <div className="h-8 bg-foreground/95 flex justify-center items-end pb-1">
                      <div className="w-24 h-5 bg-foreground/95 rounded-b-2xl" />
                    </div>
                    {/* Screen */}
                    <div className="bg-[#0f0f1a] px-4 pb-6 space-y-4">
                      {/* Header */}
                      <div className="flex items-center justify-between pt-2">
                        <div>
                          <p className="text-muted-foreground text-micro">Good morning</p>
                          <p className="text-white text-sm font-bold flex items-center gap-1">Tunde <Hand className="w-3 h-3 inline" /></p>
                        </div>
                        <div className="w-8 h-8 rounded-full bg-primary-fill flex items-center justify-center text-primary-foreground text-xs font-bold">T</div>
                      </div>
                      {/* Balance card */}
                      <div className="bg-primary rounded-2xl p-4 relative overflow-hidden">
                        <div className="absolute -top-6 -right-6 w-20 h-20 bg-white/10 rounded-full" />
                        <div className="absolute -bottom-4 -left-4 w-16 h-16 bg-white/5 rounded-full" />
                        <div className="relative">
                          <p className="text-primary-foreground/60 text-micro uppercase tracking-widest mb-1">Total Balance</p>
                          <p className="text-primary-foreground text-2xl font-extrabold tracking-tight">₦248,750</p>
                          <div className="mt-3 flex gap-2">
                            <div className="flex-1 bg-white/15 rounded-xl py-1.5 text-center text-micro font-bold text-primary-foreground">+ Add Money</div>
                            <div className="flex-1 bg-white/15 rounded-xl py-1.5 text-center text-micro font-bold text-primary-foreground">↑ Send</div>
                          </div>
                        </div>
                      </div>
                      {/* Quick actions */}
                      <div className="grid grid-cols-4 gap-2">
                        {[
                          { icon: ArrowLeftRight, label: "Transfer", color: "bg-primary/20 text-primary" },
                          { icon: CreditCard, label: "Card", color: "bg-destructive/20 text-destructive" },
                          { icon: PiggyBank, label: "Vault", color: "bg-success/20 text-success" },
                          { icon: Zap, label: "Bills", color: "bg-warning/20 text-warning" },
                        ].map(({ icon: Icon, label, color }) => (
                          <div key={label} className="flex flex-col items-center gap-1.5">
                            <div className={`w-10 h-10 rounded-xl ${color} flex items-center justify-center`}>
                              <Icon className="w-4 h-4" />
                            </div>
                            <span className="text-micro text-muted-foreground font-semibold">{label}</span>
                          </div>
                        ))}
                      </div>
                      {/* Transactions */}
                      <div>
                        <p className="text-micro font-bold text-muted-foreground uppercase tracking-widest mb-2">Recent</p>
                        <div className="space-y-1.5">
                          {[
                            { label: "Transfer to Bello", sub: "Today, 11:42 AM", amount: "−₦15,000", color: "text-money-out", bg: "bg-primary/15", icon: ArrowLeftRight, ic: "text-primary" },
                            { label: "Wallet Funded", sub: "Today, 09:10 AM", amount: "+₦50,000", color: "text-money-in", bg: "bg-success/15", icon: Banknote, ic: "text-success" },
                          ].map((tx) => (
                            <div key={tx.label} className="flex items-center gap-2.5 bg-white/5 rounded-xl px-3 py-2">
                              <div className={`w-7 h-7 rounded-lg ${tx.bg} flex items-center justify-center shrink-0`}>
                                <tx.icon className={`w-3.5 h-3.5 ${tx.ic}`} />
                              </div>
                              <div className="flex-1 min-w-0">
                                <p className="text-white text-micro font-semibold">{tx.label}</p>
                                <p className="text-muted-foreground text-micro">{tx.sub}</p>
                              </div>
                              <p className={`text-micro font-bold ${tx.color}`}>{tx.amount}</p>
                            </div>
                          ))}
                        </div>
                      </div>
                    </div>
                  </div>
                </div>

                {/* Floating cards */}
                <motion.div animate={{ y: [0, -10, 0] }} transition={{ duration: 3.5, repeat: Infinity }}
                  className="absolute -left-10 top-24 bg-card rounded-2xl shadow-xl border border-card-border px-3.5 py-2.5 flex items-center gap-2.5">
                  <div className="w-8 h-8 bg-success-surface rounded-xl flex items-center justify-center shrink-0">
                    <CheckCircle2 className="w-4 h-4 text-success" />
                  </div>
                  <div>
                    <p className="text-micro text-muted-foreground">Transfer sent</p>
                    <p className="text-xs font-bold text-foreground flex items-center gap-1">₦25,000 <CheckCircle2 className="w-3 h-3 text-success inline" /></p>
                  </div>
                </motion.div>

                <motion.div animate={{ y: [0, 10, 0] }} transition={{ duration: 3.5, repeat: Infinity, delay: 1.2 }}
                  className="absolute -right-10 bottom-36 bg-card rounded-2xl shadow-xl border border-card-border px-3.5 py-2.5 flex items-center gap-2.5">
                  <div className="w-8 h-8 bg-success-surface rounded-xl flex items-center justify-center shrink-0">
                    <TrendingUp className="w-4 h-4 text-success" />
                  </div>
                  <div>
                    <p className="text-micro text-muted-foreground">Discipline Vault</p>
                    <p className="text-xs font-bold text-foreground flex items-center gap-1">Funds locked <LockKeyhole className="w-3 h-3 text-muted-foreground inline" /></p>
                  </div>
                </motion.div>
              </motion.div>
            </div>
          </div>
        </section>

        {/* ── STATS BAR ── */}
        <section className="border-y border-border bg-background py-10">
          <div className="max-w-7xl mx-auto px-5">
            <div className="grid grid-cols-2 md:grid-cols-4 gap-8 text-center">
              {[
                { value: 256, suffix: "-bit", label: "AES encryption", icon: ShieldCheck },
                { value: 4, suffix: " networks", label: "MTN, Glo, Airtel, T2", icon: Smartphone },
                { value: 24, suffix: "/7", label: "Support & delivery", icon: Clock },
                { value: 100, suffix: "%", label: "Digital — no branch visit", icon: TrendingUp },
              ].map(({ value, suffix, label, icon: Icon }) => (
                <div key={label} className="space-y-1">
                  <Icon className="w-5 h-5 text-primary mx-auto mb-2 opacity-70" />
                  <p className="text-2xl sm:text-3xl font-extrabold text-foreground">
                    <Counter to={value} suffix={suffix} />
                  </p>
                  <p className="text-xs text-muted-foreground font-medium">{label}</p>
                </div>
              ))}
            </div>
          </div>
        </section>

        {/* ── FEATURES ── */}
        <section id="features" className="py-24 lg:py-32 bg-muted">
          <div className="max-w-7xl mx-auto px-5">
            <div className="text-center max-w-2xl mx-auto mb-16">
              <p className="text-xs font-bold text-primary uppercase tracking-widest mb-3">Everything in one place</p>
              <h2 className="text-3xl sm:text-4xl lg:text-5xl font-display font-extrabold tracking-tight mb-5 text-foreground">
                Payments built for<br className="hidden sm:block" /> modern Nigerians.
              </h2>
              <p className="text-lg text-muted-foreground leading-relaxed">
                Transfers, airtime, data, electricity and cable TV — all in one app, and all done in seconds.
              </p>
            </div>

            <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-5">
              {features.map((f, i) => (
                <motion.div
                  key={f.title}
                  initial={{ opacity: 0, y: 20 }}
                  whileInView={{ opacity: 1, y: 0 }}
                  viewport={{ once: true }}
                  transition={{ duration: 0.4, delay: i * 0.07 }}
                  className="group bg-card p-7 rounded-2xl border border-card-border hover:border-primary/20 hover:shadow-xl  transition-all duration-300 cursor-default"
                >
                  <div className={`w-12 h-12 ${f.light} rounded-2xl flex items-center justify-center mb-5 group-hover:scale-110 transition-transform duration-300`}>
                    <f.icon className={`w-6 h-6 ${f.accent}`} />
                  </div>
                  <h3 className="text-lg font-bold mb-2 text-foreground">{f.title}</h3>
                  <p className="text-sm text-muted-foreground leading-relaxed">{f.desc}</p>
                </motion.div>
              ))}
            </div>
          </div>
        </section>

        {/* ── HOW IT WORKS ── */}
        <section id="how" className="py-24 lg:py-32 bg-background">
          <div className="max-w-7xl mx-auto px-5">
            <div className="text-center max-w-2xl mx-auto mb-16">
              <p className="text-xs font-bold text-primary uppercase tracking-widest mb-3">Simple process</p>
              <h2 className="text-3xl sm:text-4xl lg:text-5xl font-display font-extrabold tracking-tight mb-5 text-foreground">
                Up and running in minutes.
              </h2>
              <p className="text-lg text-muted-foreground">No bank visit. No long forms. No waiting.</p>
            </div>

            <div className="grid md:grid-cols-3 gap-6 max-w-5xl mx-auto relative">
              <div className="hidden md:block absolute top-14 left-[calc(33%+1rem)] right-[calc(33%+1rem)] h-0.5 bg-primary/30" />
              {steps.map((s, i) => (
                <motion.div
                  key={s.step}
                  initial={{ opacity: 0, y: 20 }}
                  whileInView={{ opacity: 1, y: 0 }}
                  viewport={{ once: true }}
                  transition={{ duration: 0.4, delay: i * 0.12 }}
                  className="relative bg-muted rounded-2xl p-7 border border-border text-center"
                >
                  <div className="w-12 h-12 rounded-2xl bg-primary-fill text-primary-foreground font-extrabold text-lg flex items-center justify-center mx-auto mb-5 shadow-lg ">
                    {String(i + 1).padStart(2, "0")}
                  </div>
                  <h3 className="text-lg font-bold mb-2 text-foreground">{s.title}</h3>
                  <p className="text-sm text-muted-foreground leading-relaxed">{s.desc}</p>
                </motion.div>
              ))}
            </div>
          </div>
        </section>

        {/* ── SECURITY ── */}
        <section id="security" className="py-24 lg:py-32 bg-foreground text-background overflow-hidden relative">
          <div className="absolute inset-0 bg-[radial-gradient(ellipse_at_top_right,hsl(var(--primary)/0.15),transparent_60%)]" />
          <div className="absolute inset-0 bg-[linear-gradient(to_right,#ffffff04_1px,transparent_1px),linear-gradient(to_bottom,#ffffff04_1px,transparent_1px)] bg-[size:48px_48px]" />
          {/*
            ── ONE COLUMN, BECAUSE THERE IS ONE THING TO SAY ─────────────────
            This was a two-column split for as long as the right-hand side had something in it:
            first a fake all-green "Security status" readout, then a five-row checklist that
            restated the left column in shorter words, then three trust chips and a support card.
            The owner removed the last two of those, and the honest consequence is that the
            section no longer has a second column — so it is no longer laid out as though it does.

            A `lg:grid-cols-2` with two chips floating in the right half would read as something
            failed to load. The four points now carry the section on their own, two-up on desktop,
            which also gives each one room to be read rather than skimmed down a narrow rail.
          */}
          <div className="relative max-w-5xl mx-auto px-5">
            <div>
              <motion.div initial={{ opacity: 0, y: 20 }} whileInView={{ opacity: 1, y: 0 }} viewport={{ once: true }} transition={{ duration: 0.6 }} className="max-w-3xl">
                <p className="text-xs font-bold text-primary uppercase tracking-widest mb-4">Security &amp; protection</p>
                <h2 className="text-3xl sm:text-4xl lg:text-5xl font-display font-extrabold tracking-tight mb-6 text-white">
                  Built so you never have to worry about your money.
                </h2>
                <p className="text-white/60 text-lg leading-relaxed mb-12">
                  We handle the heavy lifting behind the scenes so your funds remain safe, traceable, and strictly under your control.
                </p>
              </motion.div>

              <motion.div initial={{ opacity: 0, y: 20 }} whileInView={{ opacity: 1, y: 0 }} viewport={{ once: true }} transition={{ duration: 0.6, delay: 0.1 }}>
                {/*
                  ── OUTCOMES, NOT MECHANISMS ────────────────────────────────────
                  These four used to be "AES-256 encryption", "A PIN on every payment", "Real-time
                  fraud screening", "Your CVV is never kept" — accurate, and written from the
                  engineering side of the glass. A customer does not buy AES-256; they buy knowing
                  they can freeze a card from the bus.

                  Each one still has to be TRUE, which is why two of them read differently from the
                  brief they were written to:

                  · "balances are encrypted" was requested and is not the case. `piiCrypto.ts` covers
                    identity details (BVN, NIN, date of birth, face templates) and card numbers.
                    Balances and ledger rows are plaintext in Postgres. Claiming otherwise is the
                    same defect as the "PCI-DSS Compliant" badge removed from the sign-in panel, so
                    the line names what is actually encrypted and keeps the PIN/CVV promise, which
                    is real: the transfer PIN is bcrypt-hashed (`transferPinHash`) and
                    `migrate_card_pci.ts` destroys stored CVVs outright.

                  · the freeze-and-lock claim is real and worth leading with — `cards/lifecycle.ts`
                    freezes at the issuer, and the fraud engine can do it without being asked.
                */}
                <div className="grid sm:grid-cols-2 gap-x-10 gap-y-8">
                  {[
                    {
                      icon: Bell,
                      title: "Instant alerts & full control",
                      desc: "Get a notification the moment money moves. Freeze a card or stop transfers in one tap, straight from your phone.",
                    },
                    {
                      icon: Lock,
                      title: "Bank-grade data protection",
                      desc: "Your identity details and card numbers are encrypted before they are stored. We never keep raw PINs or CVVs — not even hashed copies of a CVV.",
                    },
                    {
                      icon: ShieldCheck,
                      title: "Strict transfer authorisation",
                      desc: "Every transfer needs your personal PIN, checked on our servers before a naira leaves your account — never on the phone, where it could be bypassed.",
                    },
                    {
                      icon: ShieldAlert,
                      title: "Automated fraud prevention",
                      desc: "Unusual transfer attempts are scored as they happen and refused outright, before the money moves rather than after.",
                    },
                  ].map(({ icon: Icon, title, desc }) => (
                    <div key={title} className="flex items-start gap-4">
                      <div className="w-10 h-10 rounded-xl bg-white/10 flex items-center justify-center shrink-0">
                        <Icon className="w-5 h-5 text-primary" />
                      </div>
                      <div>
                        <p className="font-bold text-white text-sm">{title}</p>
                        <p className="text-white/60 text-xs mt-0.5 leading-relaxed">{desc}</p>
                      </div>
                    </div>
                  ))}
                </div>

                {/*
                  ── TWO CHIPS, DOWN FROM THREE ──────────────────────────────────
                  There were three. "Funds held at a licensed financial institution" was removed on
                  the owner's instruction, and it is worth recording WHY that is the right call
                  rather than a loss, because the sentence was defensible: customer balances do sit
                  with the licensed partner that issues the accounts.

                  But it is the one claim of the three a reader could reasonably hear as deposit
                  insurance — "licensed institution" invites "so my money is guaranteed" — and that
                  is not a promise this page is in a position to make. Dropping it costs a line of
                  reassurance and removes an implication we would have to defend.

                  The two that remain are narrow, verifiable statements about our own systems:
                  `migrate_card_pci.ts` destroys stored CVVs outright and the transfer PIN is only
                  ever kept bcrypt-hashed, and `piiCrypto.ts` encrypts identity details at rest.

                  Also NOT here, from an earlier brief: an NDPR compliance badge (NDPR appears
                  nowhere in this repository — no registration, no DPO record, and it would be the
                  same unbacked regulatory claim as the "PCI-DSS Compliant" badge removed from the
                  sign-in panel), and a "Secure Infrastructure Partner certification" (naming the
                  partner in rendered copy is forbidden by `no-vendor-names-in-ui.test.ts`, and
                  "certification" asserts an attestation nobody holds).
                */}
                <div className="mt-12 flex flex-wrap gap-2.5">
                  {[
                    { icon: BadgeCheck, label: "PINs and CVVs never stored" },
                    { icon: Lock, label: "Identity data encrypted at rest" },
                  ].map(({ icon: Icon, label }) => (
                    <span
                      key={label}
                      className="inline-flex items-center gap-2 rounded-full border border-white/10 bg-white/5 px-3.5 py-2 text-xs font-semibold text-white/70"
                    >
                      <Icon className="w-3.5 h-3.5 text-primary shrink-0" />
                      {label}
                    </span>
                  ))}
                </div>
              </motion.div>
            </div>
          </div>
        </section>

        {/* ── WHY PULSEPAY ── */}
        <section className="py-24 lg:py-32 bg-background">
          <div className="max-w-7xl mx-auto px-5">
            <div className="text-center max-w-2xl mx-auto mb-16">
              <p className="text-xs font-bold text-primary uppercase tracking-widest mb-3">Why PulsePay</p>
              <h2 className="text-3xl sm:text-4xl lg:text-5xl font-display font-extrabold tracking-tight mb-4 text-foreground">
                Built for the way you actually spend.
              </h2>
              <p className="text-muted-foreground text-lg">
                One secure app for transfers, bills, virtual cards and disciplined saving — no queues, no hidden charges.
              </p>
            </div>
            <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-5">
              {[
                { icon: Zap, title: "Instant by default", desc: "Send money and pay bills in seconds. Funds land immediately, any time of day." },
                { icon: ShieldCheck, title: "Secure by design", desc: "A transfer PIN on every payment, encrypted identity details, and fraud screening on every transaction." },
                { icon: CreditCard, title: "Cards for the whole internet", desc: "Create a USD virtual card to shop and pay for subscriptions online — without exposing your bank details." },
                { icon: PiggyBank, title: "Discipline Vault", desc: "Lock funds away to stop impulse spending, and release them only when you're ready." },
                { icon: Globe, title: "Pay anyone, anywhere", desc: "Transfer to any Nigerian bank, buy airtime and data, and settle bills across all major networks." },
                { icon: Clock, title: "Always on", desc: "24/7 access and support. Your money works on your schedule, not banking hours." },
              ].map((item, i) => (
                <motion.div
                  key={item.title}
                  initial={{ opacity: 0, y: 16 }}
                  whileInView={{ opacity: 1, y: 0 }}
                  viewport={{ once: true }}
                  transition={{ duration: 0.4, delay: i * 0.06 }}
                  className="bg-muted rounded-2xl p-6 border border-border"
                >
                  <div className="w-11 h-11 rounded-xl bg-primary/10 flex items-center justify-center mb-4">
                    <item.icon className="w-5 h-5 text-primary" />
                  </div>
                  <p className="font-bold text-base text-foreground mb-1.5">{item.title}</p>
                  <p className="text-muted-foreground text-sm leading-relaxed">{item.desc}</p>
                </motion.div>
              ))}
            </div>
          </div>
        </section>

        {/* ── FAQ ── */}
        <section id="faq" className="py-24 lg:py-32 bg-muted">
          <div className="max-w-3xl mx-auto px-5">
            <div className="text-center mb-14">
              <p className="text-xs font-bold text-primary uppercase tracking-widest mb-3">Got questions?</p>
              <h2 className="text-3xl sm:text-4xl font-display font-extrabold tracking-tight text-foreground">Frequently asked</h2>
            </div>
            <div className="space-y-3">
              {faqs.map((faq, i) => (
                <div key={i} className="bg-card rounded-2xl border border-card-border overflow-hidden">
                  <button
                    className="w-full flex items-center justify-between px-6 py-4 text-left font-semibold text-foreground text-sm hover:bg-muted transition-colors"
                    onClick={() => setFaqOpen(faqOpen === i ? null : i)}
                    data-testid={`faq-toggle-${i}`}
                  >
                    {faq.q}
                    <ChevronDown className={`w-4 h-4 text-muted-foreground shrink-0 transition-transform ${faqOpen === i ? "rotate-180" : ""}`} />
                  </button>
                  <AnimatePresence>
                    {faqOpen === i && (
                      <motion.div initial={{ height: 0 }} animate={{ height: "auto" }} exit={{ height: 0 }} className="overflow-hidden">
                        <p className="px-6 pb-5 text-sm text-muted-foreground leading-relaxed border-t border-border pt-4">{faq.a}</p>
                      </motion.div>
                    )}
                  </AnimatePresence>
                </div>
              ))}
            </div>
          </div>
        </section>

        {/* ── CONTACT ──
            `scroll-mt-16` matches the sticky header's `h-16`. Without it, anchoring to this section
            scrolls the heading underneath the header and the customer lands on a form with no title,
            which looks like a broken jump rather than a section opening. */}
        <section id="contact" className="scroll-mt-16 py-24 lg:py-32 bg-background">
          <div className="max-w-3xl mx-auto px-5">
            <motion.div
              initial={{ opacity: 0, y: 20 }}
              whileInView={{ opacity: 1, y: 0 }}
              viewport={{ once: true }}
              transition={{ duration: 0.5 }}
            >
              <div className="text-center mb-12">
                <div className="inline-flex items-center justify-center w-14 h-14 rounded-2xl bg-primary/10 mb-5">
                  <MessageSquare className="w-7 h-7 text-primary" />
                </div>
                <p className="text-xs font-bold text-primary uppercase tracking-widest mb-3">Get in touch</p>
                <h2 className="text-3xl sm:text-4xl font-display font-extrabold tracking-tight text-foreground mb-4">
                  Can't log in? We're here.
                </h2>
                <p className="text-muted-foreground text-base leading-relaxed max-w-xl mx-auto">
                  Locked out, got a question, or just want to leave feedback? Send us a message and our support team will respond directly to your email.
                </p>
              </div>

              <form onSubmit={handleContactSubmit} className="bg-muted border border-border rounded-2xl p-8 space-y-5">

                {/* Type selector */}
                <div>
                  <label className="block text-xs font-bold text-muted-foreground uppercase tracking-widest mb-2.5">Message Type</label>
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                    {PUBLIC_ENQUIRY_TYPES.map((t) => {
                      const style = TYPE_STYLES[t.value]!;
                      return (
                        <button
                          key={t.value}
                          type="button"
                          onClick={() => setContactForm(f => ({ ...f, type: t.value }))}
                          data-testid={`contact-type-${t.value}`}
                          className={`px-3 py-2.5 rounded-xl border text-xs font-semibold transition-all ${
                            contactForm.type === t.value
                              ? `${style.bg} ${style.border} ${style.color} shadow-sm`
                              : "bg-card border-border text-muted-foreground hover:border-border-strong"
                          }`}
                        >
                          {t.label}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/*
                  Name — required by the endpoint, and absent from this form until now.

                  The old one posted no name at all, which the current endpoint rejects with a 400.
                  It is the right thing to collect regardless: the case it opens is addressed to a
                  person, and an agent replying with no name to use starts from behind.

                  The placeholder is an instruction, not an invented person. It read "Ada Okonkwo",
                  which was the odd one out in its own form — the fields either side use a generic
                  pattern ("you@example.com") and a question ("What's this about?"). A fabricated full
                  name is worse than both: it reads as sample data left in by mistake, and a name
                  specific enough to belong to somebody invites the question of whose it is.
                */}
                <div>
                  <label htmlFor="contact-name" className="block text-xs font-bold text-muted-foreground uppercase tracking-widest mb-2">
                    Your Name <span className="text-destructive">*</span>
                  </label>
                  <input
                    id="contact-name"
                    type="text"
                    required
                    value={contactForm.name}
                    onChange={e => setContactForm(f => ({ ...f, name: e.target.value }))}
                    placeholder="Your full name"
                    data-testid="input-contact-name"
                    className="w-full px-4 py-3 rounded-xl border border-border bg-card text-foreground text-sm placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-primary/30 focus:border-primary/50 transition-all"
                  />
                </div>

                {/* Email */}
                <div>
                  <label htmlFor="contact-email" className="block text-xs font-bold text-muted-foreground uppercase tracking-widest mb-2">
                    Your Email <span className="text-destructive">*</span>
                  </label>
                  <input
                    id="contact-email"
                    type="email"
                    required
                    value={contactForm.email}
                    onChange={e => setContactForm(f => ({ ...f, email: e.target.value }))}
                    placeholder="you@example.com"
                    data-testid="input-contact-email"
                    className="w-full px-4 py-3 rounded-xl border border-border bg-card text-foreground text-sm placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-primary/30 focus:border-primary/50 transition-all"
                  />
                </div>

                {/* Subject */}
                <div>
                  <label htmlFor="contact-title" className="block text-xs font-bold text-muted-foreground uppercase tracking-widest mb-2">
                    Subject <span className="text-destructive">*</span>
                  </label>
                  <input
                    id="contact-title"
                    type="text"
                    required
                    value={contactForm.title}
                    onChange={e => setContactForm(f => ({ ...f, title: e.target.value }))}
                    placeholder="What's this about?"
                    data-testid="input-contact-title"
                    className="w-full px-4 py-3 rounded-xl border border-border bg-card text-foreground text-sm placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-primary/30 focus:border-primary/50 transition-all"
                  />
                </div>

                {/* Message */}
                <div>
                  <label htmlFor="contact-message" className="block text-xs font-bold text-muted-foreground uppercase tracking-widest mb-2">
                    Message <span className="text-destructive">*</span>
                  </label>
                  <textarea
                    id="contact-message"
                    required
                    rows={5}
                    value={contactForm.message}
                    onChange={e => setContactForm(f => ({ ...f, message: e.target.value }))}
                    placeholder="Describe your issue or question in detail..."
                    data-testid="input-contact-message"
                    className="w-full px-4 py-3 rounded-xl border border-border bg-card text-foreground text-sm placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-primary/30 focus:border-primary/50 transition-all resize-none"
                  />
                </div>

                <Button
                  type="submit"
                  disabled={contactSubmitting || contactIncomplete}
                  className="w-full h-12 rounded-xl font-semibold text-sm"
                  data-testid="button-contact-submit"
                >
                  {contactSubmitting ? (
                    <span className="flex items-center gap-2">
                      <span className="w-4 h-4 border-2 border-white/40 border-t-white rounded-full animate-spin" />
                      Sending…
                    </span>
                  ) : (
                    <span className="flex items-center gap-2">
                      <Send className="w-4 h-4" />
                      Send Message
                    </span>
                  )}
                </Button>

                <p className="text-center text-xs text-muted-foreground">
                  Alternatively, email us directly at{" "}
                  <a href="mailto:support@pulsepay.com.ng" className="text-primary font-medium hover:underline">
                    support@pulsepay.com.ng
                  </a>
                </p>
              </form>
            </motion.div>
          </div>
        </section>

        {/* ── CTA ── */}
        <section className="py-20 lg:py-24 bg-background">
          <div className="max-w-7xl mx-auto px-5">
            <div className="relative overflow-hidden rounded-2xl bg-primary px-10 py-16 sm:px-16 lg:px-20 text-center shadow-e3 ">
              <div className="absolute -top-32 -right-32 w-80 h-80 bg-white/10 rounded-full blur-3xl" />
              <div className="absolute -bottom-32 -left-32 w-80 h-80 bg-white/10 rounded-full blur-3xl" />
              <div className="relative z-10 max-w-xl mx-auto">
                <div className="w-14 h-14 rounded-2xl bg-white/15 flex items-center justify-center mx-auto mb-6">
                  <Banknote className="w-7 h-7 text-white" />
                </div>
                <h2 className="text-3xl sm:text-4xl lg:text-5xl font-display font-extrabold text-white mb-4 tracking-tight">
                  Take control of your money today.
                </h2>
                <p className="text-white/75 text-lg mb-9 leading-relaxed">
                  Transfers, bills, airtime, a dollar card and a vault that holds the line — in one
                  Nigerian app, on your phone.
                </p>
                <Link href="/signup">
                  <Button size="lg" className="rounded-full text-base h-14 px-10 bg-white text-primary hover:bg-white/90 font-bold shadow-xl" data-testid="button-cta-getstarted">
                    Open Your Free Account
                    <ArrowRight className="ml-2 w-5 h-5" />
                  </Button>
                </Link>
                {/*
                  This said "No monthly fees", which the dollar card contradicts: a USD card
                  charges `DEFAULT_CARD_MAINTENANCE_FEE_USD` ($2) every month out of the card's
                  own balance (`cards/fees.ts`). Card creation already discloses it properly on
                  both platforms — web `VirtualCards.tsx` warns it "starts a recurring monthly
                  charge", mobile `create-card.tsx` renders a "Monthly maintenance" row — so the
                  landing page was the one surface telling a customer the opposite.
                  The wallet itself genuinely has no maintenance fee and no minimum balance.
                */}
                <p className="text-white/50 text-xs mt-5">No account maintenance fee, no minimum balance. The dollar card's monthly fee is shown before you create it.</p>
              </div>
            </div>
          </div>
        </section>
      </main>

      {/* ── FOOTER ── */}
      <footer className="border-t border-border bg-background py-12">
        <div className="max-w-7xl mx-auto px-5">
          <div className="grid md:grid-cols-4 gap-10 mb-10">
            <div className="md:col-span-2">
              <Logo />
              <p className="text-sm text-muted-foreground mt-4 max-w-xs leading-relaxed">
                PulsePay is Nigeria's modern digital wallet — built for speed, security and simplicity.
              </p>
            </div>
            <div>
              <p className="text-xs font-bold text-foreground uppercase tracking-widest mb-4">Product</p>
              <div className="space-y-3 text-sm text-muted-foreground">
                <Link href="/features" className="block cursor-pointer hover:text-foreground transition-colors">Features</Link>
                <Link href="/security" className="block cursor-pointer hover:text-foreground transition-colors">Security</Link>
                <Link href="/faq" className="block cursor-pointer hover:text-foreground transition-colors">FAQ</Link>
                <Link href="/contact" className="block cursor-pointer hover:text-foreground transition-colors">Contact Us</Link>
              </div>
            </div>
            <div>
              <p className="text-xs font-bold text-foreground uppercase tracking-widest mb-4">Legal</p>
              <div className="space-y-3 text-sm text-muted-foreground">
                <a href="/privacy" className="block hover:text-foreground transition-colors" data-testid="link-footer-privacy">Privacy Policy</a>
                <a href="/terms" className="block hover:text-foreground transition-colors" data-testid="link-footer-terms">Terms of Service</a>
                {/* Public footer: /support is a ProtectedRoute, so a visitor
                    clicking it was bounced to the login screen. /contact is the
                    public path. */}
                <a href="/contact" className="block hover:text-foreground transition-colors" data-testid="link-footer-support">Support</a>
              </div>
            </div>
          </div>
          <div className="border-t border-border pt-7 flex flex-col sm:flex-row items-center justify-between gap-3">
            <p className="text-xs text-muted-foreground">&copy; {new Date().getFullYear()} PulsePay. A product of ENICE Group Technology. All rights reserved.</p>
            <p className="text-xs text-muted-foreground/60 flex items-center gap-1">Built for Nigeria <Flag className="w-3 h-3 text-success inline" /></p>
          </div>
        </div>
      </footer>
    </div>
  );
}
