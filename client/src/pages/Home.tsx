import { useAuth } from "@/hooks/use-auth";
import { useEffect, useState } from "react";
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
  ArrowLeftRight,
  PiggyBank,
  Banknote,
  Globe,
  Users,
  TrendingUp,
  ChevronDown,
  Menu,
  X,
  Send,
  MessageSquare,
} from "lucide-react";
import Dashboard from "./Dashboard";
import { Logo } from "@/components/Logo";
import { motion, AnimatePresence } from "framer-motion";
import { Link } from "wouter";
import { useToast } from "@/hooks/use-toast";
import { API_BASE } from "@/lib/queryClient";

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

const TICKET_TYPES = [
  { value: "info",    label: "General Inquiry",   color: "text-blue-600",   bg: "bg-blue-50",   border: "border-blue-200" },
  { value: "success", label: "Positive Feedback",  color: "text-emerald-600", bg: "bg-emerald-50", border: "border-emerald-200" },
  { value: "warning", label: "Account Issue",      color: "text-amber-600",  bg: "bg-amber-50",  border: "border-amber-200" },
  { value: "alert",   label: "Urgent Matter",      color: "text-red-600",    bg: "bg-red-50",    border: "border-red-200" },
];

export default function Home() {
  const { isAuthenticated, isLoading } = useAuth();
  const { toast } = useToast();
  const [mobileOpen, setMobileOpen] = useState(false);
  const [faqOpen, setFaqOpen] = useState<number | null>(null);

  const [contactForm, setContactForm] = useState({ email: "", type: "info", title: "", message: "" });
  const [contactSubmitting, setContactSubmitting] = useState(false);

  async function handleContactSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!contactForm.email || !contactForm.title || !contactForm.message) return;
    setContactSubmitting(true);
    try {
      const res = await fetch(`${API_BASE}/api/support/public-ticket`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(contactForm),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.message || "Submission failed");
      }
      toast({
        title: "Message received",
        description: "Our support team will respond to your email shortly.",
        variant: "success",
      });
      setContactForm({ email: "", type: "info", title: "", message: "" });
    } catch (err: any) {
      toast({
        title: "Submission failed",
        description: err.message || "Please try again or email us directly.",
        variant: "destructive",
      });
    } finally {
      setContactSubmitting(false);
    }
  }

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

  if (isLoading) return (
    <div className="flex items-center justify-center min-h-screen">
      <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary" />
    </div>
  );

  if (isAuthenticated) return <Dashboard />;

  const features = [
    {
      icon: ArrowLeftRight,
      color: "bg-indigo-500",
      light: "bg-indigo-50",
      accent: "text-indigo-600",
      title: "Instant Transfers",
      desc: "Send and receive money to any bank account in Nigeria within seconds — no hidden charges.",
    },
    {
      icon: CreditCard,
      color: "bg-rose-500",
      light: "bg-rose-50",
      accent: "text-rose-600",
      title: "Virtual Dollar Card",
      desc: "Create a USD virtual card and pay on any international website — Netflix, Shopify, Amazon and more.",
    },
    {
      icon: PiggyBank,
      color: "bg-teal-500",
      light: "bg-teal-50",
      accent: "text-teal-600",
      title: "Discipline Vault",
      desc: "Lock money away in your Vault to avoid impulse spending. Funds stay hidden until you choose to release them — your willpower, backed by tech.",
    },
    {
      icon: Smartphone,
      color: "bg-orange-500",
      light: "bg-orange-50",
      accent: "text-orange-600",
      title: "Airtime & Data",
      desc: "Buy airtime and data bundles for MTN, Glo, Airtel and 9mobile in seconds.",
    },
    {
      icon: Zap,
      color: "bg-yellow-500",
      light: "bg-yellow-50",
      accent: "text-yellow-600",
      title: "Electricity & Bills",
      desc: "Pay EKEDC, IKEDC, AEDC tokens and cable TV subscriptions like DSTV and GOTV instantly.",
    },
    {
      icon: ShieldCheck,
      color: "bg-green-500",
      light: "bg-green-50",
      accent: "text-green-600",
      title: "Bank-Grade Security",
      desc: "PIN protection, biometric login, OTP verification and real-time fraud monitoring — always on.",
    },
  ];

  const steps = [
    { step: "01", title: "Create your account", desc: "Sign up in under 60 seconds. No paperwork, no queues, no stress." },
    { step: "02", title: "Fund your wallet", desc: "Add money instantly via your debit card or direct bank transfer to your unique account number." },
    { step: "03", title: "Pay freely", desc: "Send money, pay bills, lock funds in the Vault, or spend online with your virtual card — all in one app." },
  ];

  const testimonials = [
    { name: "Adaeze O.", city: "Lagos", quote: "PulsePay is the only app I need. I pay my electricity, send money to my mum and even buy data — all without leaving one screen." },
    { name: "Tunde A.", city: "Abuja", quote: "The virtual card is a lifesaver. I shop on Amazon and pay subscriptions without my bank card details ever being at risk." },
    { name: "Chinaza E.", city: "Port Harcourt", quote: "The Vault feature is brilliant. I've been setting money aside for a laptop and the lock keeps me from touching it. Highly recommend." },
    { name: "Bayo F.", city: "Ibadan", quote: "Transfers are instant and the interface is very clean. Feels like a proper bank app — but better." },
    { name: "Ngozi K.", city: "Enugu", quote: "I tested PulsePay when I needed to send money at midnight. Money arrived in 5 seconds. I deleted my old app." },
    { name: "Emeka C.", city: "Onitsha", quote: "Customer support is responsive and the app never crashes. That's all I ask for in a fintech and PulsePay delivers." },
  ];

  const faqs = [
    { q: "Is PulsePay safe?", a: "Yes. PulsePay uses 256-bit AES encryption, PIN protection, OTP verification and real-time fraud monitoring. Your funds are secured to bank-grade standards." },
    { q: "How do I add money to my wallet?", a: "After signing up you'll get a unique virtual bank account number. Transfer from any Nigerian bank to that account and funds reflect instantly." },
    { q: "Are there charges for transfers?", a: "Internal transfers between PulsePay wallets are free. External transfers to other banks may attract a small flat fee, clearly shown before you confirm." },
    { q: "How does the virtual dollar card work?", a: "You create a USD card from the Cards section. Fund it in Naira and it converts automatically. Use the card details to pay on any website that accepts Mastercard or Visa." },
    { q: "What is the Vault?", a: "The Vault is a discipline tool, not a savings account. You lock funds away to remove the temptation of spending them. Locked funds stay hidden until you choose to release them — no interest, no returns, just control." },
  ];

  return (
    <div className="min-h-screen bg-white flex flex-col overflow-x-hidden text-slate-900">

      {/* ── Navigation ── */}
      <header className="sticky top-0 z-50 bg-white/80 backdrop-blur-xl border-b border-slate-100">
        <div className="max-w-7xl mx-auto px-5 h-16 flex items-center justify-between">
          <Logo />
          <nav className="hidden md:flex items-center gap-8 text-sm font-medium text-slate-600">
            <a href="#features" className="hover:text-slate-900 transition-colors">Features</a>
            <a href="#how" className="hover:text-slate-900 transition-colors">How it works</a>
            <a href="#security" className="hover:text-slate-900 transition-colors">Security</a>
            <a href="#faq" className="hover:text-slate-900 transition-colors">FAQ</a>
            <a href="#contact" className="hover:text-slate-900 transition-colors">Contact</a>
          </nav>
          <div className="hidden md:flex items-center gap-3">
            <Link href="/login">
              <Button variant="ghost" className="font-semibold text-slate-700" data-testid="link-login-nav">Sign in</Button>
            </Link>
            <Link href="/signup">
              <Button className="rounded-full px-6 font-semibold shadow-md shadow-primary/20" data-testid="link-getstarted-nav">
                Open Account
              </Button>
            </Link>
          </div>
          <button className="md:hidden p-2 rounded-xl hover:bg-slate-100 transition-colors" onClick={() => setMobileOpen(!mobileOpen)}>
            {mobileOpen ? <X className="w-5 h-5" /> : <Menu className="w-5 h-5" />}
          </button>
        </div>
        <AnimatePresence>
          {mobileOpen && (
            <motion.div
              initial={{ opacity: 0, height: 0 }}
              animate={{ opacity: 1, height: "auto" }}
              exit={{ opacity: 0, height: 0 }}
              className="md:hidden border-t border-slate-100 bg-white px-5 py-4 space-y-3"
            >
              {["Features", "How it works", "Security", "FAQ", "Contact"].map((item) => (
                <a key={item} href={`#${item.toLowerCase().replace(" ", "")}`} className="block text-sm font-medium text-slate-700 py-2" onClick={() => setMobileOpen(false)}>{item}</a>
              ))}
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
        <section className="relative overflow-hidden bg-gradient-to-b from-slate-50 to-white pt-16 pb-24 lg:pt-24 lg:pb-36">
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
                <h1 className="text-5xl sm:text-6xl lg:text-[4.2rem] font-display font-extrabold tracking-tight leading-[1.05] mb-6 text-slate-900">
                  Your money.{" "}
                  <span className="bg-clip-text text-transparent bg-gradient-to-r from-primary to-violet-600">
                    Your pace.
                  </span>{" "}
                  Your power.
                </h1>
                <p className="text-lg sm:text-xl text-slate-500 max-w-lg leading-relaxed mb-10">
                  Send money, pay bills, buy airtime and data, get a virtual card — all from one clean, fast, secure Nigerian app.
                </p>
                <div className="flex flex-col sm:flex-row gap-3 mb-12">
                  <Link href="/signup" className="w-full sm:w-auto">
                    <Button size="lg" className="w-full sm:w-auto rounded-full text-base h-14 px-9 shadow-xl shadow-primary/30 font-bold" data-testid="button-hero-getstarted">
                      Open Free Account
                      <ArrowRight className="ml-2 w-5 h-5" />
                    </Button>
                  </Link>
                  <Link href="/login" className="w-full sm:w-auto">
                    <Button size="lg" variant="outline" className="w-full sm:w-auto rounded-full text-base h-14 px-9 border-slate-200 font-semibold text-slate-700 hover:bg-slate-50" data-testid="button-hero-login">
                      I have an account
                    </Button>
                  </Link>
                </div>
                <div className="flex flex-wrap gap-x-7 gap-y-3">
                  {[
                    { icon: ShieldCheck, text: "Bank-grade encryption", color: "text-green-600" },
                    { icon: Clock, text: "Instant settlements", color: "text-primary" },
                    { icon: Globe, text: "Virtual cards for online payments", color: "text-violet-600" },
                  ].map(({ icon: Icon, text, color }) => (
                    <div key={text} className="flex items-center gap-2 text-sm text-slate-500">
                      <Icon className={`w-4 h-4 ${color} shrink-0`} />
                      <span>{text}</span>
                    </div>
                  ))}
                </div>
              </motion.div>

              {/* Right: app mockup */}
              <motion.div initial={{ opacity: 0, y: 32 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.7, delay: 0.15 }} className="relative mx-auto max-w-[340px] w-full">
                <div className="absolute inset-0 bg-gradient-to-tr from-primary/25 to-violet-500/25 blur-3xl rounded-full -z-10 scale-110" />

                {/* Phone */}
                <div className="relative bg-slate-900 rounded-[2.8rem] p-[10px] shadow-2xl shadow-slate-900/40 border border-slate-700/40">
                  <div className="bg-[#0f0f1a] rounded-[2.3rem] overflow-hidden">
                    {/* Notch */}
                    <div className="h-8 bg-slate-900 flex justify-center items-end pb-1">
                      <div className="w-24 h-5 bg-slate-900 rounded-b-3xl" />
                    </div>
                    {/* Screen */}
                    <div className="bg-[#0f0f1a] px-4 pb-6 space-y-4">
                      {/* Header */}
                      <div className="flex items-center justify-between pt-2">
                        <div>
                          <p className="text-slate-400 text-[10px]">Good morning</p>
                          <p className="text-white text-sm font-bold">Tunde ✌️</p>
                        </div>
                        <div className="w-8 h-8 rounded-full bg-gradient-to-br from-primary to-violet-500 flex items-center justify-center text-white text-xs font-bold">T</div>
                      </div>
                      {/* Balance card */}
                      <div className="bg-gradient-to-br from-primary via-violet-600 to-violet-700 rounded-2xl p-4 relative overflow-hidden">
                        <div className="absolute -top-6 -right-6 w-20 h-20 bg-white/10 rounded-full" />
                        <div className="absolute -bottom-4 -left-4 w-16 h-16 bg-white/5 rounded-full" />
                        <div className="relative">
                          <p className="text-white/60 text-[9px] uppercase tracking-widest mb-1">Total Balance</p>
                          <p className="text-white text-2xl font-extrabold tracking-tight">₦248,750</p>
                          <div className="mt-3 flex gap-2">
                            <div className="flex-1 bg-white/15 rounded-xl py-1.5 text-center text-[9px] font-bold text-white">+ Add Money</div>
                            <div className="flex-1 bg-white/15 rounded-xl py-1.5 text-center text-[9px] font-bold text-white">↑ Send</div>
                          </div>
                        </div>
                      </div>
                      {/* Quick actions */}
                      <div className="grid grid-cols-4 gap-2">
                        {[
                          { icon: ArrowLeftRight, label: "Transfer", color: "bg-indigo-500/20 text-indigo-400" },
                          { icon: CreditCard, label: "Card", color: "bg-rose-500/20 text-rose-400" },
                          { icon: PiggyBank, label: "Vault", color: "bg-teal-500/20 text-teal-400" },
                          { icon: Zap, label: "Bills", color: "bg-yellow-500/20 text-yellow-400" },
                        ].map(({ icon: Icon, label, color }) => (
                          <div key={label} className="flex flex-col items-center gap-1.5">
                            <div className={`w-10 h-10 rounded-xl ${color} flex items-center justify-center`}>
                              <Icon className="w-4 h-4" />
                            </div>
                            <span className="text-[8px] text-slate-400 font-semibold">{label}</span>
                          </div>
                        ))}
                      </div>
                      {/* Transactions */}
                      <div>
                        <p className="text-[9px] font-bold text-slate-500 uppercase tracking-widest mb-2">Recent</p>
                        <div className="space-y-1.5">
                          {[
                            { label: "Transfer to Bello", sub: "Today, 11:42 AM", amount: "−₦15,000", color: "text-red-400", bg: "bg-indigo-500/15", icon: ArrowLeftRight, ic: "text-indigo-400" },
                            { label: "Wallet Funded", sub: "Today, 09:10 AM", amount: "+₦50,000", color: "text-green-400", bg: "bg-green-500/15", icon: Banknote, ic: "text-green-400" },
                          ].map((tx) => (
                            <div key={tx.label} className="flex items-center gap-2.5 bg-white/5 rounded-xl px-3 py-2">
                              <div className={`w-7 h-7 rounded-lg ${tx.bg} flex items-center justify-center shrink-0`}>
                                <tx.icon className={`w-3.5 h-3.5 ${tx.ic}`} />
                              </div>
                              <div className="flex-1 min-w-0">
                                <p className="text-white text-[10px] font-semibold">{tx.label}</p>
                                <p className="text-slate-500 text-[8px]">{tx.sub}</p>
                              </div>
                              <p className={`text-[10px] font-bold ${tx.color}`}>{tx.amount}</p>
                            </div>
                          ))}
                        </div>
                      </div>
                    </div>
                  </div>
                </div>

                {/* Floating cards */}
                <motion.div animate={{ y: [0, -10, 0] }} transition={{ duration: 3.5, repeat: Infinity }}
                  className="absolute -left-10 top-24 bg-white rounded-2xl shadow-xl border border-slate-100 px-3.5 py-2.5 flex items-center gap-2.5">
                  <div className="w-8 h-8 bg-green-100 rounded-xl flex items-center justify-center shrink-0">
                    <CheckCircle2 className="w-4 h-4 text-green-600" />
                  </div>
                  <div>
                    <p className="text-[10px] text-slate-400">Transfer sent</p>
                    <p className="text-xs font-bold text-slate-800">₦25,000 ✓</p>
                  </div>
                </motion.div>

                <motion.div animate={{ y: [0, 10, 0] }} transition={{ duration: 3.5, repeat: Infinity, delay: 1.2 }}
                  className="absolute -right-10 bottom-36 bg-white rounded-2xl shadow-xl border border-slate-100 px-3.5 py-2.5 flex items-center gap-2.5">
                  <div className="w-8 h-8 bg-teal-100 rounded-xl flex items-center justify-center shrink-0">
                    <TrendingUp className="w-4 h-4 text-teal-600" />
                  </div>
                  <div>
                    <p className="text-[10px] text-slate-400">Discipline Vault</p>
                    <p className="text-xs font-bold text-slate-800">Funds locked 🔒</p>
                  </div>
                </motion.div>
              </motion.div>
            </div>
          </div>
        </section>

        {/* ── STATS BAR ── */}
        <section className="border-y border-slate-100 bg-white py-10">
          <div className="max-w-7xl mx-auto px-5">
            <div className="grid grid-cols-2 md:grid-cols-4 gap-8 text-center">
              {[
                { value: 50000, suffix: "+", label: "Active Users", icon: Users },
                { value: 99, suffix: ".9% uptime", label: "Guaranteed", icon: TrendingUp },
                { value: 4, suffix: " networks", label: "MTN, Glo, Airtel, 9mobile", icon: Smartphone },
                { value: 24, suffix: "/7", label: "Instant Delivery", icon: Clock },
              ].map(({ value, suffix, label, icon: Icon }) => (
                <div key={label} className="space-y-1">
                  <Icon className="w-5 h-5 text-primary mx-auto mb-2 opacity-70" />
                  <p className="text-2xl sm:text-3xl font-extrabold text-slate-900">
                    <Counter to={value} suffix={suffix} />
                  </p>
                  <p className="text-xs text-slate-400 font-medium">{label}</p>
                </div>
              ))}
            </div>
          </div>
        </section>

        {/* ── FEATURES ── */}
        <section id="features" className="py-24 lg:py-32 bg-slate-50">
          <div className="max-w-7xl mx-auto px-5">
            <div className="text-center max-w-2xl mx-auto mb-16">
              <p className="text-xs font-bold text-primary uppercase tracking-widest mb-3">Everything in one place</p>
              <h2 className="text-3xl sm:text-4xl lg:text-5xl font-display font-extrabold tracking-tight mb-5 text-slate-900">
                Payments built for<br className="hidden sm:block" /> modern Nigerians.
              </h2>
              <p className="text-lg text-slate-500 leading-relaxed">
                From instant transfers to easy airtime, data, and utility bills — PulsePay keeps you connected seamlessly.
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
                  className="group bg-white p-7 rounded-2xl border border-slate-100 hover:border-primary/20 hover:shadow-xl hover:shadow-primary/5 transition-all duration-300 cursor-default"
                >
                  <div className={`w-12 h-12 ${f.light} rounded-2xl flex items-center justify-center mb-5 group-hover:scale-110 transition-transform duration-300`}>
                    <f.icon className={`w-6 h-6 ${f.accent}`} />
                  </div>
                  <h3 className="text-lg font-bold mb-2 text-slate-900">{f.title}</h3>
                  <p className="text-sm text-slate-500 leading-relaxed">{f.desc}</p>
                </motion.div>
              ))}
            </div>
          </div>
        </section>

        {/* ── HOW IT WORKS ── */}
        <section id="how" className="py-24 lg:py-32 bg-white">
          <div className="max-w-7xl mx-auto px-5">
            <div className="text-center max-w-2xl mx-auto mb-16">
              <p className="text-xs font-bold text-primary uppercase tracking-widest mb-3">Simple process</p>
              <h2 className="text-3xl sm:text-4xl lg:text-5xl font-display font-extrabold tracking-tight mb-5 text-slate-900">
                Up and running in minutes.
              </h2>
              <p className="text-lg text-slate-500">No bank visit. No long forms. No waiting.</p>
            </div>

            <div className="grid md:grid-cols-3 gap-6 max-w-5xl mx-auto relative">
              <div className="hidden md:block absolute top-14 left-[calc(33%+1rem)] right-[calc(33%+1rem)] h-0.5 bg-gradient-to-r from-primary/30 via-primary to-primary/30" />
              {steps.map((s, i) => (
                <motion.div
                  key={s.step}
                  initial={{ opacity: 0, y: 20 }}
                  whileInView={{ opacity: 1, y: 0 }}
                  viewport={{ once: true }}
                  transition={{ duration: 0.4, delay: i * 0.12 }}
                  className="relative bg-slate-50 rounded-2xl p-7 border border-slate-100 text-center"
                >
                  <div className="w-12 h-12 rounded-2xl bg-primary text-primary-foreground font-extrabold text-lg flex items-center justify-center mx-auto mb-5 shadow-lg shadow-primary/30">
                    {String(i + 1).padStart(2, "0")}
                  </div>
                  <h3 className="text-lg font-bold mb-2 text-slate-900">{s.title}</h3>
                  <p className="text-sm text-slate-500 leading-relaxed">{s.desc}</p>
                </motion.div>
              ))}
            </div>
          </div>
        </section>

        {/* ── SECURITY ── */}
        <section id="security" className="py-24 lg:py-32 bg-slate-900 text-white overflow-hidden relative">
          <div className="absolute inset-0 bg-[radial-gradient(ellipse_at_top_right,hsl(var(--primary)/0.15),transparent_60%)]" />
          <div className="absolute inset-0 bg-[linear-gradient(to_right,#ffffff04_1px,transparent_1px),linear-gradient(to_bottom,#ffffff04_1px,transparent_1px)] bg-[size:48px_48px]" />
          <div className="relative max-w-7xl mx-auto px-5">
            <div className="grid lg:grid-cols-2 gap-16 items-center">
              <motion.div initial={{ opacity: 0, x: -24 }} whileInView={{ opacity: 1, x: 0 }} viewport={{ once: true }} transition={{ duration: 0.6 }}>
                <p className="text-xs font-bold text-primary uppercase tracking-widest mb-4">Your security is our priority</p>
                <h2 className="text-3xl sm:text-4xl lg:text-5xl font-display font-extrabold tracking-tight mb-6 text-white">
                  Trusted by thousands.<br />Protected by design.
                </h2>
                <p className="text-slate-400 text-lg leading-relaxed mb-10">
                  Every naira you hold with PulsePay is protected by multiple layers of security — from the moment you log in to the moment money leaves your wallet.
                </p>
                <div className="space-y-5">
                  {[
                    { icon: Lock, title: "256-bit AES Encryption", desc: "All data — in transit and at rest — is fully encrypted." },
                    { icon: ShieldCheck, title: "PIN + OTP Protection", desc: "Every transaction requires PIN verification and optional 2FA." },
                    { icon: Clock, title: "Real-time Fraud Detection", desc: "Unusual activity triggers instant alerts and automatic blocks." },
                    { icon: CreditCard, title: "Card Masking (PCI DSS)", desc: "Your full card number is never stored or displayed anywhere." },
                  ].map(({ icon: Icon, title, desc }) => (
                    <div key={title} className="flex items-start gap-4">
                      <div className="w-10 h-10 rounded-xl bg-white/10 flex items-center justify-center shrink-0">
                        <Icon className="w-5 h-5 text-primary" />
                      </div>
                      <div>
                        <p className="font-bold text-white text-sm">{title}</p>
                        <p className="text-slate-400 text-xs mt-0.5">{desc}</p>
                      </div>
                    </div>
                  ))}
                </div>
              </motion.div>

              <motion.div initial={{ opacity: 0, x: 24 }} whileInView={{ opacity: 1, x: 0 }} viewport={{ once: true }} transition={{ duration: 0.6, delay: 0.1 }}>
                <div className="bg-white/5 border border-white/10 rounded-3xl p-8 space-y-5">
                  <p className="text-sm font-bold text-slate-300 uppercase tracking-widest">Security status</p>
                  {[
                    { label: "Account Encryption", status: "Active", ok: true },
                    { label: "Transfer PIN", status: "Enabled", ok: true },
                    { label: "Session Protection", status: "Running", ok: true },
                    { label: "Fraud Monitor", status: "Live", ok: true },
                    { label: "Device Binding", status: "Verified", ok: true },
                  ].map(({ label, status, ok }) => (
                    <div key={label} className="flex items-center justify-between py-3 border-b border-white/5 last:border-0">
                      <span className="text-sm text-slate-300">{label}</span>
                      <span className={`text-xs font-bold px-3 py-1 rounded-full ${ok ? "bg-green-500/15 text-green-400" : "bg-red-500/15 text-red-400"}`}>
                        {ok ? "● " : "✕ "}{status}
                      </span>
                    </div>
                  ))}
                </div>
              </motion.div>
            </div>
          </div>
        </section>

        {/* ── TESTIMONIALS ── */}
        <section className="py-24 lg:py-32 bg-white">
          <div className="max-w-7xl mx-auto px-5">
            <div className="text-center max-w-2xl mx-auto mb-16">
              <p className="text-xs font-bold text-primary uppercase tracking-widest mb-3">Real users. Real results.</p>
              <h2 className="text-3xl sm:text-4xl lg:text-5xl font-display font-extrabold tracking-tight mb-4 text-slate-900">
                Loved across Nigeria.
              </h2>
            </div>
            <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-5">
              {testimonials.map((t, i) => (
                <motion.div
                  key={t.name}
                  initial={{ opacity: 0, y: 16 }}
                  whileInView={{ opacity: 1, y: 0 }}
                  viewport={{ once: true }}
                  transition={{ duration: 0.4, delay: i * 0.06 }}
                  className="bg-slate-50 rounded-2xl p-6 border border-slate-100"
                >
                  <div className="flex items-center gap-1 mb-4">
                    {[...Array(5)].map((_, j) => (
                      <Star key={j} className="w-4 h-4 fill-amber-400 text-amber-400" />
                    ))}
                  </div>
                  <p className="text-slate-700 text-sm leading-relaxed mb-5">"{t.quote}"</p>
                  <div className="flex items-center gap-3">
                    <div className="w-9 h-9 rounded-full bg-gradient-to-br from-primary to-violet-500 flex items-center justify-center text-white font-bold text-sm shrink-0">
                      {t.name[0]}
                    </div>
                    <div>
                      <p className="font-bold text-sm text-slate-900">{t.name}</p>
                      <p className="text-xs text-slate-400">{t.city}</p>
                    </div>
                  </div>
                </motion.div>
              ))}
            </div>
          </div>
        </section>

        {/* ── FAQ ── */}
        <section id="faq" className="py-24 lg:py-32 bg-slate-50">
          <div className="max-w-3xl mx-auto px-5">
            <div className="text-center mb-14">
              <p className="text-xs font-bold text-primary uppercase tracking-widest mb-3">Got questions?</p>
              <h2 className="text-3xl sm:text-4xl font-display font-extrabold tracking-tight text-slate-900">Frequently asked</h2>
            </div>
            <div className="space-y-3">
              {faqs.map((faq, i) => (
                <div key={i} className="bg-white rounded-2xl border border-slate-100 overflow-hidden">
                  <button
                    className="w-full flex items-center justify-between px-6 py-4 text-left font-semibold text-slate-800 text-sm hover:bg-slate-50 transition-colors"
                    onClick={() => setFaqOpen(faqOpen === i ? null : i)}
                    data-testid={`faq-toggle-${i}`}
                  >
                    {faq.q}
                    <ChevronDown className={`w-4 h-4 text-slate-400 shrink-0 transition-transform ${faqOpen === i ? "rotate-180" : ""}`} />
                  </button>
                  <AnimatePresence>
                    {faqOpen === i && (
                      <motion.div initial={{ height: 0 }} animate={{ height: "auto" }} exit={{ height: 0 }} className="overflow-hidden">
                        <p className="px-6 pb-5 text-sm text-slate-500 leading-relaxed border-t border-slate-100 pt-4">{faq.a}</p>
                      </motion.div>
                    )}
                  </AnimatePresence>
                </div>
              ))}
            </div>
          </div>
        </section>

        {/* ── CONTACT ── */}
        <section id="contact" className="py-24 lg:py-32 bg-white">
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
                <h2 className="text-3xl sm:text-4xl font-display font-extrabold tracking-tight text-slate-900 mb-4">
                  Can't log in? We're here.
                </h2>
                <p className="text-slate-500 text-base leading-relaxed max-w-xl mx-auto">
                  Locked out, got a question, or just want to leave feedback? Send us a message and our support team will respond directly to your email.
                </p>
              </div>

              <form onSubmit={handleContactSubmit} className="bg-slate-50 border border-slate-200 rounded-3xl p-8 space-y-5">

                {/* Type selector */}
                <div>
                  <label className="block text-xs font-bold text-slate-500 uppercase tracking-widest mb-2.5">Message Type</label>
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                    {TICKET_TYPES.map((t) => (
                      <button
                        key={t.value}
                        type="button"
                        onClick={() => setContactForm(f => ({ ...f, type: t.value }))}
                        data-testid={`contact-type-${t.value}`}
                        className={`px-3 py-2.5 rounded-xl border text-xs font-semibold transition-all ${
                          contactForm.type === t.value
                            ? `${t.bg} ${t.border} ${t.color} shadow-sm`
                            : "bg-white border-slate-200 text-slate-500 hover:border-slate-300"
                        }`}
                      >
                        {t.label}
                      </button>
                    ))}
                  </div>
                </div>

                {/* Email */}
                <div>
                  <label htmlFor="contact-email" className="block text-xs font-bold text-slate-500 uppercase tracking-widest mb-2">
                    Your Email <span className="text-red-500">*</span>
                  </label>
                  <input
                    id="contact-email"
                    type="email"
                    required
                    value={contactForm.email}
                    onChange={e => setContactForm(f => ({ ...f, email: e.target.value }))}
                    placeholder="you@example.com"
                    data-testid="input-contact-email"
                    className="w-full px-4 py-3 rounded-xl border border-slate-200 bg-white text-slate-900 text-sm placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-primary/30 focus:border-primary/50 transition-all"
                  />
                </div>

                {/* Subject */}
                <div>
                  <label htmlFor="contact-title" className="block text-xs font-bold text-slate-500 uppercase tracking-widest mb-2">
                    Subject <span className="text-red-500">*</span>
                  </label>
                  <input
                    id="contact-title"
                    type="text"
                    required
                    value={contactForm.title}
                    onChange={e => setContactForm(f => ({ ...f, title: e.target.value }))}
                    placeholder="What's this about?"
                    data-testid="input-contact-title"
                    className="w-full px-4 py-3 rounded-xl border border-slate-200 bg-white text-slate-900 text-sm placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-primary/30 focus:border-primary/50 transition-all"
                  />
                </div>

                {/* Message */}
                <div>
                  <label htmlFor="contact-message" className="block text-xs font-bold text-slate-500 uppercase tracking-widest mb-2">
                    Message <span className="text-red-500">*</span>
                  </label>
                  <textarea
                    id="contact-message"
                    required
                    rows={5}
                    value={contactForm.message}
                    onChange={e => setContactForm(f => ({ ...f, message: e.target.value }))}
                    placeholder="Describe your issue or question in detail..."
                    data-testid="input-contact-message"
                    className="w-full px-4 py-3 rounded-xl border border-slate-200 bg-white text-slate-900 text-sm placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-primary/30 focus:border-primary/50 transition-all resize-none"
                  />
                </div>

                <Button
                  type="submit"
                  disabled={contactSubmitting || !contactForm.email || !contactForm.title || !contactForm.message}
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

                <p className="text-center text-xs text-slate-400">
                  Alternatively, email us directly at{" "}
                  <a href="mailto:help@pulsepay.com.ng" className="text-primary font-medium hover:underline">
                    help@pulsepay.com.ng
                  </a>
                </p>
              </form>
            </motion.div>
          </div>
        </section>

        {/* ── CTA ── */}
        <section className="py-20 lg:py-24 bg-white">
          <div className="max-w-7xl mx-auto px-5">
            <div className="relative overflow-hidden rounded-3xl bg-gradient-to-br from-primary via-violet-600 to-violet-700 px-10 py-16 sm:px-16 lg:px-20 text-center shadow-2xl shadow-primary/30">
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
                  Join Nigerians already building a smarter, faster, and more secure financial future with PulsePay.
                </p>
                <Link href="/signup">
                  <Button size="lg" className="rounded-full text-base h-14 px-10 bg-white text-primary hover:bg-white/90 font-bold shadow-xl" data-testid="button-cta-getstarted">
                    Open Your Free Account
                    <ArrowRight className="ml-2 w-5 h-5" />
                  </Button>
                </Link>
                <p className="text-white/50 text-xs mt-5">No monthly fees. No minimum balance. Sign up in 60 seconds.</p>
              </div>
            </div>
          </div>
        </section>
      </main>

      {/* ── FOOTER ── */}
      <footer className="border-t border-slate-100 bg-white py-12">
        <div className="max-w-7xl mx-auto px-5">
          <div className="grid md:grid-cols-4 gap-10 mb-10">
            <div className="md:col-span-2">
              <Logo />
              <p className="text-sm text-slate-400 mt-4 max-w-xs leading-relaxed">
                PulsePay is Nigeria's modern digital wallet — built for speed, security and simplicity.
              </p>
            </div>
            <div>
              <p className="text-xs font-bold text-slate-900 uppercase tracking-widest mb-4">Product</p>
              <div className="space-y-3 text-sm text-slate-400">
                <a href="#features" className="block hover:text-slate-700 transition-colors">Features</a>
                <a href="#security" className="block hover:text-slate-700 transition-colors">Security</a>
                <a href="#faq" className="block hover:text-slate-700 transition-colors">FAQ</a>
                <a href="#contact" className="block hover:text-slate-700 transition-colors">Contact Us</a>
              </div>
            </div>
            <div>
              <p className="text-xs font-bold text-slate-900 uppercase tracking-widest mb-4">Legal</p>
              <div className="space-y-3 text-sm text-slate-400">
                <a href="/privacy" className="block hover:text-slate-700 transition-colors" data-testid="link-footer-privacy">Privacy Policy</a>
                <a href="/terms" className="block hover:text-slate-700 transition-colors" data-testid="link-footer-terms">Terms of Service</a>
                <a href="/support" className="block hover:text-slate-700 transition-colors" data-testid="link-footer-support">Support</a>
              </div>
            </div>
          </div>
          <div className="border-t border-slate-100 pt-7 flex flex-col sm:flex-row items-center justify-between gap-3">
            <p className="text-xs text-slate-400">&copy; {new Date().getFullYear()} PulsePay. A product of ENICE Group Technology. All rights reserved.</p>
            <p className="text-xs text-slate-300">Built for Nigeria 🇳🇬</p>
          </div>
        </div>
      </footer>
    </div>
  );
}
