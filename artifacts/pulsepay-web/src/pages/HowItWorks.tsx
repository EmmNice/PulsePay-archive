import { MarketingHeader, MarketingPage } from "@/components/MarketingChrome";
import { PAGES } from "@/features/marketing/content";
import { FeesSection, FinalCta } from "@/features/marketing/Sections";

export default function HowItWorks() {
  const p = PAGES.howItWorks;
  return (
    <MarketingPage>
      <MarketingHeader eyebrow={p.eyebrow} title={p.title} subtitle={p.lede} />
      <section className="mk-section bg-mk-page">
        <ol className="mk-container grid gap-4 md:grid-cols-3">
          {p.steps.map((s, i) => (
            <li key={s.title} className="mk-panel bg-mk-subtle p-8" data-testid={`step-${i + 1}`}>
              <span className="mk-display-md text-accent-foreground">{String(i + 1).padStart(2, "0")}</span>
              <p className="mt-6 text-heading text-foreground">{s.title}</p>
              <p className="mt-2 text-body text-muted-foreground">{s.body}</p>
            </li>
          ))}
        </ol>
      </section>
      <FeesSection />
      <FinalCta />
    </MarketingPage>
  );
}
