import { useEffect, useMemo, useRef, useState, lazy, Suspense } from "react";
import { Link } from "wouter";
import {
  ArrowDownLeft,
  ArrowRight,
  ArrowUpRight,
  Check,
  CreditCard,
  Lock,
  MoreHorizontal,
  Plus,
  ReceiptText,
  ShieldCheck,
  Smartphone,
  Wallet,
  Zap,
} from "lucide-react";
import { Logo } from "@/components/Logo";
import { formatNaira } from "@/lib/format";
import { FAQS, FEES, FOOTER, LANDING, MOCK, PHOTOS, SECURITY, type Photo } from "./content";
import { ProductScreen } from "./PhoneScreens";
import { feeRows, usePublicPricing } from "./pricing";
import { SmartLink } from "./Sections";

/**
 * The public landing page. Copy lives in content.ts (LANDING), visual values in index.css
 * (the `.lp-*` classes). Photos are real and credited in the footer; the cards are the faces the
 * app draws; the phone is the app's home screen. Fees are read live, never typed here.
 */

const CardFace = lazy(() => import("./CardStack").then((m) => ({ default: m.CardFace })));

/** Adds `is-in` to every `.lp-reveal` element as it scrolls into view. */
export function useLandingReveal() {
  useEffect(() => {
    const els = Array.from(document.querySelectorAll<HTMLElement>(".lp-reveal, .lp-safe"));
    if (!("IntersectionObserver" in window)) {
      els.forEach((el) => el.classList.add("is-in"));
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          if (e.isIntersecting) {
            e.target.classList.add("is-in");
            io.unobserve(e.target);
          }
        }
      },
      { rootMargin: "0px 0px -12% 0px", threshold: 0.12 },
    );
    els.forEach((el) => io.observe(el));
    return () => io.disconnect();
  }, []);
}

function Pic({ photo, className = "", sizes = "(min-width: 1024px) 50vw, 100vw", eager = false }: { photo: Photo; className?: string; sizes?: string; eager?: boolean }) {
  return (
    <img
      src={photo.src}
      srcSet={`${photo.small} 720w, ${photo.src} ${photo.width}w`}
      sizes={sizes}
      width={photo.width}
      height={photo.height}
      alt={photo.alt}
      loading={eager ? "eager" : "lazy"}
      decoding="async"
      className={className}
    />
  );
}

function Toast({ icon: Icon, title, body, className = "" }: { icon: typeof Check; title: string; body: string; className?: string }) {
  return (
    <div className={`lp-toast flex ${className}`} aria-hidden>
      <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-primary-surface text-primary">
        <Icon className="h-4 w-4" />
      </span>
      <span className="min-w-0">
        <span className="block font-semibold">{title}</span>
        <span className="block truncate text-muted-foreground">{body}</span>
      </span>
    </div>
  );
}

/** Fee wording for the sections that quote a price. Falls back to "shown in the app" when the
 *  schedule cannot be read, so the page never states a price the app would not charge. */
function useLiveFees() {
  const { data } = usePublicPricing();
  return useMemo(() => {
    const rows = data ? feeRows(data) : null;
    const value = (label: string) => rows?.find((r) => r.label === label)?.value ?? null;
    return {
      ready: !!rows,
      rows,
      p2p: value(FEES.rows.pulsepayTransfer),
      bank: value(FEES.rows.bankTransfer),
      bills: value(FEES.rows.bills),
      ngnCard: value(FEES.rows.ngnCard),
      usdCard: value(FEES.rows.usdCard),
    };
  }, [data]);
}

/* ------------------------------------------------------------------ hero */

