import { useAuth } from "@/hooks/use-auth";
import { useState, lazy } from "react";
import { Menu, Send, X } from "lucide-react";
const Dashboard = lazy(() => import("./Dashboard"));
import { Logo } from "@/components/Logo";
import { motion, AnimatePresence } from "framer-motion";
import { Link } from "wouter";
import { useToast } from "@/hooks/use-toast";
import {
  enquiryReceivedMessage,
  PUBLIC_ENQUIRY_TYPES,
  submitPublicEnquiry,
} from "@/features/support/publicEnquiry";
import { COMPANY, CONTACT, NAV } from "@/features/marketing/content";
import { FaqSection, SiteFooter, SmartLink, SupportSection } from "@/features/marketing/Sections";
import {
  LandingApp,
  LandingEverywhere,
  LandingFeePanel,
  LandingFootnotes,
  LandingHero,
  LandingHeroCards,
  LandingMission,
  LandingSafety,
  LandingTrust,
  LandingUseCases,
} from "@/features/marketing/Landing";

const TYPE_STYLES: Record<string, { color: string; bg: string; border: string }> = {
  question: { color: "text-info", bg: "bg-info-surface", border: "border-info" },
  feedback: { color: "text-success", bg: "bg-success-surface", border: "border-success" },
  account: { color: "text-warning", bg: "bg-warning-surface", border: "border-warning" },
  security: { color: "text-destructive", bg: "bg-destructive-surface", border: "border-destructive" },
};

const FIELD =
  "w-full rounded-xl border-2 border-mk-line bg-mk-page px-4 py-3 text-body text-foreground placeholder:text-muted-foreground focus:border-foreground focus:outline-none";
const LABEL = "mb-2 block text-label font-semibold text-foreground";

/**
 * The public landing page. Sections and their copy live in features/marketing; this file owns
 * only the page frame (header, mobile menu) and the contact form, whose behaviour is pinned by
 * landing-contact-opens-in-place.test.ts and contact-form-reports-the-real-failure.test.ts.
 */
