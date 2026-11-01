import { useQuery } from "@tanstack/react-query";

import { API_BASE } from "@/lib/queryClient";

/*
 * "The Latest" on the web dashboard: the same cards the app shows, posted from the staff console.
 * A horizontal scroll-snap row. In-app screen destinations are mobile routes, so on the web only
 * https links are followed; other cards are shown without a link.
 */

interface LatestCard {
  id: number;
  title: string;
  body: string;
  imageUrl: string | null;
  bgColor: string;
  textColor: string;
  ctaType: "none" | "screen" | "url";
  ctaText: string | null;
  ctaUrl: string | null;
}

export function LatestStrip() {
  const { data } = useQuery<{ items: LatestCard[] }>({
    queryKey: ["/api/content/latest"],
    staleTime: 2 * 60 * 1000,
    refetchInterval: false,
  });
  const items = data?.items ?? [];
  if (items.length === 0) return null;

  return (
    <section data-testid="latest-strip">
      <h2 className="font-bold text-base mb-2">The Latest</h2>
      <div className="flex gap-3 overflow-x-auto snap-x snap-mandatory pb-2 -mx-1 px-1">
        {items.map((c) => {
          const href = c.ctaType === "url" && c.ctaUrl && /^https:\/\//.test(c.ctaUrl) ? c.ctaUrl : null;
          const body = (
            <>
              {c.imageUrl && (
                <img
                  src={/^https:\/\//.test(c.imageUrl) ? c.imageUrl : `${API_BASE}${c.imageUrl}`}
                  alt=""
                  className="w-full h-32 object-cover"
                  loading="lazy"
                  decoding="async"
                  draggable={false}
                />
              )}
              <div className="p-3">
                <p className="font-bold text-sm leading-tight line-clamp-2">{c.title}</p>
                {c.body && <p className="text-xs opacity-85 mt-1 line-clamp-2">{c.body}</p>}
                {href && c.ctaText && <p className="text-xs font-semibold mt-2 underline">{c.ctaText}</p>}
              </div>
            </>
          );
          const cls = "snap-start shrink-0 w-64 rounded-2xl overflow-hidden shadow-e1";
          return href ? (
            <a key={c.id} href={href} target="_blank" rel="noopener noreferrer" className={cls} style={{ background: c.bgColor, color: c.textColor }}>
              {body}
            </a>
          ) : (
            <div key={c.id} className={cls} style={{ background: c.bgColor, color: c.textColor }}>
              {body}
            </div>
          );
        })}
      </div>
    </section>
  );
}
