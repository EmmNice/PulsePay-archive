/**
 * The application shell.
 *
 * On mount it asks `/v1/me` who the session belongs to, and renders exactly one of: the
 * sign-in flow, the MFA screen, or the dashboard. A half-authenticated session never
 * reaches the dashboard — `viewFromMe` decides, mirroring the backend, which returns no
 * permissions until the second factor is satisfied.
 *
 * The nav shows only sections the user can use: the developer tools are hidden from a role
 * that cannot manage keys or webhooks. That is courtesy, not security — the server
 * enforces every permission regardless of what the dashboard renders.
 */
import { useCallback, useEffect, useState } from "react";
import { Link, Route, Switch, useLocation } from "wouter";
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
      if (error instanceof ApiError && error.isUnauthenticated) {
        setBoot({ status: "resolved", me: null });
      } else {
        setBoot({ status: "resolved", me: null });
      }
    }
  }, []);

  useEffect(() => {
    void loadMe();
  }, [loadMe]);

  if (boot.status === "loading") {
    return <div className="app-loading">Loading…</div>;
  }

  const view: SessionView = viewFromMe(boot.me);

  if (view !== "signed_in") {
    return <SignIn view={view} onAuthenticated={() => void loadMe()} />;
  }

  return <Dashboard me={boot.me!} onSignedOut={() => setBoot({ status: "resolved", me: null })} />;
}

function Dashboard({ me, onSignedOut }: { me: Me; onSignedOut: () => void }) {
  const [, navigate] = useLocation();

  const signOut = async () => {
    try {
      await client.post("/v1/auth/logout", undefined, {
        // The transport CSRF check wants an Origin on a cookie write; the browser sets it.
      });
    } finally {
      onSignedOut();
      navigate("/");
    }
  };

  return (
    <div className="shell">
      <nav className="nav">
        <div className="brand">PulsePay Collect</div>
        <NavLink to="/" label="Overview" />
        <NavLink to="/payments" label="Payments" />
        <NavLink to="/transactions" label="Transactions" />
        <NavLink to="/customers" label="Customers" />
        <NavLink to="/links" label="Payment links" />
        <NavLink to="/discrepancies" label="Discrepancies" />
        {canUseDeveloperTools(me) ? <NavLink to="/developers" label="Developers" /> : null}
        <NavLink to="/reference" label="API reference" />
        <div className="nav-spacer" />
        <div className="nav-user">
          <span>{me.email}</span>
          <span className={me.liveEnabled ? "env env-live" : "env env-sandbox"}>
            {me.liveEnabled ? "LIVE" : "SANDBOX"}
          </span>
          <button type="button" onClick={() => void signOut()}>
            Sign out
          </button>
        </div>
      </nav>
      <main className="content">
        <Switch>
          <Route path="/" component={Overview} />
          <Route path="/payments" component={Payments} />
          <Route path="/transactions" component={Transactions} />
          <Route path="/customers" component={Customers} />
          <Route path="/links" component={PaymentLinks} />
          <Route path="/discrepancies" component={Discrepancies} />
          <Route path="/developers">{canUseDeveloperTools(me) ? <Developers /> : <Forbidden />}</Route>
          <Route path="/reference" component={ApiReference} />
          <Route>
            <p className="empty">Not found.</p>
          </Route>
        </Switch>
      </main>
    </div>
  );
}

function NavLink({ to, label }: { to: string; label: string }) {
  const [location] = useLocation();
  const active = location === to;
  return (
    <Link href={to} className={active ? "nav-link active" : "nav-link"}>
      {label}
    </Link>
  );
}

function Forbidden() {
  return <p className="empty">You do not have access to the developer tools.</p>;
}
