/**
 * The admin console shell.
 *
 * THREE THINGS THIS FILE GETS RIGHT, AND THEY ARE THE WHOLE JOB:
 *
 *   1. It renders nothing until the session state is known. A console that flashed its
 *      navigation before discovering the operator is not signed in would leak the shape of
 *      the platform's internals to anyone who loaded the page.
 *
 *   2. Navigation is derived from the surface manifest filtered by the permissions the API
 *      reported. So a `support` operator sees five items rather than seventeen greyed-out
 *      ones — and if they type a URL anyway, the page renders an explicit denial from the
 *      endpoint's own 403 rather than a broken screen.
 *
 *   3. Routes exist for every surface regardless of permission. Hiding a route would give a
 *      404 for a screen that does exist, which reads as a bug; a 403 with a reason reads as
 *      an answer.
 */
import { Badge, Button, Spinner, ThemeToggle, ToastProvider } from "@workspace/collect-ui";
import {
  Activity,
  AlertTriangle,
  BookLock,
  Coins,
  FileClock,
  KeyRound,
  Landmark,
  LayoutDashboard,
  LogOut,
  Percent,
  RefreshCcw,
  Repeat,
  ShieldAlert,
  Store,
  Users,
  Webhook,
} from "lucide-react";
import type { ReactNode } from "react";
import { Link, Route, Switch, useLocation } from "wouter";
import { AppShell, type NavSection } from "@workspace/collect-ui";
import { ADMIN_SURFACES, GROUP_TITLES, visibleSurfaces } from "./lib/surfaces.js";
import { SessionProvider, useSession } from "./lib/session.js";
import { SignIn } from "./pages/SignIn.js";
import { Dashboard } from "./pages/Dashboard.js";
import { Merchants } from "./pages/Merchants.js";
import { MerchantDetail } from "./pages/MerchantDetail.js";
import { TransactionTrace, Transactions } from "./pages/Transactions.js";
import { ComplianceEvents, Discrepancies, Unattributed } from "./pages/Queues.js";
import { Fees, ReconciliationRuns, Settlements } from "./pages/MoneyPages.js";
import { ApiActivity, InboundWebhooks, OutboundWebhooks, ProviderHealth } from "./pages/IntegrationPages.js";
import { AuditLog, Configuration, Customers, Staff } from "./pages/PlatformPages.js";

const ICONS: Readonly<Record<string, ReactNode>> = {
  dashboard: <LayoutDashboard size={16} />,
  discrepancies: <AlertTriangle size={16} />,
  unattributed: <Coins size={16} />,
  compliance: <ShieldAlert size={16} />,
  transactions: <Repeat size={16} />,
  settlements: <Landmark size={16} />,
  reconciliation: <RefreshCcw size={16} />,
  fees: <Percent size={16} />,
  "webhooks-inbound": <Webhook size={16} />,
  "webhooks-outbound": <Webhook size={16} />,
  provider: <Activity size={16} />,
  api: <KeyRound size={16} />,
  merchants: <Store size={16} />,
  customers: <Users size={16} />,
  configuration: <BookLock size={16} />,
  staff: <Users size={16} />,
  audit: <FileClock size={16} />,
};

/** Group the visible surfaces into the shell's nav sections, dropping empty groups. */
function sectionsFor(permissions: ReadonlySet<string>): NavSection[] {
  const visible = visibleSurfaces(permissions);
  const order: readonly (typeof ADMIN_SURFACES)[number]["group"][] = [
    "overview",
    "attention",
    "money",
    "integration",
    "platform",
  ];

  return order
    .map((group) => ({
      title: GROUP_TITLES[group],
      items: visible
        .filter((surface) => surface.group === group)
        .map((surface) => ({
          href: surface.path,
          label: surface.label,
          icon: ICONS[surface.id],
        })),
    }))
    // A heading with nothing under it tells an operator only that something is hidden.
    .filter((section) => section.items.length > 0);
}

function Console() {
  const { state, signOut } = useSession();
  const [location] = useLocation();

  if (state.status === "loading") {
    return (
      <div className="ad-boot" role="status">
        <Spinner />
        <span>Checking your session…</span>
      </div>
    );
  }

  // Both the anonymous and half-authenticated states are the sign-in flow. Nothing of the
  // console is rendered for either.
  if (state.status !== "authenticated") return <SignIn />;

  const surface = ADMIN_SURFACES.find((candidate) => candidate.path === location);

  return (
    <AppShell
      brand={
        <>
          <span className="brand-mark" aria-hidden="true" />
          <span>Collect Admin</span>
        </>
      }
      sections={sectionsFor(state.renderPermissions)}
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
      title={surface?.label}
      topBarActions={
        <>
          {/* The role is always visible. An operator who cannot see a screen should be able
              to tell at a glance whether that is their role or a fault. */}
          <Badge tone={state.staff.role === "super_admin" ? "warning" : "neutral"}>
            {state.staff.role.replace(/_/g, " ")}
          </Badge>
          <span className="ad-who">{state.staff.email}</span>
          <ThemeToggle />
          <Button
            variant="ghost"
            size="sm"
            leadingIcon={<LogOut size={14} />}
            onClick={() => void signOut()}
          >
            Sign out
          </Button>
        </>
      }
    >
      {surface ? <p className="ad-purpose">{surface.purpose}</p> : null}

      <Switch>
        <Route path="/" component={Dashboard} />
        <Route path="/discrepancies" component={Discrepancies} />
        <Route path="/unattributed" component={Unattributed} />
        <Route path="/compliance" component={ComplianceEvents} />
        <Route path="/transactions" component={Transactions} />
        <Route path="/transactions/:transactionId">
          {(params) => <TransactionTrace transactionId={params.transactionId!} />}
        </Route>
        <Route path="/settlements" component={Settlements} />
        <Route path="/reconciliation" component={ReconciliationRuns} />
        <Route path="/fees" component={Fees} />
        <Route path="/webhooks/inbound" component={InboundWebhooks} />
        <Route path="/webhooks/deliveries" component={OutboundWebhooks} />
        <Route path="/provider" component={ProviderHealth} />
        <Route path="/api-activity" component={ApiActivity} />
        <Route path="/merchants" component={Merchants} />
        <Route path="/merchants/:merchantId">
          {(params) => <MerchantDetail merchantId={params.merchantId!} />}
        </Route>
        <Route path="/customers" component={Customers} />
        <Route path="/configuration" component={Configuration} />
        <Route path="/staff" component={Staff} />
        <Route path="/audit" component={AuditLog} />
        <Route>
          <NotFound />
        </Route>
      </Switch>
    </AppShell>
  );
}

function NotFound() {
  return (
    <div className="pp-stack">
      <h2>Page not found</h2>
      <p className="ad-purpose">
        There is no admin surface at this address. Use the navigation to continue.
      </p>
      <p>
        <Link href="/">Back to the overview</Link>
      </p>
    </div>
  );
}

export function App() {
  return (
    <SessionProvider>
      <ToastProvider>
        <Console />
      </ToastProvider>
    </SessionProvider>
  );
}
