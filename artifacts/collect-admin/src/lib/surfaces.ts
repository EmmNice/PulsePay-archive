/**
 * The admin console's surface manifest — and an honest record of what it cannot do yet.
 *
 * WHY THIS FILE EXISTS
 *
 *   The Collection API today has NO platform-admin surface. Verified, not assumed: the
 *   pipeline's `Actor` union is `business_user | api_key` only, `platform_staff` exists solely
 *   as a value in the audit `actor_type` enum, and every route is either public or scoped to a
 *   single merchant by a merchant permission. There is no cross-tenant read, no platform-staff
 *   authentication, and no currency/capability mutation endpoint.
 *
 *   So this console is DESIGN-COMPLETE and DATA-BLOCKED. Every screen below is built, laid out
 *   and accessible; none of them invents a number. Each declares the exact endpoint, actor type
 *   and permission it needs, and renders an explicit "awaiting backend" state naming that work
 *   until it exists.
 *
 *   That is the same discipline the backend applied to Flutterwave: a dependency that is not
 *   there is declared and reported, never simulated. An admin console showing plausible
 *   platform totals it had invented would be the single worst thing in this repository — it is
 *   the screen someone would use to decide whether merchant money is safe.
 *
 * HOW A SURFACE GETS UNBLOCKED
 *
 *   Build the endpoint, then change `availability` to `"available"` and point `endpoint` at it.
 *   The page already renders; only the data source changes. `surfaces.test.ts` asserts that a
 *   surface claiming to be available also names an endpoint, so the flag cannot be flipped
 *   without one.
 */

export type Availability = "available" | "awaiting_backend";

export interface AdminSurface {
  readonly id: string;
  /** Route path in this app. */
  readonly path: string;
  readonly label: string;
  /** One line a platform operator reads to know what the screen is for. */
  readonly purpose: string;
  readonly availability: Availability;
  /** The API endpoint this surface consumes, once it exists. */
  readonly endpoint: string | null;
  /** What must be built before this surface can show real data. */
  readonly requires: readonly string[];
}

/**
 * Every surface, in navigation order.
 *
 * Ordered by how an operator actually works: what needs attention first (discrepancies), then
 * money movement (settlements), then configuration, then the record (audit).
 */
export const ADMIN_SURFACES: readonly AdminSurface[] = [
  {
    id: "overview",
    path: "/",
    label: "Platform overview",
    purpose:
      "Platform-wide position: total merchant payable, provider clearing, and settled cash, " +
      "read from the ledger across all merchants.",
    availability: "awaiting_backend",
    endpoint: null,
    requires: [
      "A platform-staff actor kind in the authentication pipeline (today: business_user | api_key only).",
      "A service-scoped ledger aggregate endpoint, e.g. GET /v1/admin/ledger/position.",
    ],
  },
  {
    id: "discrepancies",
    path: "/discrepancies",
    label: "Discrepancy queue",
    purpose:
      "Every open reconciliation finding across all merchants, so a human can review money " +
      "the provider and our records disagree about.",
    availability: "awaiting_backend",
    // The tenant-scoped version exists at GET /v1/discrepancies, but it is scoped to ONE
    // merchant by RLS. A platform queue is a different, cross-tenant read.
    endpoint: null,
    requires: [
      "A platform-staff actor kind.",
      "A cross-tenant discrepancy read, e.g. GET /v1/admin/discrepancies (service-scoped).",
      "A resolution endpoint, if resolving is to be possible here at all — and resolving must " +
        "remain a recorded decision that never silently moves money.",
    ],
  },
  {
    id: "unattributed",
    path: "/unattributed",
    label: "Unattributed inflows",
    purpose:
      "Money that arrived which we could not attribute to any merchant. It sits here rather " +
      "than being guessed at, and only a human can assign it.",
    availability: "awaiting_backend",
    endpoint: null,
    requires: [
      "A platform-staff actor kind.",
      "GET /v1/admin/unattributed_inflows (the table exists and is populated by the engine).",
      "An attribution endpoint that records who assigned the inflow and why.",
    ],
  },
  {
    id: "settlements",
    path: "/settlements",
    label: "Settlements",
    purpose:
      "Settlements the provider has reported, and whether each one disclosed the transactions " +
      "it covers. An undisclosed aggregate is stored but never attributed.",
    availability: "awaiting_backend",
    endpoint: null,
    requires: [
      "A platform-staff actor kind.",
      "GET /v1/admin/settlements (the settlements + settlement_items tables exist).",
      "Live settlement reads remain blocked upstream by FLW-SETTLEMENT-APPROVAL regardless of " +
        "this console.",
    ],
  },
  {
    id: "currencies",
    path: "/currencies",
    label: "Currencies & capabilities",
    purpose:
      "Which currencies are enabled, and which provider capabilities have been confirmed. " +
      "Enabling a currency is a configuration write, never a code change.",
    availability: "awaiting_backend",
    endpoint: null,
    requires: [
      "A platform-staff actor kind.",
      "A currency_config mutation endpoint, e.g. PATCH /v1/admin/currencies/:code.",
      "A provider_capabilities mutation endpoint. A capability may only be recorded as enabled " +
        "when Flutterwave has actually confirmed it (FLW-METHODS); the table is seeded empty " +
        "and must stay that way until then.",
    ],
  },
  {
    id: "merchants",
    path: "/merchants",
    label: "Merchants",
    purpose:
      "Every business on the platform, its onboarding state, and whether live mode is enabled.",
    availability: "awaiting_backend",
    endpoint: null,
    requires: [
      "A platform-staff actor kind.",
      "GET /v1/admin/businesses (service-scoped; the tenant client cannot cross businesses).",
      "KYB review endpoints, which do not exist yet (kyb:read / kyb:write have no routes).",
    ],
  },
  {
    id: "audit",
    path: "/audit",
    label: "Audit log",
    purpose:
      "Who did what, across the platform. Written for every privileged action since Phase 14 " +
      "but not yet readable through any endpoint.",
    availability: "awaiting_backend",
    endpoint: null,
    requires: [
      "A platform-staff actor kind.",
      "GET /v1/admin/audit_logs. Rows are being written today; nothing reads them back.",
      "Redaction is already applied at write time, so a read surface adds no new secret risk.",
    ],
  },
];

export function surfaceById(id: string): AdminSurface | undefined {
  return ADMIN_SURFACES.find((surface) => surface.id === id);
}

export function surfaceByPath(path: string): AdminSurface | undefined {
  return ADMIN_SURFACES.find((surface) => surface.path === path);
}

/** Surfaces that can show real data today. */
export function availableSurfaces(): readonly AdminSurface[] {
  return ADMIN_SURFACES.filter((surface) => surface.availability === "available");
}

/** Surfaces still waiting on backend work. */
export function blockedSurfaces(): readonly AdminSurface[] {
  return ADMIN_SURFACES.filter((surface) => surface.availability === "awaiting_backend");
}

/**
 * The single sentence the console shows about its own readiness.
 *
 * Stated once, from the data, so the banner can never drift out of step with the surfaces it
 * is describing.
 */
export function readinessSummary(): string {
  const blocked = blockedSurfaces().length;
  const total = ADMIN_SURFACES.length;
  if (blocked === 0) return "Every admin surface is connected to the Collection API.";
  return (
    `${blocked} of ${total} admin surfaces are awaiting platform-admin endpoints. ` +
    `No screen displays invented data.`
  );
}
