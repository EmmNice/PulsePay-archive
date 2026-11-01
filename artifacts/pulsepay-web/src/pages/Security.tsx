import { MarketingHeader, MarketingPage } from "@/components/MarketingChrome";
import { PAGES } from "@/features/marketing/content";
import { FinalCta, SecurityBand, SupportSection } from "@/features/marketing/Sections";

export default function Security() {
  const p = PAGES.security;
  return (
    <MarketingPage>
      <MarketingHeader eyebrow={p.eyebrow} title={p.title} subtitle={p.lede} />
      <SecurityBand showLink={false} />
      <SupportSection />
      <FinalCta />
    </MarketingPage>
  );
}
