import { Link } from "wouter";
import { ArrowRight, Check } from "lucide-react";
import { lazy, Suspense, type CSSProperties } from "react";
import { ART, LANDING, type ArtKey } from "./content";
import { SmartLink } from "./Sections";
import { ProductScreen } from "./PhoneScreens";

/**
 * The landing page: layout and graphics only. Copy lives in content.ts (LANDING) and every
 * colour, radius and size is a --mk-* token.
 */

type Tone = "hero" | "ink" | "soft" | "panel";
const TONE: Record<Tone, { bg: string; title: string; body: string; ring: [string, string, string]; icon: string }> = {
  hero: { bg: "bg-mk-hero", title: "text-mk-hero-ink", body: "text-mk-hero-ink", ring: ["bg-mk-hero-ink/10", "bg-mk-hero-ink/10", "bg-mk-page/25"], icon: "text-mk-hero-ink" },
  ink: { bg: "bg-mk-ink", title: "text-mk-on-ink", body: "text-mk-on-ink-muted", ring: ["bg-mk-on-ink/5", "bg-mk-on-ink/5", "bg-mk-on-ink/10"], icon: "text-primary" },
  soft: { bg: "bg-primary-surface", title: "text-foreground", body: "text-foreground", ring: ["bg-mk-page/50", "bg-mk-page/60", "bg-mk-ink"], icon: "text-primary" },
  panel: { bg: "bg-mk-panel", title: "text-foreground", body: "text-muted-foreground", ring: ["bg-mk-page/60", "bg-mk-page/70", "bg-mk-page"], icon: "text-accent-foreground" },
};

function Display({ lines, className = "" }: { lines: readonly string[]; className?: string }) {
  return (
    <>
      {lines.map((l) => (
        <span key={l} className={`block ${className}`}>
          {l}
        </span>
      ))}
    </>
  );
}

function TextLink({ href, children, className = "" }: { href: string; children: React.ReactNode; className?: string }) {
  return (
    <SmartLink href={href} className={`inline-flex items-center gap-1 text-body-strong underline underline-offset-4 ${className}`}>
      {children}
    </SmartLink>
  );
}

export function LandingHero() {
  const h = LANDING.hero;
  return (
    <section className="bg-mk-hero text-mk-hero-ink" aria-labelledby="hero-title">
      <div className="mk-container pt-16 pb-14 text-center sm:pt-24 sm:pb-16">
        <h1 id="hero-title" className="mk-display-xl mx-auto">
          <Display lines={h.headline} className="lg:whitespace-nowrap" />
        </h1>
        <p className="mk-lede mx-auto mt-6 max-w-2xl font-semibold">{h.lede}</p>
        <div className="mt-8 flex flex-col items-center justify-center gap-5 sm:flex-row sm:gap-8">
          <Link href={h.primary.href} className="mk-pill mk-pill-lg w-full bg-mk-ink text-mk-on-ink hover:bg-foreground/90 sm:w-auto" data-testid="button-hero-signup">
            {h.primary.label}
          </Link>
          <TextLink href={h.secondary.href} className="text-mk-hero-ink">{h.secondary.label}</TextLink>
        </div>
      </div>
    </section>
  );
}

function Art({ name, className = "", eager = false }: { name: ArtKey; className?: string; eager?: boolean }) {
  const a = ART[name];
  return (
    <img
      src={a.src}
      alt={a.alt}
      width={a.width}
      height={a.height}
      loading={eager ? "eager" : "lazy"}
      decoding="async"
      className={`pointer-events-none select-none object-contain ${className}`}
    />
  );
}

const CardStack = lazy(() => import("./CardStack"));
const SingleCard = lazy(() => import("./CardStack").then((m) => ({ default: m.SingleCard })));

function CardGraphic() {
  return (
    <div className="absolute inset-x-0 bottom-0 h-80 px-4 pb-6">
      <Suspense fallback={null}>
        <CardStack />
      </Suspense>
    </div>
  );
}

function VaultChart() {
  return (
    <div className="absolute inset-x-0 bottom-0 flex h-72 items-end justify-center px-6 pb-6">
      <Art name="vault" eager className="h-full w-auto max-w-full" />
    </div>
  );
}

