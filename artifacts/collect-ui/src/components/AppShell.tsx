/**
 * The application shell: sidebar navigation, top bar, content region.
 *
 * RESPONSIVE BEHAVIOUR. Above the medium breakpoint the sidebar is permanent. Below it, it
 * becomes an off-canvas drawer behind a menu button — and the drawer closes on route change,
 * because a drawer left open over the page the user just navigated to is the most common
 * mobile-nav bug.
 *
 * ACCESSIBILITY. The shell provides:
 *   · a skip link as the first focusable element, so a keyboard user is not forced through
 *     the whole nav on every page;
 *   · `<nav aria-label>` and `<main id="pp-main">` landmarks;
 *   · `aria-current="page"` on the active link — the only reliable non-visual signal of
 *     where you are, and the thing a coloured background alone does not convey;
 *   · `aria-expanded` / `aria-controls` on the menu button.
 *
 * The shell takes `renderLink` rather than importing a router, so the same shell serves the
 * merchant dashboard (wouter) and the admin console without either dictating the other's
 * routing library.
 */
import { type ReactNode, useEffect, useId, useState } from "react";
import { Menu, X } from "lucide-react";
import { Button } from "./Button.js";
import { variantClass } from "../lib/cx.js";
import { isActive } from "../lib/nav.js";

export interface NavItem {
  readonly href: string;
  readonly label: string;
  readonly icon?: ReactNode;
  /** A count beside the label — an open-discrepancy count, for example. */
  readonly badge?: ReactNode;
}

export interface NavSection {
  /** Rendered as a group heading. Omit for the primary, unlabelled group. */
  readonly title?: string;
  readonly items: readonly NavItem[];
}

export interface AppShellProps {
  readonly brand: ReactNode;
  readonly sections: readonly NavSection[];
  /** The current path, for deciding `aria-current`. */
  readonly currentPath: string;
  /** Renders one nav link with the host app's router. */
  readonly renderLink: (item: NavItem, props: {
    readonly className: string;
    readonly "aria-current": "page" | undefined;
    readonly onNavigate: () => void;
  }) => ReactNode;
  /** Top-bar right side — environment badge, theme toggle, account menu. */
  readonly topBarActions?: ReactNode;
  /** Page heading, rendered as the `h1` inside main. */
  readonly title?: ReactNode;
  readonly titleActions?: ReactNode;
  readonly children: ReactNode;
}

export function AppShell({
  brand,
  sections,
  currentPath,
  renderLink,
  topBarActions,
  title,
  titleActions,
  children,
}: AppShellProps) {
  const [drawerOpen, setDrawerOpen] = useState(false);
  const navId = useId();

  // Close the drawer whenever the route changes. Without this the drawer covers the page the
  // user just asked for, and they have to dismiss it before seeing anything.
  useEffect(() => {
    setDrawerOpen(false);
  }, [currentPath]);

  // Escape closes the drawer, matching every other dismissible surface in the product.
  useEffect(() => {
    if (!drawerOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setDrawerOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [drawerOpen]);

  return (
    <div className={variantClass("pp-shell", { "drawer-open": drawerOpen })}>
      {/* First focusable element on the page. */}
      <a className="pp-skip-link" href="#pp-main">
        Skip to main content
      </a>

      <nav className="pp-nav" id={navId} aria-label="Main navigation">
        <div className="pp-nav__brand">{brand}</div>
        <div className="pp-nav__scroll">
          {sections.map((section, index) => (
            <div className="pp-nav__section" key={section.title ?? `group-${index}`}>
              {section.title ? (
                <p className="pp-nav__section-title" id={`${navId}-s${index}`}>
                  {section.title}
                </p>
              ) : null}
              <ul
                className="pp-nav__list"
                aria-labelledby={section.title ? `${navId}-s${index}` : undefined}
              >
                {section.items.map((item) => {
                  const active = isActive(currentPath, item.href);
                  return (
                    <li key={item.href}>
                      {renderLink(item, {
                        className: variantClass("pp-nav__link", { active }),
                        // The authoritative non-visual "you are here".
                        "aria-current": active ? "page" : undefined,
                        onNavigate: () => setDrawerOpen(false),
                      })}
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
        </div>
      </nav>

      {/* Backdrop, mobile only. Presentational: Escape and the close button are the a11y paths. */}
      <div
        className="pp-shell__backdrop"
        onClick={() => setDrawerOpen(false)}
        aria-hidden="true"
      />

      <div className="pp-shell__main">
        <header className="pp-topbar">
          <Button
            iconOnly
            variant="ghost"
            size="sm"
            className="pp-topbar__menu"
            aria-label={drawerOpen ? "Close navigation" : "Open navigation"}
            aria-expanded={drawerOpen}
            aria-controls={navId}
            onClick={() => setDrawerOpen((open) => !open)}
            leadingIcon={drawerOpen ? <X size={18} /> : <Menu size={18} />}
          />
          <div className="pp-topbar__spacer" />
          {topBarActions ? <div className="pp-topbar__actions">{topBarActions}</div> : null}
        </header>

        <main className="pp-main" id="pp-main" tabIndex={-1}>
          <div className="pp-main__inner">
            {title ? (
              <div className="pp-page-header">
                <h1 className="pp-page-title">{title}</h1>
                {titleActions ? <div className="pp-page-actions">{titleActions}</div> : null}
              </div>
            ) : null}
            {children}
          </div>
        </main>
      </div>
    </div>
  );
}

