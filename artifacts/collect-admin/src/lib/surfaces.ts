/**
 * The console's surfaces, and the permission each one needs.
 *
 * WHAT CHANGED, AND WHY THIS FILE STILL EXISTS
 *
 * This manifest used to record that every screen was DATA-BLOCKED: the API had no
 * platform-staff actor, so the console declared what it needed rather than inventing
 * numbers. Those endpoints now exist, so `endpoint` names a real path and `permission`
 * names the real `staffPermission` that path declares.
 *
 * The manifest survives because it still earns its place: navigation, routing and
 * permission gating are all derived from it, so the nav cannot list a screen that has no
 * route, a route cannot exist without a permission, and a screen cannot be drawn for a
 * role that would get a 403 from its own endpoint. A test asserts each of those.
 *
 * PERMISSION HERE IS FOR DRAWING, NOT FOR ALLOWING
 *
 * Hiding a nav item is a courtesy — it stops an operator opening a screen that cannot
 * load. It is not a control: the endpoint re-checks on every request, so a hand-typed URL
 * reaches a page that renders an explicit denial rather than data.
 */

export interface AdminSurface {
  readonly id: string;
  /** Route path in this app. */
  readonly path: string;
  readonly label: string;
  /** One line an operator reads to know what the screen is for. */
  readonly purpose: string;
  /** The `staffPermission` the backing endpoint declares. */
  readonly permission: string;
  /** The primary endpoint this surface reads. */
  readonly endpoint: string;
  /** Which nav group it belongs to. */
  readonly group: "overview" | "attention" | "money" | "integration" | "platform";
}

export const ADMIN_SURFACES: readonly AdminSurface[] = [
  {
    id: "dashboard",
    path: "/",
    label: "Overview",
    purpose:
      "Platform position: merchants, transaction volume, settlement state, open exceptions and " +
      "provider health, every figure read from the database.",
    permission: "admin:dashboard:read",
    endpoint: "/v1/admin/dashboard",
    group: "overview",
  },

  // Ordered by how an operator works: what needs attention first.
  {
    id: "discrepancies",
    path: "/discrepancies",
    label: "Discrepancies",
    purpose:
      "Payments where our record and the provider's disagree. Resolving one records a " +
      "conclusion; it never edits an amount.",
    permission: "admin:reconciliation:read",
    endpoint: "/v1/admin/reconciliation/discrepancies",
    group: "attention",
  },
  {
    id: "unattributed",
    path: "/unattributed",
    label: "Unattributed money",
    purpose: "Money that arrived and could not be matched to a payment. Never discarded.",
    permission: "admin:reconciliation:read",
    endpoint: "/v1/admin/reconciliation/unattributed",
    group: "attention",
  },
  {
    id: "compliance",
    path: "/compliance",
    label: "Compliance events",
    purpose: "Unresolved risk and compliance signals, by severity.",
    permission: "admin:compliance:read",
    endpoint: "/v1/admin/compliance/events",
    group: "attention",
  },

  {
    id: "transactions",
    path: "/transactions",
    label: "Transactions",
    purpose:
      "The authoritative financial records. Search by our reference or the provider's, and open " +
      "one for the full trace.",
    permission: "admin:transactions:read",
    endpoint: "/v1/admin/transactions",
    group: "money",
  },
  {
    id: "settlements",
    path: "/settlements",
    label: "Settlements",
    purpose: "What the provider says it has paid out, and which transactions it covered.",
    permission: "admin:settlements:read",
    endpoint: "/v1/admin/settlements",
    group: "money",
  },
  {
    id: "reconciliation",
    path: "/reconciliation",
    label: "Reconciliation runs",
    purpose: "Each comparison of our records against the provider's, and what it found.",
    permission: "admin:reconciliation:read",
    endpoint: "/v1/admin/reconciliation/runs",
    group: "money",
  },
  {
    id: "fees",
    path: "/fees",
    label: "Fees",
    purpose: "Fee rules by merchant and currency, and what has actually been charged.",
    permission: "admin:fees:read",
    endpoint: "/v1/admin/fees/rules",
    group: "money",
  },

  {
    id: "webhooks-inbound",
    path: "/webhooks/inbound",
    label: "Inbound webhooks",
    purpose:
      "Provider events we received. A failure here can mean a payment was made and never " +
      "credited.",
    permission: "admin:webhooks:read",
    endpoint: "/v1/admin/webhooks/inbound",
    group: "integration",
  },
  {
    id: "webhooks-outbound",
    path: "/webhooks/deliveries",
    label: "Outbound deliveries",
    purpose: "Notifications to merchants, one row per attempt, with a safe retry.",
    permission: "admin:webhooks:read",
    endpoint: "/v1/admin/webhooks/deliveries",
    group: "integration",
  },
  {
    id: "provider",
    path: "/provider",
    label: "Provider health",
    purpose:
      "Flutterwave integration state: what the adapter can do, what is blocked, and recent " +
      "errors.",
    permission: "admin:provider:read",
    endpoint: "/v1/admin/provider/health",
    group: "integration",
  },
  {
    id: "api",
    path: "/api-activity",
    label: "API activity",
    purpose: "Merchant API traffic, error rates, authentication failures and key usage.",
    permission: "admin:api:read",
    endpoint: "/v1/admin/api/activity",
    group: "integration",
  },

  {
    id: "merchants",
    path: "/merchants",
    label: "Merchants",
    purpose: "Search, inspect and act on merchants.",
    permission: "admin:merchants:read",
    endpoint: "/v1/admin/merchants",
    group: "platform",
  },
  {
    id: "customers",
    path: "/customers",
    label: "Customers",
    purpose: "Payers, for support investigation. Holds email, name and phone only.",
    permission: "admin:customers:read",
    endpoint: "/v1/admin/customers",
    group: "platform",
  },
  {
    id: "configuration",
    path: "/configuration",
    label: "Currencies & capabilities",
    purpose:
      "Which currencies are enabled and which provider capabilities are confirmed. Enabling " +
      "requires evidence.",
    permission: "admin:config:read",
    endpoint: "/v1/admin/config/currencies",
    group: "platform",
  },
  {
    id: "staff",
    path: "/staff",
    label: "Staff",
    purpose: "Platform staff accounts, their roles and their second-factor state.",
    permission: "admin:staff:read",
    endpoint: "/v1/admin/staff",
    group: "platform",
  },
  {
    id: "audit",
    path: "/audit",
    label: "Audit log",
    purpose:
      "Every privileged action, with actor and correlation id. Cannot be altered by application " +
      "code.",
    permission: "admin:audit:read",
    endpoint: "/v1/admin/audit",
    group: "platform",
  },
];

export const GROUP_TITLES: Readonly<Record<AdminSurface["group"], string | undefined>> = {
  // The primary group is unlabelled — a heading above a single "Overview" link is noise.
  overview: undefined,
  attention: "Needs attention",
  money: "Money",
  integration: "Integration",
  platform: "Platform",
};

export function surfaceById(id: string): AdminSurface | undefined {
  return ADMIN_SURFACES.find((surface) => surface.id === id);
}

export function surfaceByPath(path: string): AdminSurface | undefined {
  return ADMIN_SURFACES.find((surface) => surface.path === path);
}

/**
 * The surfaces a role may draw.
 *
 * Takes the permission set rather than a role so the console never encodes the matrix — the
 * database owns it and `/v1/admin/me` reports it. A console with its own copy would
 * disagree with the server the moment the matrix changed.
 */
export function visibleSurfaces(permissions: ReadonlySet<string>): readonly AdminSurface[] {
  return ADMIN_SURFACES.filter((surface) => permissions.has(surface.permission));
}
