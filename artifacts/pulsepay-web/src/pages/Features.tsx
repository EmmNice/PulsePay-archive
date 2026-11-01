import { MarketingHeader, MarketingPage } from "@/components/MarketingChrome";
import { PAGES } from "@/features/marketing/content";
import { FinalCta, ProductRows, ServicesGrid } from "@/features/marketing/Sections";

export default function Features() {
  const p = PAGES.features;
  return (
    <MarketingPage>
      <MarketingHeader eyebrow={p.eyebrow} title={p.title} subtitle={p.lede} />
      <ProductRows />
      <ServicesGrid />
      <FinalCta />
    </MarketingPage>
  );
}
