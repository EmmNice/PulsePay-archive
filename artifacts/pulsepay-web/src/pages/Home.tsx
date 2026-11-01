import { useAuth } from "@/hooks/use-auth";
import { useState, lazy } from "react";
import { ArrowRight, Menu, X } from "lucide-react";
const Dashboard = lazy(() => import("./Dashboard"));
import { Logo } from "@/components/Logo";
import { motion, AnimatePresence } from "framer-motion";
import { Link } from "wouter";
import { CONTACT, NAV } from "@/features/marketing/content";
import { SmartLink } from "@/features/marketing/Sections";
import {
  LandingBills,
  LandingCards,
  LandingEveryday,
  LandingFaq,
  LandingFees,
  LandingFinal,
  LandingFooter,
  LandingHero,
  LandingPromise,
  LandingReceive,
  LandingSecurity,
  LandingTrust,
  useLandingReveal,
} from "@/features/marketing/Landing";
import { LandingFin } from "@/features/marketing/FinShowcase";

/** Starts the scroll reveals once the landing sections are on the page. */
function Reveal() {
  useLandingReveal();
  return null;
}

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
    <div className="lp flex min-h-screen flex-col overflow-x-hidden bg-background">
      <header className="lp-nav">
        <div className="lp-wide flex h-16 items-center justify-between gap-6">
          <Logo />
          <nav className="hidden items-center gap-7 lg:flex" aria-label="Main">
            {NAV.links.map((item) =>
              item.href.startsWith("#") ? (
                <a key={item.label} href={item.href} className="lp-navlink">{item.label}</a>
              ) : (
                <Link key={item.label} href={item.href} className="lp-navlink">{item.label}</Link>
              ),
            )}
            <a href="#contact" className="lp-navlink">Contact</a>
          </nav>
          <div className="hidden items-center gap-1 lg:flex">
            <Link href="/login" className="lp-btn lp-btn--ghost" data-testid="link-login-nav">
              {NAV.signIn}
            </Link>
            <Link href="/signup" className="lp-btn lp-btn--soft" data-testid="link-getstarted-nav">
              {NAV.signUp}
            </Link>
          </div>
          <button
            type="button"
            className="tap-target flex items-center justify-center rounded-full hover:bg-foreground/5 lg:hidden"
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
              className="overflow-hidden border-t border-foreground/10 bg-background lg:hidden"
            >
              <div className="lp-wide space-y-1 py-4">
                {NAV.links.map((item) => (
                  <SmartLink key={item.label} href={item.href} onClick={() => setMobileOpen(false)} className="block rounded-xl px-3 py-3 text-lg font-medium hover:bg-muted">
                    {item.label}
                  </SmartLink>
                ))}
                <a
                  href="#contact"
                  className="block rounded-xl px-3 py-3 text-lg font-medium hover:bg-muted"
                  onClick={() => setMobileOpen(false)}
                  data-testid="link-contact-section"
                >
                  Contact
                </a>
                <div className="grid grid-cols-2 gap-3 pt-3">
                  <Link href="/login" className="lp-btn border border-foreground/20">{NAV.signIn}</Link>
                  <Link href="/signup" className="lp-btn lp-btn--brand">{NAV.signUp}</Link>
                </div>
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </header>

      <main className="flex-1">
        <LandingHero />
        <LandingTrust />
        <LandingEveryday />
        <LandingCards />
        <LandingBills />
        <LandingSecurity />
        <LandingReceive />
        <LandingFin />
        <LandingFees />
        <LandingPromise />
        <LandingFaq />

        {/*
          Contact details only. The form itself lives on /contact, so the landing page carries no
          form; this section is what the header's Contact link scrolls to.
        */}
        <section id="contact" className="scroll-mt-16 lp-band pt-0">
          <div className="lp-wide flex flex-col gap-8 lg:flex-row lg:items-end lg:justify-between">
            <div className="max-w-2xl">
              <span className="lp-tag lp-reveal">{CONTACT.eyebrow}</span>
              <h2 className="lp-h2 lp-reveal mt-5" data-delay="1">{CONTACT.title}</h2>
              <p className="lp-lede lp-reveal mt-5" data-delay="2">{CONTACT.lede}</p>
            </div>
            <Link href="/contact" className="lp-btn lp-btn--brand self-start lg:self-auto" data-testid="link-contact-page">
              {CONTACT.submit} <ArrowRight className="h-4 w-4" />
            </Link>
          </div>
        </section>

        <LandingFinal />
        <Reveal />
      </main>

      <LandingFooter />
    </div>
  );
}
