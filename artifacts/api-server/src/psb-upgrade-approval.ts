import { isProduction, looksLikeSandboxUrl } from "./env";

let productionMisuseReported = false;

function reportProductionMisuse(value: string, why: string): void {
  if (productionMisuseReported) return;
  productionMisuseReported = true;
  void import("./securityTelemetry")
    .then(({ logSecurityEvent }) =>
      logSecurityEvent("kyc_upgrade_self_approval_blocked", {
        endpoint: "config:PSB_UPGRADE_APPROVAL_STATUS",
        details:
          `PSB_UPGRADE_APPROVAL_STATUS was set to "${value}" and was IGNORED. ${why} ` +
          `This field is 9PSB's nominal mechanism for declaring an upgrade outcome without a ` +
          `review; sending it against live 9PSB would let PulsePay self-certify Tier 2, raising ` +
          `balance caps and unlocking virtual cards with no identity check. Its presence means ` +
          `sandbox configuration has reached this environment — audit what else came with it.`,
      }),
    )
    .catch(() => {});
}

export function upgradeApprovalStatus(): string | undefined {
  const raw = process.env.PSB_UPGRADE_APPROVAL_STATUS;
  const value = typeof raw === "string" ? raw.trim() : "";
  if (!value) return undefined;

  const baseUrl = String(process.env.PSB_BASE_URL ?? "").trim();
  if (!baseUrl || !looksLikeSandboxUrl(baseUrl)) {
    console.error(
      `[PsbUpgradeApproval] PSB_UPGRADE_APPROVAL_STATUS is set but PSB_BASE_URL ` +
        `("${baseUrl || "unset"}") is not a recognised sandbox host, so it has been IGNORED. ` +
        `This field lets the caller state the outcome of a KYC upgrade and must never be sent ` +
        `to live 9PSB.`,
    );
    reportProductionMisuse(
      value,
      `PSB_BASE_URL was "${baseUrl || "unset"}", which is not a recognised sandbox host.`,
    );
    return undefined;
  }

  if (isProduction) {
    console.error(
      "[PsbUpgradeApproval] PSB_UPGRADE_APPROVAL_STATUS is set in PRODUCTION and has " +
        "been IGNORED. This field lets the caller state the outcome of a KYC upgrade " +
        "and must never be sent against live customers. Remove it from the production " +
        "environment.",
    );
    reportProductionMisuse(value, "The deployment reports itself as production.");
    return undefined;
  }

  console.log(
    `[PsbUpgradeApproval] Sending approvalStatus="${value}" with wallet_upgrade ` +
      `(non-production only). NOTE: measured to have no effect on 9PSB's sandbox — see ` +
      `the note in this file before relying on it.`,
  );
  return value;
}

export function upgradeApprovalStatusConfigured(): boolean {
  return upgradeApprovalStatus() !== undefined;
}
