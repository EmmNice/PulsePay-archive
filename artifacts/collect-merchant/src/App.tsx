/**
 * The application shell.
 *
 * On mount it asks `/v1/me` who the session belongs to, and renders exactly one of: the
 * sign-in flow, the MFA screen, or the dashboard. A half-authenticated session never reaches
 * the dashboard — `viewFromMe` decides, mirroring the backend, which returns no permissions
 * until the second factor is satisfied.
 *
 * The nav shows only sections the user can use. That is courtesy, not security: the server
 * enforces every permission regardless of what the dashboard renders.
 */
import { useCallback, useEffect, useState } from "react";
import { Link, Route, Switch, useLocation } from "wouter";
import {
  AppShell,
  Button,
  EnvironmentBadge,
  type NavSection,
  ThemeToggle,
  ToastProvider,
} from "@workspace/collect-ui";
import {
  AlertTriangle,
  BookOpen,
  CreditCard,
  KeyRound,
  Link2,
  LogOut,
  Receipt,
  Users,
  Wallet,
} from "lucide-react";
import { ApiError } from "./lib/api.js";
import { client } from "./lib/client.js";
import { type Me, type SessionView, canUseDeveloperTools, viewFromMe } from "./lib/session.js";
import { SignIn } from "./pages/SignIn.js";
import { Overview } from "./pages/Overview.js";
import { Payments } from "./pages/Payments.js";
import { Transactions } from "./pages/Transactions.js";
import { Customers } from "./pages/Customers.js";
import { PaymentLinks } from "./pages/PaymentLinks.js";
import { Developers } from "./pages/Developers.js";
import { ApiReference } from "./pages/ApiReference.js";
import { Discrepancies } from "./pages/Discrepancies.js";

type Bootstrap =
  | { readonly status: "loading" }
  | { readonly status: "resolved"; readonly me: Me | null };

export function App() {
  const [boot, setBoot] = useState<Bootstrap>({ status: "loading" });

  const loadMe = useCallback(async () => {
    try {
      const me = await client.get<Me>("/v1/me");
      setBoot({ status: "resolved", me });
    } catch (error) {
      // 401 is the expected not-signed-in case; anything else also lands on sign-in, since
      // without a known session there is nothing else to show.
      void (error instanceof ApiError);
      setBoot({ status: "resolved", me: null });
    }
  }, []);

  useEffect(() => {
    void loadMe();
  }, [loadMe]);

  if (boot.status === "loading") {
    // A full-page spinner is right here and nowhere else: nothing about the page is known
    // yet, so there is no shape to lay out a skeleton against.
    return (
      <div className="app-boot" role="status" aria-live="polite">
        <span className="app-boot__mark" aria-hidden="true" />
        <p>Loading PulsePay Collect…</p>
      </div>
    );
  }

  const view: SessionView = viewFromMe(boot.me);

  return (
    <ToastProvider>
      {view === "signed_in" ? (
        <Dashboard
          me={boot.me!}
          onSignedOut={() => setBoot({ status: "resolved", me: null })}
        />
      ) : (
        <SignIn view={view} onAuthenticated={() => void loadMe()} />
      )}
    </ToastProvider>
  );
}

/** The nav, derived from what this user may actually do. */
function sectionsFor(me: Me): NavSection[] {
  const sections: NavSection[] = [
    {
      items: [
        { href: "/", label: "Overview", icon: <Wallet size={16} /> },
        { href: "/payments", label: "Payments", icon: <CreditCard size={16} /> },
        { href: "/transactions", label: "Transactions", icon: <Receipt size={16} /> },
      ],
    },
    {
      title: "Manage",
      items: [
        { href: "/customers", label: "Customers", icon: <Users size={16} /> },
        { href: "/links", label: "Payment links", icon: <Link2 size={16} /> },
        { href: "/discrepancies", label: "Discrepancies", icon: <AlertTriangle size={16} /> },
      ],
    },
  ];

  const developer = [
    ...(canUseDeveloperTools(me)
      ? [{ href: "/developers", label: "API keys & webhooks", icon: <KeyRound size={16} /> }]
      : []),
    { href: "/reference", label: "API reference", icon: <BookOpen size={16} /> },
  ];
  sections.push({ title: "Developers", items: developer });

  return sections;
}

function Dashboard({ me, onSignedOut }: { me: Me; onSignedOut: () => void }) {
  const [location, navigate] = useLocation();

  const signOut = async () => {
    try {
      // The transport CSRF check wants an Origin on a cookie write; the browser sets it.
      await client.post("/v1/auth/logout");
    } finally {
      onSignedOut();
      navigate("/");
    }
  };

  return (
    <AppShell
      brand={
        <>
          <span className="brand-mark" aria-hidden="true" />
          <span>PulsePay Collect</span>
        </>
      }
      sections={sectionsFor(me)}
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
            The environment badge is deliberately prominent and always visible. A merchant
            must never confuse test money with real money, and the one place that confusion
            is fatal is when they think sandbox figures are their actual balance.
          */}
          <EnvironmentBadge live={me.liveEnabled} />
          <ThemeToggle />
          <span className="topbar-user" title={me.email}>
            {me.email}
          </span>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => void signOut()}
            leadingIcon={<LogOut size={15} />}
          >
            Sign out
          </Button>
        </>
      }
    >
      <Switch>
        <Route path="/" component={Overview} />
        <Route path="/payments" component={Payments} />
        <Route path="/transactions" component={Transactions} />
        <Route path="/customers" component={Customers} />
        <Route path="/links" component={PaymentLinks} />
        <Route path="/discrepancies" component={Discrepancies} />
        <Route path="/developers">
          {canUseDeveloperTools(me) ? <Developers /> : <Forbidden />}
        </Route>
        <Route path="/reference" component={ApiReference} />
        <Route>
          <NotFound />
        </Route>
      </Switch>
    </AppShell>
  );
}

function Forbidden() {
  return (
    <div className="pp-stack">
      <h1 className="pp-page-title">Not available</h1>
      <p className="page-lede">
        Your role does not include access to API keys or webhook endpoints. An owner or admin
        can change that from your team settings.
      </p>
    </div>
  );
}

function NotFound() {
  return (
    <div className="pp-stack">
      <h1 className="pp-page-title">Page not found</h1>
      <p className="page-lede">That page does not exist. Use the navigation to continue.</p>
    </div>
  );
}