export function LandingHero() {
  const h = LANDING.hero;
  return (
    <section className="pt-3 sm:pt-4" aria-labelledby="hero-title">
      <div className="lp-hero">
        <div className="lp-wrap relative pt-16 text-center sm:pt-24">
          <p className="lp-reveal lp-body font-medium text-foreground/70">{h.tag}</p>
          <h1 id="hero-title" className="lp-h1 lp-reveal mx-auto mt-4 max-w-3xl" data-delay="1">
            {h.headline.map((l) => (
              <span key={l} className="block">
                {l}
              </span>
            ))}
          </h1>
          <p className="lp-lede lp-reveal mx-auto mt-6 max-w-xl" data-delay="2">{h.lede}</p>
          <div className="lp-reveal mt-8 flex items-center justify-center gap-3" data-delay="2">
            <Link href={h.primary.href} className="lp-btn lp-btn--brand" data-testid="button-hero-signup">
              {h.primary.label}
            </Link>
            <Link href={h.secondary.href} className="lp-btn lp-btn--white">
              {h.secondary.label}
            </Link>
          </div>
        </div>

        {/* The app's real home screen, rising out of the panel, cropped by its bottom edge. */}
        <div className="relative mx-auto mt-12 h-[clamp(22rem,40vw,30rem)] max-w-5xl overflow-hidden sm:mt-16">
          <div className="lp-hero-device absolute left-1/2 top-0 -translate-x-1/2">
            <div className="lp-rise">
              <ProductScreen id="home" label="The PulsePay home screen: balance, account number and quick actions" />
            </div>
          </div>
          <Toast
            icon={ArrowDownLeft}
            title={h.toasts.received.title}
            body={h.toasts.received.body}
            className="lp-float absolute left-[6%] top-16 hidden w-72 md:flex"
          />
          <Toast
            icon={Zap}
            title={h.toasts.bill.title}
            body={h.toasts.bill.body}
            className="lp-float lp-float--late absolute right-[6%] top-44 hidden w-72 md:flex"
          />
        </div>
      </div>
    </section>
  );
}