export function LandingHeroCards() {
  const c = LANDING.heroCards;
  return (
    <section className="relative bg-mk-page">
      <div aria-hidden className="absolute inset-x-0 top-0 h-56 bg-mk-hero" />
      <div className="relative px-3 sm:px-5">
        <div className="mx-auto grid max-w-screen-2xl gap-4 lg:grid-cols-2">
          <article className="mk-hero-card bg-mk-ink p-7 sm:p-8">
            <h2 className="text-title text-primary">{c.cards.title}</h2>
            <p className="mt-4 text-body text-mk-on-ink">{c.cards.body}</p>
            <TextLink href={c.cards.link.href} className="mt-2 text-mk-on-ink">{c.cards.link.label}</TextLink>
            <CardGraphic />
          </article>
          <article className="mk-hero-card bg-primary-surface p-7 sm:p-8">
            <h2 className="text-title text-foreground">{c.vault.title}</h2>
            <p className="mt-4 text-body text-foreground">{c.vault.body}</p>
            <TextLink href={c.vault.link.href} className="mt-2 text-foreground">{c.vault.link.label}</TextLink>
            <VaultChart />
          </article>
        </div>
        <p className="mx-auto mt-8 max-w-2xl px-4 text-center text-label text-muted-foreground">{c.footnote}</p>
      </div>
    </section>
  );
}

