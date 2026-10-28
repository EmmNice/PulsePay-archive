import { MarketingHeader, MarketingPage } from "@/components/MarketingChrome";
import { PAGES } from "@/features/marketing/content";
import { FaqSection, FinalCta, SupportSection } from "@/features/marketing/Sections";

export default function FAQ() {
  const p = PAGES.faq;
  return (
    <MarketingPage>
      <MarketingHeader eyebrow={p.eyebrow} title={p.title} subtitle={p.lede} />
      <FaqSection />
      <SupportSection />
      <FinalCta />
    </MarketingPage>
  );
}