export function LandingTrust() {
  return (
    <section className="lp-wide py-10 sm:py-12" aria-label="What every account gets">
      <ul className="grid grid-cols-2 gap-x-6 gap-y-5 lg:grid-cols-4">
        {LANDING.trust.map(({ icon: Icon, text }, i) => (
          <li key={text} className="lp-reveal flex items-center gap-3" data-delay={String(i % 3)}>
            <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-primary-surface text-primary">
              <Icon className="h-5 w-5" />
            </span>
            <span className="lp-body font-medium leading-snug text-foreground">{text}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

/* ------------------------------------------------------- send spend save */

export function LandingEveryday() {
  const e = LANDING.everyday;
  const fees = useLiveFees();
  const p2p = fees.p2p ?? "shown before you confirm";
  return (
    <section id="send" className="lp-band scroll-mt-16" aria-labelledby="everyday-title">
      <div className="lp-wide">
        <div className="mx-auto max-w-3xl text-center">
          <h2 id="everyday-title" className="lp-h2 lp-reveal">
            {e.title.map((l) => (
              <span key={l} className="block">
                {l}
              </span>
            ))}
          </h2>
          <p className="lp-lede lp-reveal mx-auto mt-5 max-w-xl" data-delay="1">{e.lede}</p>
        </div>

        <div className="mt-14 grid gap-5 lg:grid-cols-3">
          {/* Send: a real moment, with the confirmation the app shows */}
          <article className="lp-card lp-reveal">
            <div className="lp-photo relative aspect-[4/3] rounded-none">
              <Pic photo={PHOTOS.friendsAtHome} sizes="(min-width: 1024px) 33vw, 100vw" />
              <Toast icon={Check} title={e.send.toast.title} body={e.send.toast.body} className="lp-float absolute bottom-4 left-4 right-4" />
            </div>
            <div className="flex flex-1 flex-col p-7">
              <h3 className="lp-h3">{e.send.title}</h3>
              <p className="mt-3 flex-1 lp-body leading-relaxed text-foreground/75">{e.send.body(p2p)}</p>
              <Link href={e.send.cta.href} className="lp-btn lp-btn--brand mt-6 self-start">
                {e.send.cta.label}
              </Link>
            </div>
          </article>

          {/* Spend: the naira card face the app issues */}
          <article className="lp-card lp-reveal" data-delay="1">
            <div className="relative grid aspect-[4/3] place-items-center overflow-hidden bg-primary-fill">
              <div className="w-[72%] rotate-[-8deg] transition-transform duration-700 hover:rotate-[-3deg] hover:scale-[1.03]">
                <Suspense fallback={null}>
                  <CardFace network="VERVE" />
                </Suspense>
              </div>
            </div>
            <div className="flex flex-1 flex-col p-7">
              <h3 className="lp-h3">{e.spend.title}</h3>
              <p className="mt-3 flex-1 lp-body leading-relaxed text-foreground/75">{e.spend.body}</p>
              <Link href={e.spend.cta.href} className="lp-btn lp-btn--brand mt-6 self-start">
                {e.spend.cta.label}
              </Link>
            </div>
          </article>

          {/* Save: a Vault, over a family moment */}
          <article className="lp-card lp-reveal" data-delay="2">
            <div className="lp-photo relative aspect-[4/3] rounded-none">
              <Pic photo={PHOTOS.familyTogether} sizes="(min-width: 1024px) 33vw, 100vw" />
              <div className="lp-toast lp-float lp-float--late absolute bottom-4 left-4 right-4 flex" aria-hidden>
                <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-primary-surface text-primary">
                  <Lock className="h-4 w-4" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block font-semibold">{e.save.vault.name} Vault</span>
                  <span className="block text-muted-foreground">{e.save.vault.unlocks}</span>
                </span>
                <span className="font-semibold tabular-nums">{formatNaira(e.save.vault.amount, { kobo: false })}</span>
              </div>
            </div>
            <div className="flex flex-1 flex-col p-7">
              <h3 className="lp-h3">{e.save.title}</h3>
              <p className="mt-3 flex-1 lp-body leading-relaxed text-foreground/75">{e.save.body}</p>
              <Link href={e.save.cta.href} className="lp-btn lp-btn--brand mt-6 self-start">
                {e.save.cta.label}
              </Link>
            </div>
          </article>
        </div>
      </div>
    </section>
  );
}

/* ------------------------------------------------------------------ cards */

export function LandingCards() {
  const c = LANDING.cards;
  const [open, setOpen] = useState(false);
  return (
    <section className="lp-night lp-band overflow-hidden" aria-labelledby="cards-title">
      <div className="lp-wrap text-center">
        <h2 id="cards-title" className="lp-h2 lp-reveal">{c.title}</h2>
        <p className="lp-lede lp-reveal mx-auto mt-5 max-w-xl" data-delay="1">{c.lede}</p>
        <Link href={c.cta.href} className="lp-btn lp-btn--white lp-reveal mt-8" data-delay="2">
          {c.cta.label}
        </Link>
      </div>

      <div className="relative mt-14 px-4">
        <div
          role="button"
          tabIndex={0}
          className={`lp-fan ${open ? "is-open" : ""}`}
          onClick={() => setOpen((v) => !v)}
          onKeyDown={(ev) => {
            if (ev.key === "Enter" || ev.key === " ") {
              ev.preventDefault();
              setOpen((v) => !v);
            }
          }}
          aria-label="PulsePay naira and dollar cards. Press to spread them out."
          aria-pressed={open}
        >
          <Suspense fallback={null}>
            <div><CardFace network="VERVE" /></div>
            <div><CardFace network="MASTERCARD" /></div>
            <div><CardFace network="VISA" /></div>
          </Suspense>
        </div>
        <p className="lp-hint mt-6 text-center" aria-hidden>
          <span className="hidden md:inline">{c.hint}</span>
          <span className="md:hidden">{c.hintTouch}</span>
        </p>
      </div>

      <ul className="lp-wrap lp-reveal mt-8 flex flex-wrap justify-center gap-2" aria-label="What the cards do">
        {c.points.map((p) => (
          <li key={p} className="inline-flex items-center gap-2 rounded-full border border-white/20 px-4 py-2 text-sm text-white/90">
            <Check className="h-4 w-4 text-primary" /> {p}
          </li>
        ))}
      </ul>
    </section>
  );
}

/* ------------------------------------------------------------------ bills */

export function LandingBills() {
  const b = LANDING.bills;
  const fees = useLiveFees();
  return (
    <section className="lp-band" aria-labelledby="bills-title">
      <div className="lp-wide grid items-center gap-12 lg:grid-cols-2 lg:gap-20">
        <div>
          <h2 id="bills-title" className="lp-h2 lp-reveal">
            {b.title.map((l) => (
              <span key={l} className="block">
                {l}
              </span>
            ))}
          </h2>
          <p className="lp-lede lp-reveal mt-5 max-w-md" data-delay="1">{b.lede}</p>
          <ul className="lp-reveal mt-6 flex flex-wrap gap-2" data-delay="1" aria-label="Mobile networks">
            {b.networks.map((n) => (
              <li key={n} className="rounded-full border border-foreground/15 px-3.5 py-1.5 text-sm font-medium">
                {n}
              </li>
            ))}
          </ul>
          {/* Rendered before the fee arrives so the scroll reveal can observe it. */}
          <p className="lp-reveal mt-4 min-h-5 text-sm text-foreground/65" data-delay="2">{fees.bills ? `${fees.bills}.` : ""}</p>
          <Link href={b.cta.href} className="lp-btn lp-btn--brand lp-reveal mt-8" data-delay="2">
            {b.cta.label}
          </Link>
        </div>
        <div className="lp-photo lp-photo--frame lp-reveal relative aspect-[4/3]" data-delay="1">
          <Pic photo={PHOTOS.marketTrader} />
          <Toast icon={Smartphone} title={b.toast.title} body={b.toast.body} className="lp-float absolute left-5 right-5 top-5 sm:left-auto sm:w-80" />
        </div>
      </div>
    </section>
  );
}

/* --------------------------------------------------------------- security */

const SAFE_ICONS = [Lock, ShieldCheck, Lock, ArrowUpRight, Smartphone, ShieldCheck];

export function LandingSecurity() {
  const s = LANDING.security;
  return (
    <section id="security" className="lp-band scroll-mt-16 pt-0" aria-labelledby="security-title">
      <div className="lp-wide grid items-center gap-12 lg:grid-cols-2 lg:gap-20">
        <div className="relative order-2 lg:order-1">
          <p className="lp-hint absolute -top-8 left-2 hidden lg:block" aria-hidden>{s.hint}</p>
          <div className="lp-safe p-7 sm:p-9" tabIndex={0} aria-label="Protections on every PulsePay account">
            <div className="lp-safe-lock mx-auto flex h-14 w-14 items-center justify-center rounded-full border border-white/25 bg-white/10">
              <Lock className="h-5 w-5" />
            </div>
            <ul className="lp-safe-list mt-8 space-y-4">
              {SECURITY.points.map(({ title, body }, i) => {
                const Icon = SAFE_ICONS[i] ?? ShieldCheck;
                return (
                  <li key={title} className="flex gap-3">
                    <Icon className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
                    <span>
                      <span className="block font-medium">{title}</span>
                      <span className="mt-0.5 block text-sm text-white/65">{body}</span>
                    </span>
                  </li>
                );
              })}
            </ul>
          </div>
        </div>
        <div className="order-1 lg:order-2">
          <h2 id="security-title" className="lp-h2 lp-reveal">
            {s.title.map((l) => (
              <span key={l} className="block">
                {l}
              </span>
            ))}
          </h2>
          <p className="lp-lede lp-reveal mt-5 max-w-md" data-delay="1">{s.lede}</p>
          <Link href={s.cta.href} className="lp-btn lp-btn--brand lp-reveal mt-8" data-delay="2">
            {s.cta.label}
          </Link>
        </div>
      </div>
    </section>
  );
}

/* --------------------------------------------------------------- get paid */

export function LandingReceive() {
  const r = LANDING.receive;
  const icons = [ArrowUpRight, Plus, ReceiptText, MoreHorizontal];
  return (
    <section className="lp-bleed" aria-labelledby="receive-title">
      <Pic photo={PHOTOS.lagosNight} sizes="100vw" />
      <div className="lp-bleed-body lp-band">
        <div className="lp-wrap text-center">
          <h2 id="receive-title" className="lp-h2 lp-reveal">{r.title}</h2>
          <p className="lp-lede lp-reveal mx-auto mt-5 max-w-xl !text-white/85" data-delay="1">{r.lede}</p>
          <Link href={r.cta.href} className="lp-btn lp-btn--white lp-reveal mt-8" data-delay="2">
            {r.cta.label}
          </Link>
        </div>

        <div className="lp-glass lp-reveal mx-auto mt-14 w-[min(92%,22rem)] px-6 py-8 text-center" aria-hidden>
          <p className="text-sm text-white/75">
            PulsePay &middot; <span className="font-semibold tabular-nums text-white">{MOCK.accountNumber}</span>
          </p>
          <p className="mt-2 lp-figure font-semibold tabular-nums tracking-tight">{formatNaira(MOCK.balance)}</p>
          <div className="mt-6 grid grid-cols-4 gap-2">
            {r.actions.map((a, i) => {
              const Icon = icons[i]!;
              return (
                <span key={a} className="flex flex-col items-center gap-2 text-xs text-white/85">
                  <span className="lp-glass-btn"><Icon className="h-5 w-5" /></span>
                  {a}
                </span>
              );
            })}
          </div>
        </div>
      </div>
    </section>
  );
}

/* ------------------------------------------------------------------- fees */

export function LandingFees() {
  const f = LANDING.fees;
  const live = useLiveFees();
  const ready = live.ready;
  const rows = live.rows?.filter((r) => r.label !== FEES.rows.usdCard && r.label !== FEES.rows.ngnCard) ?? null;
  const { isLoading } = usePublicPricing();
  return (
    <section id="fees" className="lp-band scroll-mt-16 bg-muted/60" aria-labelledby="fees-title">
      <div className="lp-wide grid gap-12 lg:grid-cols-5 lg:gap-16">
        <div className="lg:col-span-2">
          <span className="lp-tag lp-reveal">{f.tag}</span>
          <h2 id="fees-title" className="lp-h2 lp-reveal mt-5" data-delay="1">{f.title}</h2>
          <p className="lp-lede lp-reveal mt-5" data-delay="2">{f.lede}</p>
          <p className="lp-reveal mt-4 text-sm text-foreground/65" data-delay="2">{FEES.footnote}</p>
        </div>
        <div className="lp-reveal lg:col-span-3" data-delay="1">
          <div className="overflow-hidden lp-round border border-foreground/10 bg-background" data-testid="fee-table">
            {isLoading && <p className="p-7 text-foreground/70">{FEES.loading}</p>}
            {!isLoading && !ready && <p className="p-7 text-foreground/70">{FEES.unavailable}</p>}
            {rows && (
              <dl>
                {rows.map((r) => (
                  <div key={r.label} className="flex flex-col gap-1 border-b border-foreground/10 px-6 py-5 last:border-0 sm:flex-row sm:items-center sm:justify-between sm:gap-6 sm:px-8">
                    <dt className="lp-body text-foreground/75">{r.label}</dt>
                    <dd className="lp-body-lg font-semibold tracking-tight sm:text-right">{r.value}</dd>
                  </div>
                ))}
              </dl>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}

/* ---------------------------------------------------------------- promise */

export function LandingPromise() {
  const p = LANDING.promise;
  const people = [PHOTOS.marketStall, PHOTOS.engineerSmiling, PHOTOS.graduates];
  return (
    <section className="lp-band" aria-labelledby="promise-title">
      <div className="lp-wrap text-center">
        <span className="lp-tag lp-reveal">{p.tag}</span>
        <h2 id="promise-title" className="lp-h2 lp-reveal mt-5" data-delay="1">{p.title}</h2>
        <p className="lp-lede lp-reveal mx-auto mt-5 max-w-2xl" data-delay="2">{p.lede}</p>
      </div>
      <div className="lp-wide mt-14 grid grid-cols-3 gap-3 sm:mt-20 sm:gap-5">
        {people.map((photo, i) => (
          <div
            key={photo.src}
            className={`lp-photo lp-reveal aspect-[4/5] ${i === 1 ? "sm:-translate-y-6" : "sm:translate-y-6"}`}
            data-delay={String(i)}
          >
            <Pic photo={photo} sizes="33vw" />
          </div>
        ))}
      </div>
    </section>
  );
}

/* -------------------------------------------------------------------- faq */

const FAQ_ICONS = [ShieldCheck, Wallet, ReceiptText, CreditCard, Lock, Smartphone];

export function LandingFaq() {
  const f = LANDING.faq;
  const [open, setOpen] = useState<number | null>(null);
  return (
    <section id="faq" className="lp-band scroll-mt-16" aria-labelledby="faq-title">
      <div className="lp-wrap">
        <div className="text-center">
          <span className="lp-tag lp-reveal">{f.tag}</span>
          <h2 id="faq-title" className="lp-h2 lp-reveal mt-5" data-delay="1">
            {f.title.map((l) => (
              <span key={l} className="block">
                {l}
              </span>
            ))}
          </h2>
          <p className="lp-lede lp-reveal mx-auto mt-5 max-w-xl" data-delay="2">{f.lede}</p>
        </div>
        <ul className="mt-12 space-y-2">
          {FAQS.map((item, i) => {
            const Icon = FAQ_ICONS[i] ?? ShieldCheck;
            const isOpen = open === i;
            return (
              <li key={item.q} className="lp-faq lp-reveal" data-open={isOpen} data-delay={String(i % 3)}>
                <button
                  type="button"
                  onClick={() => setOpen(isOpen ? null : i)}
                  aria-expanded={isOpen}
                  className="flex min-h-tap w-full items-center gap-4 px-4 py-4 text-left sm:px-5"
                  data-testid={`faq-${i}`}
                >
                  <span className="lp-faq-icon shrink-0"><Icon className="h-4 w-4" /></span>
                  <span className="flex-1 lp-body font-medium">{item.q}</span>
                  <Plus className={`h-5 w-5 shrink-0 text-foreground/60 transition-transform duration-300 ${isOpen ? "rotate-45" : ""}`} />
                </button>
                <div className="lp-faq-answer">
                  <div>
                    <p className="px-5 pb-5 pl-[4.75rem] lp-body leading-relaxed text-foreground/75">{item.a}</p>
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
        <div className="mt-8 text-center">
          <SmartLink href={f.more.href} className="lp-btn lp-btn--brand">
            {f.more.label}
          </SmartLink>
        </div>
      </div>
    </section>
  );
}

/* ---------------------------------------------------------- final + foot */

export function LandingFinal() {
  const f = LANDING.final;
  return (
    <section className="relative px-3 sm:px-6" aria-labelledby="final-title">
      <div className="lp-final lp-reveal mx-auto max-w-[90rem] px-6 py-20 text-center sm:py-28">
        <h2 id="final-title" className="lp-h2 mx-auto max-w-3xl">{f.title}</h2>
        <p className="lp-lede mx-auto mt-5 max-w-md !text-white/90">{f.lede}</p>
        <Link href={f.cta.href} className="lp-btn lp-btn--white mt-8" data-testid="button-cta-getstarted">
          {f.cta.label} <ArrowRight className="h-4 w-4" />
        </Link>
      </div>
    </section>
  );
}

export function LandingFooter() {
  const credits = Object.values(PHOTOS);
  const ref = useRef<HTMLDetailsElement>(null);
  return (
    <footer className="lp-footer -mt-24 pt-36">
      <div className="lp-wide pb-10">
        <div className="grid gap-10 sm:grid-cols-2 lg:grid-cols-4">
          {FOOTER.columns.map((col) => (
            <div key={col.title}>
              <p className="text-sm font-semibold text-white">{col.title}</p>
              <ul className="mt-4 space-y-3 text-sm">
                {col.links.map((l) => (
                  <li key={l.label}>
                    <SmartLink href={l.href} testId={l.testId}>
                      {l.label}
                    </SmartLink>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>

        <div className="mt-14 flex flex-col gap-4 border-b border-white/10 pb-8 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <Logo tone="onDark" />
            <p className="mt-3 max-w-sm text-sm text-white/65">{FOOTER.blurb}</p>
          </div>
        </div>

        <details ref={ref} className="mt-6 text-xs text-white/55">
          <summary className="cursor-pointer select-none hover:text-white/80">{LANDING.credits}</summary>
          <ul className="mt-3 space-y-1.5">
            {credits.map((p) => (
              <li key={p.src}>
                <a href={p.credit.source} target="_blank" rel="noreferrer" className="underline underline-offset-2">
                  {p.credit.title}
                </a>{" "}
                by {p.credit.author}, {p.credit.license}
              </li>
            ))}
          </ul>
        </details>

        <p className="mt-6 text-sm text-white/65">{FOOTER.legal(new Date().getFullYear())}</p>
      </div>
    </footer>
  );
}
