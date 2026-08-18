/**
 * One admin surface, rendered from the manifest.
 *
 * Every screen in this console is the same shape — a purpose, then either real data or an
 * explicit account of what is missing — so it is one component driven by data rather than seven
 * near-identical pages. When a surface becomes available, this is where its table goes.
 *
 * THE "AWAITING BACKEND" STATE IS THE POINT. It is not a placeholder or a coming-soon teaser:
 * it names the endpoint, the actor kind and the provider confirmation each screen is waiting on,
 * so an operator opening this console knows precisely what it can and cannot tell them. An
 * admin screen showing a plausible zero would be far worse — it is the screen someone would
 * use to decide whether merchant money is safe.
 */
import { Construction, ListChecks } from "lucide-react";
import { Card, EmptyState, Notice } from "@workspace/collect-ui";
import type { AdminSurface } from "../lib/surfaces.js";

export function Surface({ surface }: { readonly surface: AdminSurface }) {
  return (
    <div className="pp-stack">
      <div className="ad-header">
        <h1 className="pp-page-title">{surface.label}</h1>
        <p className="ad-purpose">{surface.purpose}</p>
      </div>

      {surface.availability === "awaiting_backend" ? (
        <>
          <Notice tone="warning" icon={<Construction size={15} />}>
            This screen is built and accessible, but the Collection API does not expose the data
            it needs yet. Nothing below is simulated — there is deliberately no sample data,
            because a plausible figure on an admin screen is worse than no figure at all.
          </Notice>

          <Card
            title="What this surface is waiting for"
            description="Build these and the screen shows real data with no further design work."
          >
            <ul className="ad-requires">
              {surface.requires.map((requirement) => (
                <li key={requirement} className="ad-requires__item">
                  <span className="ad-requires__marker" aria-hidden="true">
                    <ListChecks size={14} />
                  </span>
                  <span>{requirement}</span>
                </li>
              ))}
            </ul>
          </Card>
        </>
      ) : (
        <Card pad="flush">
          {/*
            A surface marked available must name an endpoint — `surfaces.test.ts` enforces it —
            so reaching here without data is a wiring bug, not a state to design around.
          */}
          <EmptyState
            title="No data returned"
            description={`This surface reads ${surface.endpoint}. The request succeeded and returned nothing.`}
          />
        </Card>
      )}
    </div>
  );
}
