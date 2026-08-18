/**
 * Merchant search.
 *
 * One search box matching several identifiers, because an operator investigating a
 * complaint has whichever one the complaint mentioned — a business name from an email, a
 * public id from a ticket, an RC number from a document, or the owner's email address. The
 * API matches all of them; the console does not make the operator choose which kind of
 * thing they are holding.
 */
import { useState } from "react";
import { Badge, type Column, EnvironmentBadge } from "@workspace/collect-ui";
import { Link } from "wouter";
import { DataTable, FilterSearch, FilterSelect } from "../components/DataTable.js";

interface MerchantRow {
  readonly id: string;
  readonly legalName: string;
  readonly tradingName: string | null;
  readonly supportEmail: string;
  readonly onboardingState: string;
  readonly riskTier: string;
  readonly liveEnabled: boolean;
  readonly suspendedReason: string | null;
  readonly createdAt: string | null;
  readonly activeUsers: number;
  readonly transactionCount: number;
}

const STATE_TONES: Readonly<Record<string, "success" | "warning" | "danger" | "neutral">> = {
  approved: "success",
  suspended: "danger",
  rejected: "danger",
  under_review: "warning",
  pending_verification: "warning",
  more_info_required: "warning",
  draft: "neutral",
};

const RISK_TONES: Readonly<Record<string, "success" | "warning" | "danger" | "neutral">> = {
  low: "success",
  standard: "neutral",
  elevated: "warning",
  high: "danger",
};

export function Merchants() {
  const [search, setSearch] = useState("");
  const [onboardingState, setOnboardingState] = useState("");
  const [riskTier, setRiskTier] = useState("");
  const [liveEnabled, setLiveEnabled] = useState("");

  const columns: readonly Column<MerchantRow>[] = [
    {
      key: "name",
      header: "Merchant",
      cell: (row) => (
        <div className="ad-cell-stack">
          <Link href={`/merchants/${row.id}`}>{row.legalName}</Link>
          <span className="ad-muted">{row.tradingName ?? row.supportEmail}</span>
        </div>
      ),
    },
    {
      key: "state",
      header: "Onboarding",
      cell: (row) => (
        <div className="ad-cell-stack">
          <Badge tone={STATE_TONES[row.onboardingState] ?? "neutral"}>
            {row.onboardingState.replace(/_/g, " ")}
          </Badge>
          {/* Why it was suspended, on the row. An operator scanning a list should not have
              to open each merchant to find out. */}
          {row.suspendedReason ? (
            <span className="ad-muted ad-truncate">{row.suspendedReason}</span>
          ) : null}
        </div>
      ),
    },
    {
      key: "live",
      header: "Environment",
      cell: (row) => <EnvironmentBadge live={row.liveEnabled} />,
      hideOnMobile: true,
    },
    {
      key: "risk",
      header: "Risk",
      cell: (row) => <Badge tone={RISK_TONES[row.riskTier] ?? "neutral"}>{row.riskTier}</Badge>,
      hideOnMobile: true,
    },
    {
      key: "transactions",
      header: "Transactions",
      align: "end",
      cell: (row) => row.transactionCount,
      hideOnMobile: true,
    },
    {
      key: "users",
      header: "Users",
      align: "end",
      cell: (row) => row.activeUsers,
      hideOnMobile: true,
    },
    {
      key: "created",
      header: "Created",
      cell: (row) => (row.createdAt ? new Date(row.createdAt).toLocaleDateString() : "—"),
      hideOnMobile: true,
    },
  ];

  return (
    <DataTable<MerchantRow>
      endpoint="/v1/admin/merchants"
      caption="Merchants, newest first"
      title="Merchants"
      description="Search by business name, trading name, merchant id, RC number or a user's email."
      columns={columns}
      rowKey={(row) => row.id}
      filters={{ q: search, onboardingState, riskTier, liveEnabled }}
      // De-emphasised, not hidden. A suspended merchant is exactly the one an operator is
      // often looking for.
      rowMuted={(row) => row.onboardingState === "suspended"}
      emptyTitle="No merchants match"
      emptyDescription="Adjust the search or clear the filters."
      controls={
        <>
          <FilterSearch
            label="Search"
            value={search}
            onChange={setSearch}
            placeholder="Name, id, RC number or email"
          />
          <FilterSelect
            label="Onboarding"
            value={onboardingState}
            onChange={setOnboardingState}
            options={[
              { value: "draft", label: "Draft" },
              { value: "pending_verification", label: "Pending verification" },
              { value: "under_review", label: "Under review" },
              { value: "more_info_required", label: "More info required" },
              { value: "approved", label: "Approved" },
              { value: "rejected", label: "Rejected" },
              { value: "suspended", label: "Suspended" },
            ]}
          />
          <FilterSelect
            label="Risk"
            value={riskTier}
            onChange={setRiskTier}
            options={[
              { value: "low", label: "Low" },
              { value: "standard", label: "Standard" },
              { value: "elevated", label: "Elevated" },
              { value: "high", label: "High" },
            ]}
          />
          <FilterSelect
            label="Live"
            value={liveEnabled}
            onChange={setLiveEnabled}
            options={[
              { value: "true", label: "Live enabled" },
              { value: "false", label: "Sandbox only" },
            ]}
          />
        </>
      }
    />
  );
}