export function LandingTrust() {
  const t = LANDING.trust;
  return (
    <section className="mk-section bg-mk-page">
      <div className="mk-container">
        <h2 className="mk-display-md mx-auto max-w-2xl text-center text-foreground">{t.title}</h2>
        <ul className="mt-12 grid gap-8 md:grid-cols-3">
          {t.items.map(({ icon: Icon, text }) => (
            <li key={text} className="flex items-center gap-5">
              <span className="flex h-24 w-24 shrink-0 items-center justify-center rounded-full bg-primary-surface text-foreground">
                <Icon className="h-9 w-9" />
              </span>
              <span className="text-heading text-foreground">{text}</span>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}

function RingTile({ tone, art }: { tone: Tone; art: ArtKey }) {
  const t = TONE[tone];
  return (
    <div className={`mk-tile ${t.bg}`}>
      <div className={`mk-ring h-[110%] w-[110%] ${t.ring[0]}`} aria-hidden />
      <div className={`mk-ring h-[78%] w-[78%] ${t.ring[1]}`} aria-hidden />
      {art === "card" ? (
        // The real card face, not a drawing of one.
        <div className="relative flex h-full w-full items-center justify-center">
          <Suspense fallback={null}>
            <SingleCard network="MASTERCARD" />
          </Suspense>
        </div>
      ) : (
        <Art name={art} className="relative h-[72%] w-[72%]" />
      )}
    </div>
  );
}

export function LandingUseCases() {
  const u = LANDING.useCases;
  return (
    <section className="mk-section bg-mk-page pt-0">
      <div className="mk-container text-center">
        <h2 className="mk-display-lg uppercase text-foreground"><Display lines={u.title} /></h2>
        <p className="mk-lede mx-auto mt-5 max-w-xl text-muted-foreground">{u.lede}</p>
      </div>
      <div className="mk-container mt-12">
        <div className="mk-scroll-x pb-2">
          {u.items.map((it) => (
            <article key={it.id} className="w-[78%] sm:w-[46%] lg:w-[calc(25%-15px)]">
              <RingTile tone={it.tone} art={it.art} />
              <h3 className="mt-6 text-title text-foreground">{it.title}</h3>
              <p className="mt-3 text-body text-muted-foreground">{it.body}</p>
            </article>
          ))}
        </div>
        <div className="mt-10 text-center">
          <Link href={u.cta.href} className="mk-pill mk-pill-lg bg-primary-fill text-primary-foreground hover:bg-primary-hover">{u.cta.label}</Link>
        </div>
      </div>
    </section>
  );
}

export function LandingSafety() {
  const s = LANDING.safety;
  return (
    <section id="security" className="mk-section scroll-mt-16 bg-mk-page pt-0">
      <div className="mk-container">
        <h2 className="mk-display-lg text-center uppercase text-foreground"><Display lines={s.title} /></h2>
        <div className="mt-12 grid gap-6 md:grid-cols-3">
          {s.items.map((it) => (
            <article key={it.id}>
              <RingTile tone={it.tone} art={it.art} />
              <h3 className="mt-6 text-title text-foreground">{it.title}</h3>
              <p className="mt-3 text-body text-muted-foreground">{it.body}</p>
            </article>
          ))}
        </div>
        <div className="mt-10 text-center">
          <TextLink href={s.link.href} className="text-foreground">{s.link.label} <ArrowRight className="h-4 w-4" /></TextLink>
        </div>
      </div>
    </section>
  );
}

export function LandingApp() {
  const a = LANDING.app;
  return (
    <section className="mk-section overflow-hidden bg-mk-page pt-0">
      <div className="mk-container grid items-center gap-12 lg:grid-cols-[0.9fr_1.1fr]">
        <div>
          <h2 className="mk-display-xl text-foreground"><Display lines={a.title} /></h2>
          <p className="mk-lede mt-6 max-w-md text-muted-foreground">{a.lede}</p>
        </div>
        <div className="mk-scroll-x -mr-[var(--mk-gutter)] pr-[var(--mk-gutter)] pb-2">
          {a.screens.map((s, i) => {
            const onHero = i % 2 === 0;
            const fade = onHero ? "hsl(var(--mk-hero))" : "hsl(var(--mk-ink))";
            return (
              <figure key={s.id} className={`mk-panel flex w-[15rem] flex-col gap-4 pb-6 pt-8 ${onHero ? "bg-mk-hero" : "bg-mk-ink"}`}>
                {/* A compact "peek" of the screen: the real UI, cropped and faded into the panel so
                    it stays contained instead of stretching the page as a full upright phone. */}
                <div
                  className="relative mx-auto h-[15rem] w-[12rem] overflow-hidden"
                  style={{ "--mk-device-width": "12rem" } as CSSProperties}
                >
                  <div className="absolute inset-x-0 top-0">
                    <ProductScreen id={s.id} label={`${s.caption} \u2014 the PulsePay app`} />
                  </div>
                  <div
                    className="pointer-events-none absolute inset-x-0 bottom-0 h-16"
                    style={{ background: `linear-gradient(to top, ${fade} 14%, transparent)` }}
                    aria-hidden
                  />
                </div>
                <figcaption className={`mx-auto max-w-[13rem] px-5 text-center text-body-strong ${onHero ? "text-mk-hero-ink" : "text-mk-on-ink"}`}>{s.caption}</figcaption>
              </figure>
            );
          })}
        </div>
      </div>
    </section>
  );
}

export function LandingMission() {
  const m = LANDING.mission;
  return (
    <section className="bg-mk-page px-3 sm:px-5">
      <div className="mk-panel mx-auto max-w-screen-2xl bg-mk-hero px-6 py-16 text-center text-mk-hero-ink sm:py-24">
        <h2 className="mk-display-xl mx-auto max-w-4xl"><Display lines={m.title} /></h2>
        <p className="mk-lede mx-auto mt-6 max-w-2xl font-semibold">{m.lede}</p>
        <Link href={m.cta.href} className="mk-pill mk-pill-lg mt-9 bg-mk-ink text-mk-on-ink hover:bg-foreground/90">{m.cta.label}</Link>
      </div>
    </section>
  );
}

export function LandingEverywhere() {
  const e = LANDING.everywhere;
  return (
    <section className="mt-16 bg-mk-ink py-16 sm:mt-24 sm:py-24">
      <div className="mk-container">
        <div className="mk-panel bg-mk-page px-6 py-14 text-center sm:py-20">
          <h2 className="mk-display-lg uppercase text-foreground"><Display lines={e.title} /></h2>
          <p className="mk-lede mx-auto mt-5 max-w-xl text-muted-foreground">{e.lede}</p>
          <div className="mt-9 flex flex-col items-center justify-center gap-3 sm:flex-row">
            <Link href={e.primary.href} className="mk-pill mk-pill-lg w-full bg-primary-fill text-primary-foreground hover:bg-primary-hover sm:w-auto" data-testid="button-cta-getstarted">
              {e.primary.label} <ArrowRight className="h-5 w-5" />
            </Link>
            <Link href={e.secondary.href} className="mk-pill mk-pill-lg w-full border-2 border-mk-ink text-foreground hover:bg-mk-ink hover:text-mk-on-ink sm:w-auto">{e.secondary.label}</Link>
          </div>
          <ul className="mt-8 flex flex-wrap justify-center gap-x-6 gap-y-2 text-label font-semibold text-foreground">
            {["Every payment needs your PIN", "Fees shown upfront", "Help in the app"].map((x) => (
              <li key={x} className="flex items-center gap-1.5"><Check className="h-4 w-4 text-primary" strokeWidth={3} /> {x}</li>
            ))}
          </ul>
        </div>
      </div>
    </section>
  );
}

