import { useAuth } from "@/hooks/use-auth";
import { useState, lazy } from "react";
import { Menu, Send, X } from "lucide-react";
const Dashboard = lazy(() => import("./Dashboard"));
import { Logo } from "@/components/Logo";
import { motion, AnimatePresence } from "framer-motion";
import { Link } from "wouter";
import { CONTACT, NAV } from "@/features/marketing/content";
import { FaqSection, SiteFooter, SmartLink, SupportSection } from "@/features/marketing/Sections";
import {
  LandingApp,
  LandingEverywhere,
  LandingHero,
  LandingHeroCards,
  LandingMission,
  LandingSafety,
  LandingTrust,
  LandingUseCases,
} from "@/features/marketing/Landing";
import { LandingFin } from "@/features/marketing/FinShowcase";

/**
 * The public landing page. Sections and their copy live in features/marketing; this file owns
 * only the page frame (header, mobile menu) and the contact section. The contact form is on
 * /contact (pages/Contact.tsx).
 */
export default function Home() {
  const { isAuthenticated, isLoading } = useAuth();
  const [mobileOpen, setMobileOpen] = useState(false);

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
        <LandingTrust />
        <LandingUseCases />
        <LandingSafety />
        <LandingApp />
        <LandingFin />
        <LandingMission />
        <SupportSection />
        <FaqSection />

        {/*
          Contact details only. The form itself lives on /contact, so the landing page carries no
          form; this section is what the header's Contact link scrolls to.
        */}
        <section id="contact" className="scroll-mt-16 mk-section bg-mk-page">
          <div className="mk-container flex flex-col gap-8 lg:flex-row lg:items-end lg:justify-between">
            <div className="max-w-2xl">
              <p className="mk-eyebrow text-accent-foreground">{CONTACT.eyebrow}</p>
              <h2 className="mk-display-lg mt-3 text-foreground">{CONTACT.title}</h2>
              <p className="mk-lede mt-5 text-muted-foreground">{CONTACT.lede}</p>
            </div>
            <Link href="/contact" className="mk-pill bg-foreground text-background" data-testid="link-contact-page">
              <Send className="h-4 w-4" /> {CONTACT.submit}
            </Link>
          </div>
        </section>

        <LandingEverywhere />
      </main>

      <SiteFooter />
    </div>
  );
}