export default function Home() {
  const { isAuthenticated, isLoading } = useAuth();
  const { toast } = useToast();
  const [mobileOpen, setMobileOpen] = useState(false);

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
        toast({ title: result.title, description: result.description, variant: "destructive" });
        return;
      }

      toast({
        title: "Message received",
        description: enquiryReceivedMessage(result.reference),
        variant: "success",
      });
      setContactForm({ name: "", email: "", type: "question", title: "", message: "" });
    } finally {
      setContactSubmitting(false);
    }
  }

  if (isLoading) return (
    <div className="flex min-h-screen items-center justify-center">
      <div className="h-8 w-8 animate-spin rounded-full border-b-2 border-primary" />
    </div>
  );

  if (isAuthenticated) return <Dashboard />;

  return (
    <div className="flex min-h-screen flex-col overflow-x-hidden bg-mk-page text-foreground">
      <header className="sticky top-0 z-50 border-b border-mk-hero-ink/10 bg-mk-hero">
        <div className="mk-container flex h-16 items-center justify-between gap-6">
          <div className="flex items-center gap-10">
            <Logo tone="onBrand" />
            <nav className="hidden items-center gap-7 text-body-strong text-mk-hero-ink lg:flex" aria-label="Main">
              {NAV.links.map((item) =>
                item.href.startsWith("#") ? (
                  <a key={item.href} href={item.href} className="hover:underline hover:underline-offset-4">{item.label}</a>
                ) : (
                  <Link key={item.href} href={item.href} className="hover:underline hover:underline-offset-4">{item.label}</Link>
                ),
              )}
              <a href="#contact" className="hover:underline hover:underline-offset-4">Contact</a>
            </nav>
          </div>
          <div className="hidden items-center gap-2 lg:flex">
            <Link href="/login" className="mk-pill mk-pill-sm text-mk-hero-ink hover:bg-mk-ink/10" data-testid="link-login-nav">
              {NAV.signIn}
            </Link>
            <Link href="/signup" className="mk-pill mk-pill-sm bg-mk-ink text-mk-on-ink hover:bg-foreground/90" data-testid="link-getstarted-nav">
              {NAV.signUp}
            </Link>
          </div>
          <button
            type="button"
            className="tap-target flex items-center justify-center rounded-full text-mk-hero-ink hover:bg-mk-ink/10 lg:hidden"
            onClick={() => setMobileOpen(!mobileOpen)}
            aria-label={mobileOpen ? "Close menu" : "Open menu"}
            aria-expanded={mobileOpen}
          >
            {mobileOpen ? <X className="h-6 w-6" /> : <Menu className="h-6 w-6" />}
          </button>
        </div>
        <AnimatePresence>
          {mobileOpen && (
            <motion.div
              initial={{ opacity: 0, height: 0 }}
              animate={{ opacity: 1, height: "auto" }}
              exit={{ opacity: 0, height: 0 }}
              className="overflow-hidden border-t border-mk-hero-ink/10 bg-mk-page lg:hidden"
            >
              <div className="mk-container space-y-1 py-4">
                {NAV.links.map((item) => (
                  <SmartLink key={item.href} href={item.href} onClick={() => setMobileOpen(false)} className="block rounded-xl px-3 py-3 text-heading text-foreground hover:bg-mk-subtle">
                    {item.label}
                  </SmartLink>
                ))}
                <a
                  href="#contact"
                  className="block rounded-xl px-3 py-3 text-heading text-foreground hover:bg-mk-subtle"
                  onClick={() => setMobileOpen(false)}
                  data-testid="link-contact-section"
                >
                  Contact
                </a>
                <div className="grid grid-cols-2 gap-3 pt-3">
                  <Link href="/login" className="mk-pill border-2 border-mk-ink text-foreground">{NAV.signIn}</Link>
                  <Link href="/signup" className="mk-pill bg-mk-ink text-mk-on-ink">{NAV.signUp}</Link>
                </div>
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </header>

      <main className="flex-1">
        <LandingHero />
        <LandingHeroCards />
        <LandingFeePanel />
        <LandingTrust />
        <LandingUseCases />
        <LandingSafety />
        <LandingApp />
        <LandingMission />
        <SupportSection />
        <FaqSection />

        <section id="contact" className="scroll-mt-16 mk-section bg-mk-page">
          <div className="mk-container grid gap-12 lg:grid-cols-5 lg:gap-16">
            <div className="lg:col-span-2">
              <p className="mk-eyebrow text-accent-foreground">{CONTACT.eyebrow}</p>
              <h2 className="mk-display-lg mt-3 text-foreground">{CONTACT.title}</h2>
              <p className="mk-lede mt-5 text-muted-foreground">{CONTACT.lede}</p>
              <p className="mt-6 text-body text-muted-foreground">
                {CONTACT.alt}{" "}
                <a href={`mailto:${COMPANY.supportEmail}`} className="font-semibold text-foreground underline underline-offset-4">
                  {COMPANY.supportEmail}
                </a>
              </p>
            </div>

            <form onSubmit={handleContactSubmit} className="mk-panel space-y-5 bg-mk-subtle p-6 sm:p-8 lg:col-span-3">
              <div>
                <span className={LABEL}>Message type</span>
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                  {PUBLIC_ENQUIRY_TYPES.map((t) => {
                    const style = TYPE_STYLES[t.value]!;
                    return (
                      <button
                        key={t.value}
                        type="button"
                        onClick={() => setContactForm(f => ({ ...f, type: t.value }))}
                        data-testid={`contact-type-${t.value}`}
                        aria-pressed={contactForm.type === t.value}
                        className={`min-h-tap rounded-full border-2 px-3 text-label font-semibold transition-colors ${
                          contactForm.type === t.value
                            ? `${style.bg} ${style.border} ${style.color}`
                            : "border-mk-line bg-mk-page text-muted-foreground hover:border-foreground"
                        }`}
                      >
                        {t.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="grid gap-5 sm:grid-cols-2">
                <div>
                  <label htmlFor="contact-name" className={LABEL}>Your name</label>
                  <input
                    id="contact-name"
                    type="text"
                    required
                    value={contactForm.name}
                    onChange={e => setContactForm(f => ({ ...f, name: e.target.value }))}
                    placeholder="Your full name"
                    data-testid="input-contact-name"
                    className={FIELD}
                  />
                </div>
                <div>
                  <label htmlFor="contact-email" className={LABEL}>Your email</label>
                  <input
                    id="contact-email"
                    type="email"
                    required
                    value={contactForm.email}
                    onChange={e => setContactForm(f => ({ ...f, email: e.target.value }))}
                    placeholder="you@example.com"
                    data-testid="input-contact-email"
                    className={FIELD}
                  />
                </div>
              </div>

              <div>
                <label htmlFor="contact-title" className={LABEL}>Subject</label>
                <input
                  id="contact-title"
                  type="text"
                  required
                  value={contactForm.title}
                  onChange={e => setContactForm(f => ({ ...f, title: e.target.value }))}
                  placeholder="What's this about?"
                  data-testid="input-contact-title"
                  className={FIELD}
                />
              </div>

              <div>
                <label htmlFor="contact-message" className={LABEL}>Message</label>
                <textarea
                  id="contact-message"
                  required
                  rows={5}
                  value={contactForm.message}
                  onChange={e => setContactForm(f => ({ ...f, message: e.target.value }))}
                  placeholder="Tell us what happened, and we'll take it from there."
                  data-testid="input-contact-message"
                  className={`${FIELD} resize-none`}
                />
              </div>

              <button
                type="submit"
                disabled={contactSubmitting || contactIncomplete}
                className="mk-pill mk-pill-lg w-full bg-mk-ink text-mk-on-ink hover:bg-foreground/90 disabled:opacity-50"
                data-testid="button-contact-submit"
              >
                {contactSubmitting ? (
                  <>
                    <span className="h-4 w-4 animate-spin rounded-full border-2 border-mk-on-ink/40 border-t-mk-on-ink" />
                    {CONTACT.sending}
                  </>
                ) : (
                  <>
                    <Send className="h-4 w-4" /> {CONTACT.submit}
                  </>
                )}
              </button>
            </form>
          </div>
        </section>

        <LandingEverywhere />
        <LandingFootnotes />
      </main>

      <SiteFooter />
    </div>
  );
}
