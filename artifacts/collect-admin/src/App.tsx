/**
 * The admin console shell.
 *
 * Navigation, routing and the readiness banner are all derived from `ADMIN_SURFACES`, so the nav
 * cannot list a screen that does not exist and a screen cannot exist without appearing in the
 * nav. There is one component per surface shape rather than seven near-identical pages.
 *
 * NO AUTHENTICATION IS ATTEMPTED HERE, deliberately. The API has no platform-staff actor — the
 * pipeline knows `business_user` and `api_key` only — so a login form on this console would
 * either do nothing or, worse, authenticate a MERCHANT user and imply they hold platform-wide
 * access. Signing in belongs with the platform-admin endpoints, and the console says so instead
 * of pretending.
 */
import { Link, Route, Switch, useLocation } from "wouter";
import {
  AppShell,
  Badge,
  type NavSection,
  ThemeToggle,
  ToastProvider,
} from "@workspace/collect-ui";
import {
  AlertTriangle,
  BookLock,
  Coins,
  FileClock,
  Landmark,
  LayoutDashboard,
  Store,
} from "lucide-react";
import { ADMIN_SURFACES, blockedSurfaces, readinessSummary, surfaceByPath } from "./lib/surfaces.js";
import { Surface } from "./pages/Surface.js";

const ICONS: Readonly<Record<string, React.ReactNode>> = {
  overview: <LayoutDashboard size={16} />,
  discrepancies: <AlertTriangle size={16} />,
  unattributed: <Coins size={16} />,
  settlements: <Landmark size={16} />,
  currencies: <BookLock size={16} />,
  merchants: <Store size={16} />,
  audit: <FileClock size={16} />,
};

function sections(): NavSection[] {
  const byId = (id: string) => ADMIN_SURFACES.find((surface) => surface.id === id)!;
  const toItem = (id: string) => {
    const surface = byId(id);
    return { href: surface.path, label: surface.label, icon: ICONS[id] };
  };

  return [
    { items: [toItem("overview")] },
    {
      title: "Needs review",
      items: [toItem("discrepancies"), toItem("unattributed")],
    },
    {
      title: "Money",
      items: [toItem("settlements")],
    },
    {
      title: "Platform",
      items: [toItem("currencies"), toItem("merchants"), toItem("audit")],
    },
  ];
}

export function App() {
  const [location] = useLocation();

  return (
    <ToastProvider>
      <AppShell
        brand={
          <>
            <span className="brand-mark" aria-hidden="true" />
            <span>Collect Admin</span>
          </>
        }
        sections={sections()}
        currentPath={location}
        renderLink={(item, props) => (
          <Link
            href={item.href}
            className={props.className}
            aria-current={props["aria-current"]}
            onClick={props.onNavigate}
          >
            {item.icon ? (
              <span className="pp-nav__icon" aria-hidden="true">
                {item.icon}
              </span>
            ) : null}
            <span>{item.label}</span>
          </Link>
        )}
        topBarActions={
          <>
            {/*
              The console states its own readiness in the top bar, from the manifest, so an
              operator cannot spend time on a screen without knowing it is not yet wired.
            */}
            <Badge tone="warning" dot>
              {blockedSurfaces().length} surfaces awaiting API
            </Badge>
            <ThemeToggle />
          </>
        }
      >
        <p className="ad-readiness" role="status">
          {readinessSummary()}
        </p>

        <Switch>
          {ADMIN_SURFACES.map((surface) => (
            <Route key={surface.id} path={surface.path}>
              <Surface surface={surface} />
            </Route>
          ))}
          <Route>
            <NotFound path={location} />
          </Route>
        </Switch>
      </AppShell>
    </ToastProvider>
  );
}

function NotFound({ path }: { readonly path: string }) {
  // Guards against a nav item and a route drifting apart; both come from the manifest, so this
  // should be unreachable from inside the app.
  const known = surfaceByPath(path);
  return (
    <div className="pp-stack">
      <h1 className="pp-page-title">Page not found</h1>
      <p className="ad-purpose">
        {known
          ? "This surface exists but failed to render. That is a bug worth reporting."
          : "There is no admin surface at this address. Use the navigation to continue."}
      </p>
    </div>
  );
}
